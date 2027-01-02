import { randomUUID } from 'node:crypto'
import * as fs from 'node:fs'
import { basename, dirname, join, relative, win32 } from 'node:path'
import { isDeepStrictEqual } from 'node:util'
import { acquirePathLock } from '../core/concurrency.ts'
import { corridors, ledgerFor, type Corridor } from '../core/corridors.ts'
import { signalDashboard } from '../core/dashboardEvent.ts'
import { isTerminal, latestStates, parseRecords, type LedgerRecord } from '../core/ledger.ts'
import { acquire } from '../core/watchLock.ts'

type Audit = NonNullable<LedgerRecord['archiveImport']>
type Trade = Pick<LedgerRecord, 'tradeId' | 'corridorId' | 'path' | 'symbol' | 'assetId' | 'reason'> & {
    source: string, usd?: number, provisionalUsd: number, trueUsdCoupon: number, realizedUsd: number,
    evidence?: unknown, conclusion?: string, treatment?: string
}
type Options = { ledger?: string, 'archive-dir'?: string, reason?: string, 'dry-run'?: boolean }
const nonempty = (v: unknown): v is string => typeof v === 'string' && !!v.trim()
const sameFile = (a: fs.Stats, b: fs.Stats) => a.dev === b.dev && a.ino === b.ino

function evidence(details: unknown, history: LedgerRecord[]) {
    const tx = new Set<string>(), orders = new Set<string>()
    function walk(value: unknown) {
        if (!value || typeof value !== 'object') return
        for (const [key, item] of Object.entries(value)) {
            if (nonempty(item)) {
                if (/^(tx|digest)$|(?:Tx|Digest|ToDeposit)$/.test(key)) tx.add(item)
                if (key === 'orderId') orders.add(item)
            } else walk(item)
        }
    }
    walk(details)
    for (const { state, reference } of history) {
        if (!nonempty(reference)) continue
        if (['sui_swap_confirmed', 'sui_swap_settled', 'sui_deposit_submitted', 'kucoin_deposit_credited'].includes(state)) tx.add(reference)
        if (['kucoin_order_placed', 'kucoin_order_filled', 'kucoin_sell_submitted', 'kucoin_sui_buy_submitted'].includes(state)) orders.add(reference)
    }
    const described = nonempty(details) || (details && typeof details === 'object' && Object.keys(details).length)
    if (!described && (details !== undefined || (!tx.size && !orders.size))) throw Error('missing evidence for ' + history[0].tradeId)
    return { txDigests: [...tx], orderIds: [...orders], ...(details !== undefined && { details }) }
}

function readHistory(root: string, target: fs.Stats, { source, tradeId }: Trade, corridor: string) {
    if (!nonempty(source) || win32.isAbsolute(source) || source.split(/[\\/]/).includes('..')) throw Error('invalid source for ' + tradeId)
    let file = join(root, source)
    if (source.startsWith('backups/') && !fs.existsSync(file)) file = join(root, source.slice(8))
    if (relative(root, fs.realpathSync(file)).split(/[\\/]/)[0] === '..') throw Error('source outside archive directory')
    const stat = fs.statSync(file)
    if (!stat.isFile() || sameFile(stat, target)) throw Error('invalid archive source for ' + tradeId)
    const history = parseRecords(fs.readFileSync(file, 'utf8')).filter(r => r.tradeId === tradeId && r.dryRun === false)
    if (!history.length) throw Error('no live archive rows for ' + tradeId)
    const legacy = basename(source).startsWith(corridor + '-exec.jsonl')
    if (history.some(r => r.corridorId === undefined ? !legacy : r.corridorId !== corridor)) throw Error('archive corridor mismatch for ' + tradeId)
    return history
}

