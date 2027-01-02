import { closeSync, constants, existsSync, fsyncSync, openSync, readFileSync, readdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import type { Venue } from '../cex/registry.ts'
import { corridors, type Corridor } from '../core/corridors.ts'
import { signalDashboard } from '../core/dashboardEvent.ts'
import { closedLoopDir, loadRecords, openTrades } from '../core/ledger.ts'
import { finite, OFFSET, round, unifiedPnl } from '../dashboard/unifiedPnl.ts'
import { readSnapshots } from '../dashboard/watchSnapshot.ts'
export type AssetSnapshot = {
    estimated?: true; estimatedCorridors?: string[]
    at: number; suiPriceUsd: number; venues: Record<string, { usdt: number; sui: number }>
    wallets: { address: string; sui: number }[]; inTransitUsd: number; totalUsd: number
}
export type WatchdogAlert = {
    event: 'reconcile_drift' | 'deposit_uncredited'; at: number; corridorId: string
    diffUsd?: number; assetDeltaUsd?: number; pnlDeltaUsd?: number; fromAt?: number; toAt?: number
    tradeId?: string; txDigest?: string; address?: string; amount?: string
}
const cooldowns = new Map<string, number>()
export function notifyDiscord(alert: WatchdogAlert, opts: {
    env?: Record<string, string | undefined>; fetchImpl?: typeof fetch; now?: () => number; cooldowns?: Map<string, number>
} = {}): void {
    void (async () => {
        const url = (opts.env ?? process.env).DISCORD_WEBHOOK_URL?.trim()
        if (!url) return
        const { event, corridorId, txDigest = '', amount, diffUsd } = alert
        const key = [event, corridorId, txDigest].join(':'), times = opts.cooldowns ?? cooldowns, at = (opts.now ?? Date.now)()
        if (at - (times.get(key) ?? -Infinity) < 1_800_000) return
        times.set(key, at)
        const content = [event, corridorId, txDigest, amount ?? diffUsd].join(' ')
        const response = await (opts.fetchImpl ?? fetch)(url, {
            method: 'POST', headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ content }), signal: AbortSignal.timeout(5000)
        })
        if (!response.ok) throw Error()
        process.stdout.write(JSON.stringify({ event: 'discord_webhook_sent', alertEvent: event, corridorId }) + '\n')
    })().catch(() => process.stderr.write('{"event":"discord_webhook_failed"}\n'))
}
const day = 86_400_000, snapshots = 'asset-snapshots.jsonl', alerts = 'watchdog-alerts.jsonl'
const enabled = corridors.filter(c => c.enabled !== false)
const records = (dir: string, id: string) => loadRecords(join(dir, id + '-exec.jsonl'))
const deposits = ['sui_deposit_submitted', 'deposit_transfer_pending']
const transit = [...deposits, 'withdrawal_submitted', 'withdrawal_confirmed_onchain',
    'kucoin_sui_transfer_pending', 'kucoin_withdraw_transfer_pending']
