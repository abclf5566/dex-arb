import { execFileSync } from 'node:child_process'
import { mkdirSync, readFileSync, realpathSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { basename, dirname, join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { accountTotal } from '../src/cex/baseExchange.ts'
import { policyFor, supportedVenue } from '../src/cex/registry.ts'
import { corridors } from '../src/core/corridors.ts'
import { latestStates, loadRecords, type LedgerRecord } from '../src/core/ledger.ts'
import { loopPolicy, legacyLoopLedger } from '../src/core/closedLoopCaps.ts'
import { assertNoSecrets, buildDashboardStatus, type LiveBalances, type ServiceStatus } from '../src/dashboard/exportStatus.ts'
import { hasCredentials } from '../src/cex/ccxtFactory.ts'
import { corridorRunState, corridorStages } from '../src/ops/deployStage.ts'
import { redactErrorMessage } from '../src/cex/errors.ts'

type Args = { out: string; ledgerDir: string; service?: string; live: boolean; includeClosedLoops: boolean; closedLoopLedgers: string[] }
function parseArgs(argv: string[]): Args {
    const args: Args = { out: '', ledgerDir: 'ledger', live: false, includeClosedLoops: false, closedLoopLedgers: [] }
    for (let i = 0; i < argv.length; i++) {
        const arg = argv[i]
        if (arg === '--out') args.out = argv[++i] ?? ''
        else if (arg === '--ledger-dir') args.ledgerDir = argv[++i] ?? ''
        else if (arg === '--service') args.service = argv[++i] ?? ''
        else if (arg === '--live-balances') args.live = true
        else if (arg === '--include-closed-loops') args.includeClosedLoops = true
        else if (arg === '--closed-loop-ledger') {
            const file = argv[++i]
            if (!file) throw Error('invalid_dashboard_option')
            args.closedLoopLedgers.push(file)
        }
        else throw Error('invalid_dashboard_option')
    }
    if (!args.out || !args.ledgerDir || args.service !== undefined && !/^[\w.@-]{1,64}$/.test(args.service))
        throw Error('invalid_dashboard_option')
    return args
}

// VPS release dirs have no .git, so fall back to the release directory name (short or full sha).
export function resolveCommit(repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..')): string | null {
    try {
        return execFileSync('git', ['-C', repoRoot, 'rev-parse', '--short', 'HEAD'],
            { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim()
    } catch {
        try {
            const name = basename(realpathSync(repoRoot))
            if (/^[0-9a-f]{7,40}$/i.test(name)) return name.slice(0, 7)
        } catch { /* missing root */ }
        return null
    }
}

// Read-only systemd query. Missing systemctl or unit leaves the service block empty.
function readService(unit: string | undefined): Partial<ServiceStatus> {
    if (!unit) return {}
    try {
        const props = ['ActiveState', 'SubState', 'ActiveEnterTimestampMonotonic', 'MemoryCurrent']
        const out = execFileSync('systemctl', ['show', unit, '--property=' + props.join(',')],
            { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], timeout: 5000 })
        const map = Object.fromEntries(out.trim().split('\n').map(line => line.split(/=(.*)/s).slice(0, 2)))
        const started = Number(map.ActiveEnterTimestampMonotonic) / 1e6
        const memory = Number(map.MemoryCurrent)
        return {
            unit, active: map.ActiveState || null, subState: map.SubState || null,
            uptimeSec: map.ActiveState === 'active' && started > 0 ? Math.max(0, Math.round(uptime() - started)) : null,
            rssMb: Number.isFinite(memory) && memory > 0 ? Math.round(memory / 1048576 * 10) / 10 : null,
        }
    } catch { return { unit } }
}
function uptime() {
    try { return Number(execFileSync('cut', ['-d', ' ', '-f1', '/proc/uptime'], { encoding: 'utf8' }).trim()) }
    catch { return 0 }
}

// Optional read-only balances. Any failure leaves that field undefined so the ledger snapshot is used.
async function liveBalances(address: string): Promise<LiveBalances> {
    const live: LiveBalances = { venues: {} }
    const [{ bind, primary }, { proxyFor, hasCredentials }, { readBalance }, { SUI_TOKEN }] = await Promise.all([
        import('../src/adapters/index.ts'), import('../src/cex/ccxtFactory.ts'), import('../src/execution/corridor/suiChecks.ts'),
        import('../src/strategies/kucoin-sui-arb/tokens.ts'),
    ])
    const attempt = async <T>(read: () => Promise<T>) => { try { return await read() } catch { return undefined } }
    live.suiPriceUsd = await attempt(() => bind(primary, {
        owner: address, proxyUrl: proxyFor(primary.exchange), live: false
    }).exchange.mid('SUI-USDT')) ?? null
    const wallet = await attempt(async () => Number(await readBalance(address, SUI_TOKEN.coinType)) / 1e9)
    live.walletSui = wallet ?? null
    for (const c of corridors) {
        if (c.chain !== 'sui' || !supportedVenue(c.exchange) || !hasCredentials(c.exchange)) continue
        const venue = await attempt(async () => {
            const { exchange } = bind(c, { owner: address, proxyUrl: proxyFor(c.exchange), live: true })
            const total = async (symbol: string) => Number(await accountTotal(exchange, symbol)) / 1e18
            return { usdt: await total('USDT'), sui: await total('SUI') }
        })
        if (venue) live.venues![c.exchange] = venue
    }
    return live
}

// Boolean only: the credential values never leave hasCredentials.
function policyMissing(exchange: string) {
    return supportedVenue(exchange) && policyFor(exchange).requiresCredentials && !hasCredentials(exchange)
}

function prefers(candidate: LedgerRecord, current: LedgerRecord) {
    if (candidate.dryRun !== current.dryRun) return !candidate.dryRun
    return candidate.at > current.at
}

export async function exportDashboard(argv: string[]) {
    const args = parseArgs(argv)
    const { DEFAULT_KUCOIN_SUI_EXEC_CONFIG } = await import('../src/execution/corridor/riskGuard.ts')
    const walletAddress = DEFAULT_KUCOIN_SUI_EXEC_CONFIG.whitelistedSuiAddress
    const ledgers = corridors.map(c => ({ corridorId: c.id, rows: loadRecords(join(args.ledgerDir, c.id + '-exec.jsonl')) }))
    // Closed-loop tests write separate ledgers. Merge them for reporting only.
    const sources = [
        ...(args.includeClosedLoops ? [
            ...corridors.map(c => ({ corridorId: c.id, file: legacyLoopLedger(c.id) })),
            ...corridors.map(c => ({ corridorId: c.id, file: loopPolicy(c.id, args.ledgerDir).ledger })),
        ] : []),
        ...args.closedLoopLedgers.map(file => ({ corridorId: '', file })),
    ]
    const seenFiles = new Set<string>()
    for (const source of sources) {
        const file = resolve(source.file)
        if (seenFiles.has(file)) continue
        seenFiles.add(file)
        const rows = loadRecords(file)
        for (const ledger of ledgers) {
            const selected = rows.filter(r => (r.corridorId ?? source.corridorId) === ledger.corridorId)
            if (!selected.length) continue
            const existing = latestStates(ledger.rows)
            const replace = new Set<string>()
            const keep = new Set<string>()
            for (const [id, latest] of latestStates(selected)) {
                const old = existing.get(id)
                if (!old || prefers(latest, old)) replace.add(id)
                else keep.add(id)
            }
            ledger.rows = [
                ...ledger.rows.filter(r => !replace.has(r.tradeId)),
                ...selected.filter(r => !keep.has(r.tradeId)),
            ].sort((a, b) => a.at - b.at)
        }
    }
    // Same shared rollout receipts the deploy check reads: <ledgerDir>/rollout/<corridor>.json.
    const receipts = Object.fromEntries(corridors.map(c => {
        try { return [c.id, readFileSync(join(args.ledgerDir, 'rollout', c.id + '.json'), 'utf8')] } catch { return [c.id, undefined] }
    }))
    const states = Object.fromEntries(corridorStages(corridors.map(c => c.id), receipts).map(s => {
        const exchange = corridors.find(c => c.id === s.id)!.exchange
        const missing = policyMissing(exchange)
        return [s.id, corridorRunState(exchange, s.required, missing)]
    }))
    const status = buildDashboardStatus({
        ledgers, commit: resolveCommit(), service: readService(args.service), walletAddress, states,
        live: args.live ? await liveBalances(walletAddress) : undefined,
    })
    const json = JSON.stringify(status, null, 2) + '\n'
    assertNoSecrets(json)
    const out = resolve(args.out)
    mkdirSync(dirname(out), { recursive: true })
    const tmp = out + '.' + process.pid + '.tmp'
    try {
        writeFileSync(tmp, json, { mode: 0o644 })
        renameSync(tmp, out)
    } finally { rmSync(tmp, { force: true }) }
    return status
}

function isMain() {
    try { return !!process.argv[1] && import.meta.url === pathToFileURL(realpathSync(process.argv[1])).href }
    catch { return false }
}

if (isMain()) {
    try { await exportDashboard(process.argv.slice(2)) }
    catch (error) {
        process.stderr.write(JSON.stringify({ event: 'dashboard_export_failed', reason: redactErrorMessage(error) }) + '\n')
        process.exitCode = 1
    }
}