function settlement(t: Trade, kind: Audit['kind'], history: LedgerRecord[], corridorId: string, reason?: string): LedgerRecord {
    const { tradeId, path, symbol, source, reason: originalReason, conclusion, treatment } = t
    const manual = kind === 'manual'
    const originalUsd = manual ? t.provisionalUsd : t.realizedUsd
    const realizedUsd = manual ? t.trueUsdCoupon : t.realizedUsd
    const last = history.at(-1)!
    const { at, usd } = last
    const realizedBps = realizedUsd / usd * 10000
    if ((path !== 1 && path !== 2) || !nonempty(symbol) || !Number.isFinite(realizedUsd) || !Number.isFinite(realizedBps) ||
        (manual && !nonempty(originalReason)) || [originalReason, conclusion, treatment].some(v => v !== undefined && !nonempty(v)))
        throw Error('invalid archive input for ' + tradeId)
    if (last.path !== path || last.symbol !== symbol || !Number.isFinite(usd) || usd <= 0 || (t.usd !== undefined && t.usd !== usd) ||
        !Number.isSafeInteger(at) || at <= 0 || !Number.isFinite(originalUsd) || last.realizedUsd !== originalUsd ||
        last.state !== (manual ? 'manual_reconcile_required' : 'settled')) throw Error('archive mismatch for ' + tradeId)

    const assets = new Set([t.assetId, ...history.map(r => r.assetId)].filter(id => id != null))
    if (assets.size > 1 || [...assets].some(id => !nonempty(id))) throw Error('invalid or conflicting assetId for ' + tradeId)
    const assetId = [...assets][0] ?? null
    const walletId = last.walletId ?? history.find(r => r.walletId !== undefined)?.walletId
    if (walletId !== undefined && !nonempty(walletId)) throw Error('invalid walletId for ' + tradeId)
    return {
        tradeId, corridorId, path, symbol, usd, at, realizedUsd, realizedBps, assetId,
        ...(assetId === null && { assetIdMissing: true }), ...(walletId && { walletId }),
        dryRun: false, state: 'settled', outcome: 'reconciled', reason: 'archive_import', recordType: 'archive_import',
        archiveImport: {
            kind, sourceFile: source, originalUsd, realizedUsd, evidence: evidence(t.evidence, history),
            reason: reason ?? (manual ? 'Archived manual trade verified against on-chain and exchange records: ' + originalReason
                : 'Archived settled trade imported with its original settlement value'),
            ...(originalReason && { originalReason }), ...(conclusion && { conclusion }), ...(treatment && { treatment }),
        },
    }
}

function prepare(input: string, corridor: string, target: fs.Stats, options: Options) {
    if (sameFile(fs.statSync(input), target)) throw Error('ledger equals input')
    const reason = options.reason?.trim()
    if (reason === '') throw Error('empty --reason')
    const data = JSON.parse(fs.readFileSync(input, 'utf8'))
    const { manualTrades = [], settledArchiveTrades = [], ledgerState, totals } = data
    if (!Array.isArray(manualTrades) || !Array.isArray(settledArchiveTrades) || !(manualTrades.length + settledArchiveTrades.length))
        throw Error('invalid or empty archive trades')
    if ((data.corridorId !== undefined && data.corridorId !== corridor) ||
        (ledgerState?.mainLedger !== undefined && basename(ledgerState.mainLedger) !== corridor + '-exec.jsonl'))
        throw Error('input corridor mismatch')
    const dir = options['archive-dir'] ?? join(dirname(input), basename(input, '.json'), 'archives')
    if (!fs.statSync(dir, { throwIfNoEntry: false })?.isDirectory()) throw Error('archive directory not found: ' + dir + ' (use --archive-dir)')
    const root = fs.realpathSync(dir)
    const unique = new Map<string, { kind: Audit['kind'], trade: Trade }>()
    for (const [kind, trades] of [['manual', manualTrades], ['settled', settledArchiveTrades]] as const) {
        for (const trade of trades) {
            if (!nonempty(trade?.tradeId) || (trade.corridorId !== undefined && trade.corridorId !== corridor)) throw Error('invalid trade or corridor')
            const prev = unique.get(trade.tradeId)
            if (prev && !isDeepStrictEqual(prev, { kind, trade })) throw Error('conflicting input for ' + trade.tradeId)
            unique.set(trade.tradeId, { kind, trade })
        }
    }
    const manual = { count: 0, provisionalUsd: 0, realizedUsd: 0 }, settled = { count: 0, realizedUsd: 0 }
    const rows = [...unique.values()].map(({ kind, trade }) => {
        const row = settlement(trade, kind, readHistory(root, target, trade, corridor), corridor, reason)
        const group = kind === 'manual' ? manual : settled
        group.count++
        group.realizedUsd += row.realizedUsd!
        if (kind === 'manual') manual.provisionalUsd += trade.provisionalUsd
        return row
    })
    const round = (value: number) => Number(value.toFixed(6))
    const sums = [
        ['provisionalManualUsd', manual.provisionalUsd, manual.count],
        ['trueManualCouponUsd', manual.realizedUsd, manual.count],
        ['settledArchiveUsd', settled.realizedUsd, settled.count],
    ] as const
    const declaredTotals: Record<string, number> = {}
    if (totals !== undefined) for (const [key, value, count] of sums) {
        const declared = totals?.[key]
        // Allow one microdollar per rounded row and one for the declared aggregate.
        if (!Number.isFinite(declared) || Math.abs(declared * 1e6 - value * 1e6) > count + 1)
            throw Error(`archive totals mismatch: ${key} expected ${declared}, computed ${value}`)
        if (declared !== round(value)) declaredTotals[key] = declared
    }
    const totalRealizedUsd = round(manual.realizedUsd + settled.realizedUsd)
    manual.provisionalUsd = round(manual.provisionalUsd)
    manual.realizedUsd = round(manual.realizedUsd)
    settled.realizedUsd = round(settled.realizedUsd)
    return {
        rows, totals: { manual, settled, totalRealizedUsd },
        declaredTotals: Object.keys(declaredTotals).length ? declaredTotals : undefined,
    }
}