function append(path: string, row: AssetSnapshot | WatchdogAlert) {
    const { O_WRONLY, O_APPEND, O_CREAT, O_NOFOLLOW } = constants
    const fd = openSync(path, O_WRONLY | O_APPEND | O_CREAT | O_NOFOLLOW, 0o600)
    try { writeFileSync(fd, JSON.stringify(row) + '\n'); fsyncSync(fd) } finally { closeSync(fd) }
}
function read<T extends { at: number }>(dir: string, name: string): T[] {
    const path = join(dir, name)
    if (!existsSync(path)) return []
    return readFileSync(path, 'utf8').trimEnd().split('\n').flatMap(line => {
        try { const row = JSON.parse(line); return finite(row?.at) ? [row] : [] } catch { return [] }
    })
}
type Options = { dryRun?: boolean; notify?: typeof notifyDiscord }
function publish(dir: string, alert: WatchdogAlert, { dryRun, notify = notifyDiscord }: Options) {
    if (dryRun) return
    append(join(dir, alerts), alert)
    void signalDashboard(dir).catch(() => {})
    notify(alert)
}
function skipped(reason: string, corridor = 'all', ageMs: number | null = null) {
    process.stdout.write(JSON.stringify({ event: 'asset_snapshot_skipped', reason, corridor, ageMs }) + '\n')
    return null
}
export function recordAssetSnapshot(dir: string, now = Date.now(), profiles: readonly Corridor[] = enabled): AssetSnapshot | null {
    let corridor = 'all'
    try {
        const { live, watch, issue, priceAgeMs } = readSnapshots(dir, profiles, now, 'snapshot')
        if (issue) return skipped(issue.reason, issue.corridor, issue.ageMs)
        const { suiPriceUsd, wallets } = live
        if (!finite(suiPriceUsd) || suiPriceUsd <= 0) return skipped('price_missing', profiles.length === 1 ? profiles[0].id : 'all', priceAgeMs)
        if (!watch.complete || !wallets?.length || wallets.some(w => !finite(w.sui) || w.sui < 0)) return skipped('funds_missing')
        const venues: AssetSnapshot['venues'] = {}
        let usdtSum = 0, suiSum = wallets.reduce((sum, w) => sum + w.sui, 0), inTransitUsd = 0
        for (const { id, exchange } of profiles) {
            corridor = id
            const { usdt, sui } = live.venues?.[exchange as Venue] ?? {}
            if (!watch.scans[id]?.ready || !finite(usdt) || usdt < 0 || !finite(sui) || sui < 0) return skipped('not_ready', id)
            venues[exchange] = { usdt, sui }
            usdtSum += usdt
            suiSum += sui
            for (const r of openTrades(records(dir, id))) if (transit.includes(r.state) && finite(r.usd)) inTransitUsd += r.usd
        }
        corridor = 'all'
        const totalUsd = round(usdtSum + suiSum * suiPriceUsd + inTransitUsd, 4)
        if (!finite(totalUsd)) return skipped('not_ready')
        const { estimatedCorridors } = watch
        const snapshot: AssetSnapshot = { at: now, suiPriceUsd, venues, wallets, inTransitUsd, totalUsd,
            ...(estimatedCorridors.length && { estimated: true, estimatedCorridors }) }
        append(join(dir, snapshots), snapshot)
        return snapshot
    } catch (error) { skipped('exception', corridor); throw error }
}
export function checkReconcileDrift(dir: string, now = Date.now(), opts: Options = {}) {
    // Exclude estimated endpoints instead of widening the drift tolerance.
    const rows = read<AssetSnapshot>(dir, snapshots).filter(r => !r.estimated && finite(r.totalUsd))
    if (rows.length < 2) return { status: 'insufficient_snapshots' as const }
    const latest = rows.pop()!, base = rows.find(r => r.at >= latest.at - day) ?? rows.at(-1)!
    const loops = closedLoopDir(dir)
    const sources = [
        ...corridors.map(c => ({ corridorId: c.id, rows: records(dir, c.id) })),
        ...(existsSync(loops) ? readdirSync(loops) : []).filter(f => f.endsWith('.jsonl')).sort().map(f => ({
            corridorId: f.replace(/(?:-sui(?:-exec)?)?\.jsonl$/, '-sui'), rows: loadRecords(join(loops, f)), closedLoop: true
        })),
    ]
    function realizedAt(at: number) {
        const ledgers = sources.map(s => ({ ...s, rows: s.rows.filter(r => r.at <= at) }))
        const { operations } = unifiedPnl({ ledgers }, at)
        return operations.totalRealizedUsd + operations.closedLoopRealizedUsd
    }
    const fromAt = base.at, toAt = latest.at, pnlDeltaUsd = round(realizedAt(toAt) - realizedAt(fromAt))
    const assetDeltaUsd = round(latest.totalUsd - base.totalUsd), diffUsd = round(assetDeltaUsd - pnlDeltaUsd)
    const details = { diffUsd, assetDeltaUsd, pnlDeltaUsd, fromAt, toAt }, drift = Math.abs(diffUsd) > 1
    if (drift) publish(dir, { event: 'reconcile_drift', at: now, corridorId: 'all', ...details, amount: String(diffUsd) }, opts)
    return { status: drift ? 'drift' as const : 'ok' as const, ...details }
}
export function checkUncreditedDeposits(dir: string, now = Date.now(), opts: Options & { enabledCorridors?: readonly Corridor[] } = {}) {
    const history = read<WatchdogAlert>(dir, alerts), triggered: WatchdogAlert[] = []
    for (const c of opts.enabledCorridors ?? enabled) for (const r of openTrades(records(dir, c.id))) {
        if (!deposits.includes(r.state) || !(now - r.at > c.depositCreditTimeoutMin * 60_000)) continue
        const { tradeId, knownMovements: m } = r, txDigest = r.reference ?? ''
        if (history.some(a => a.event === 'deposit_uncredited' && a.corridorId === c.id &&
            a.tradeId === tradeId && a.txDigest === txDigest)) continue
        const alert: WatchdogAlert = { event: 'deposit_uncredited', at: now, corridorId: c.id, tradeId, txDigest,
            address: m?.depositAddress ?? m?.recipient ?? '', amount: m?.depositAmount ?? String(r.usd) }
        publish(dir, alert, opts)
        triggered.push(alert)
    }
    return triggered
}
export function readWatchdogAlerts(dir: string, now = Date.now()) {
    const items = read<WatchdogAlert>(dir, alerts)
        .filter(a => a.event === 'deposit_uncredited' || a.event === 'reconcile_drift').slice(-50)
    return { redFlag: items.some(a => now - a.at <= day), items }
}
export function startAssetWatchdog(dir: string, now = Date.now) {
    const taipeiDay = (at: number) => Math.floor((at + OFFSET) / day)
    let last = now()
    const timer = setInterval(() => {
        try {
            const at = now()
            try { checkUncreditedDeposits(dir, at) } catch { /* keep sampling */ }
            let row
            try { row = recordAssetSnapshot(dir, at) } catch { return } // Already journaled by recordAssetSnapshot.
            if (row && !row.estimated && (taipeiDay(at) !== taipeiDay(last) || at - last >= day)) {
                checkReconcileDrift(dir, at)
                last = at
            }
        } catch { skipped('exception') }
    }, 300_000).unref()
    return () => clearInterval(timer)
}
