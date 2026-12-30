import { execFileSync } from 'node:child_process'
import { existsSync, readFileSync, realpathSync } from 'node:fs'
import { basename, dirname, join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { SUI_DESTINATION } from '../src/core/walletAddress.ts'
import { readSnapshots } from '../src/dashboard/watchSnapshot.ts'
import { dashboardOutput, followDashboard, materialWatch, publicationPlan, writeDashboardFile } from '../src/dashboard/events.ts'
import { readDashboardLedger } from '../src/dashboard/ledgerCache.ts'
import { policyFor, supportedVenue } from '../src/cex/registry.ts'
import { corridors } from '../src/core/corridors.ts'
import { latestStates, loadRecords, type LedgerRecord } from '../src/core/ledger.ts'
import { loopPolicy, legacyLoopLedger } from '../src/core/closedLoopCaps.ts'
import { assertNoSecrets, buildDashboardStatus, type ServiceStatus } from '../src/dashboard/exportStatus.ts'
import { hasCredentials } from '../src/cex/ccxtFactory.ts'
import { corridorRunState, corridorStages } from '../src/ops/deployStage.ts'
import { redactErrorMessage } from '../src/cex/errors.ts'

type Args = { out: string; ledgerDir: string; service?: string; snapshot: boolean; includeClosedLoops: boolean; closedLoopLedgers: string[] }
function parseArgs(argv: string[]): Args {
    const args: Args = { out: '', ledgerDir: 'ledger', snapshot: false, includeClosedLoops: false, closedLoopLedgers: [] }
    for (let i = 0; i < argv.length; i++) {
        const arg = argv[i]
        if (arg === '--out') args.out = argv[++i] ?? ''
        else if (arg === '--ledger-dir') args.ledgerDir = argv[++i] ?? ''
        else if (arg === '--service') args.service = argv[++i] ?? ''
        else if (arg === '--watch-snapshot' || arg === '--live-balances') args.snapshot = true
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

// The VPS release directory is named after the SHA. Avoid starting Git on idle health checks.
export function resolveCommit(repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..')): string | null {
    try {
        const name = basename(realpathSync(repoRoot))
        if (/^[0-9a-f]{7,40}$/i.test(name) && !existsSync(join(repoRoot, '.git'))) return name.slice(0, 7)
        return execFileSync('git', ['-C', repoRoot, 'rev-parse', '--short', 'HEAD'],
            { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim()
    } catch { return null }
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

// Boolean only: the credential values never leave hasCredentials.
function policyMissing(exchange: string) {
    return supportedVenue(exchange) && policyFor(exchange).requiresCredentials && !hasCredentials(exchange)
}

function prefers(candidate: LedgerRecord, current: LedgerRecord) {
    if (candidate.dryRun !== current.dryRun) return !candidate.dryRun
    return candidate.at > current.at
}

function sourcesFor(args: Args) {
    return [
        ...(args.includeClosedLoops ? [
            ...corridors.map(c => ({ corridorId: c.id, file: legacyLoopLedger(c.id) })),
            ...corridors.map(c => ({ corridorId: c.id, file: loopPolicy(c.id, args.ledgerDir).ledger })),
        ] : []),
        ...args.closedLoopLedgers.map(file => ({ corridorId: '', file })),
    ]
}

function ledgerFiles(args: Args) {
    return [...corridors.map(c => join(args.ledgerDir, c.id + '-exec.jsonl')), ...sourcesFor(args).map(s => s.file)]
}

function readLedgers(args: Args) {
    const sources = sourcesFor(args)
    const read = (file: string) => args.snapshot ? readDashboardLedger(args.ledgerDir, file) : loadRecords(file)
    const ledgers = corridors.map(c => ({ corridorId: c.id, rows: read(join(args.ledgerDir, c.id + '-exec.jsonl')) }))
    const seenFiles = new Set<string>()
    for (const source of sources) {
        const file = resolve(source.file)
        if (seenFiles.has(file)) continue
        seenFiles.add(file)
        const rows = read(file)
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
    return ledgers
}

function exportOnce(args: Args, commit: string | null) {
    // Same shared rollout receipts the deploy check reads: <ledgerDir>/rollout/<corridor>.json.
    const receipts = Object.fromEntries(corridors.map(c => {
        try { return [c.id, readFileSync(join(args.ledgerDir, 'rollout', c.id + '.json'), 'utf8')] } catch { return [c.id, undefined] }
    }))
    const now = Date.now()
    const stages = corridorStages(corridors.map(c => c.id), receipts)
    const required = new Set(stages.filter(s => s.required).map(s => s.id))
    const active = corridors.filter(c => c.chain === 'sui' && required.has(c.id))
    const snapshot = args.snapshot ? readSnapshots(args.ledgerDir, active, now) : undefined
    const states = Object.fromEntries(stages.map(s => {
        const exchange = corridors.find(c => c.id === s.id)!.exchange
        // A local reader may lack the watch service's credentials. A recent heartbeat proves the watcher is running.
        const missing = !snapshot?.watch.scans[s.id] && policyMissing(exchange)
        return [s.id, corridorRunState(exchange, s.required, missing)]
    }))
    const service = readService(args.service)
    const out = resolve(args.out)
    const { suiPriceUsd, ...balances } = snapshot?.live ?? {}
    const inputs = [commit, service.unit, service.active, service.subState,
        states, balances, materialWatch(snapshot?.watch)]
    const output = args.snapshot ? dashboardOutput(out, args.ledgerDir, ledgerFiles(args), inputs, suiPriceUsd ?? null, now) : undefined
    if (output?.current) return output.current
    const status = buildDashboardStatus({
        ledgers: readLedgers(args), now, commit, service, walletAddress: SUI_DESTINATION, states, ...snapshot,
    })
    if (output?.save) return output.save(status)
    const json = JSON.stringify(status, null, 2) + '\n'
    assertNoSecrets(json)
    writeDashboardFile(out, json, 0o644)
    return status
}

export async function exportDashboard(argv: string[]) {
    return exportOnce(parseArgs(argv), resolveCommit())
}

function follow(argv: string[]) {
    const args = parseArgs([...argv.filter(x => x !== '--follow'), '--watch-snapshot'])
    const commit = resolveCommit()
    const files = corridors.flatMap(c => ['rollout', '.dashboard'].map(dir => join(args.ledgerDir, dir, c.id + '.json')))
    followDashboard([...ledgerFiles(args), ...files], () => {
        try { exportOnce(args, commit) }
        catch (error) {
            process.stderr.write(JSON.stringify({ event: 'dashboard_refresh_failed', reason: redactErrorMessage(error) }) + '\n')
        }
    })
}

function isMain() {
    try { return !!process.argv[1] && import.meta.url === pathToFileURL(realpathSync(process.argv[1])).href }
    catch { return false }
}

if (isMain()) {
    try {
        const argv = process.argv.slice(2)
        if (argv.includes('--follow')) follow(argv)
        else if (argv[0] === '--publication') {
            const args = parseArgs(argv.slice(1))
            const status = exportOnce(args, resolveCommit())
            const path = join(dirname(args.out), '.delivery.json')
            process.stdout.write(publicationPlan(status, existsSync(path) ? readFileSync(path, 'utf8') : ''))
        } else await exportDashboard(argv)
    }
    catch (error) {
        process.stderr.write(JSON.stringify({ event: 'dashboard_export_failed', reason: redactErrorMessage(error) }) + '\n')
        process.exitCode = 1
    }
}