function replaceLedger(file: string, stat: fs.Stats, bytes: Buffer, additions: LedgerRecord[], checkLocks: () => void) {
    const tmp = file + '.' + randomUUID() + '.tmp'
    const fd = fs.openSync(tmp, 'wx', 0o600)
    try {
        try {
            fs.writeFileSync(fd, bytes)
            fs.writeFileSync(fd, additions.map(r => JSON.stringify(r) + '\n').join(''))
            fs.fchownSync(fd, stat.uid, stat.gid)
            fs.fchmodSync(fd, stat.mode & 0o7777)
            fs.fsyncSync(fd)
        } finally { fs.closeSync(fd) }
        if (!sameFile(stat, fs.lstatSync(file)) || !bytes.equals(fs.readFileSync(file))) throw Error('ledger changed')
        checkLocks()
        fs.renameSync(tmp, file)
    } catch (error) {
        fs.rmSync(tmp, { force: true })
        throw error
    }
}

function consistent(old: LedgerRecord, row: LedgerRecord) {
    if (old.recordType === 'archive_import') return isDeepStrictEqual(old, row)
    return isTerminal(old) && old.path === row.path && old.symbol === row.symbol && old.realizedUsd === row.realizedUsd &&
        (row.assetId === null || old.assetId === row.assetId)
}

export async function importArchive(input: string, profile: Corridor, options: Options, lintLedger: (text: string, corridor: string) => string[]) {
    const corridor = profile.id, ledger = options.ledger ?? ledgerFor(profile), preview = options['dry-run']
    if (corridors.some(c => c.id !== corridor && basename(ledger) === basename(ledgerFor(c)))) throw Error('ledger corridor mismatch')
    const target = fs.lstatSync(ledger)
    if (!target.isFile()) throw Error('expected regular ledger file')
    const batch = prepare(input, corridor, target, options)
    const releases: (() => void)[] = []
    try {
        const watcher = !preview && acquire(ledger + '.watch.lock')
        if (watcher) releases.push(watcher.release)
        const paths = preview ? [] : [1, 2].map(path => {
            const lock = acquirePathLock(ledger + '.path' + path + '.lock')
            releases.push(lock.release)
            return lock
        })
        const stat = fs.lstatSync(ledger)
        if (!sameFile(target, stat)) throw Error('ledger changed')
        const bytes = fs.readFileSync(ledger)
        const text = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes)
        const errors = lintLedger(text, corridor)
        if (errors.length) throw Error('invalid ledger: ' + errors[0])
        const live = latestStates(parseRecords(text).filter(r => !r.dryRun))
        const additions: LedgerRecord[] = []
        const rows = batch.rows.map(row => {
            const old = live.get(row.tradeId)
            if (old && !consistent(old, row)) throw Error('ledger conflict for ' + row.tradeId)
            if (!old) additions.push(row)
            return { ...row, action: old ? 'skip' : 'append' }
        })
        const appended = additions.length
        if (watcher && appended) {
            replaceLedger(ledger, stat, bytes, additions, () => {
                watcher.pulse()
                for (const lock of paths) lock.assertLock()
            })
            const dir = dirname(ledger)
            if (basename(dir) === 'ledger') await signalDashboard(dir).catch(() => {})
        }
        return {
            status: preview ? 'preview' : 'written', ledger, corridor, appended, skipped: rows.length - appended,
            rows, totals: batch.totals, declaredTotals: batch.declaredTotals,
        }
    } finally {
        for (const release of releases.reverse()) release()
    }
}
