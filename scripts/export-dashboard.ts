import { readWatchdogAlerts } from '../src/ops/assetWatchdog.ts'
import { execFileSync } from 'node:child_process'
import { existsSync, readFileSync, readdirSync, realpathSync } from 'node:fs'
import { basename, dirname, join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { readSnapshots } from '../src/dashboard/watchSnapshot.ts'
import { dashboardOutput, followDashboard, materialWatch, writeDashboardFile } from '../src/dashboard/events.ts'
import { readDashboardLedger } from '../src/dashboard/ledgerCache.ts'
import { policyFor, supportedVenue } from '../src/cex/registry.ts'
import { corridors } from '../src/core/corridors.ts'
import { loadRecords } from '../src/core/ledger.ts'
import { closedLoopDir } from '../src/core/closedLoopCaps.ts'
import { assertNoSecrets, buildDashboardStatus, dashboardWalletAddresses, type ServiceStatus } from '../src/dashboard/exportStatus.ts'
import { hasCredentials } from '../src/cex/ccxtFactory.ts'
import { corridorRunState, corridorStages } from '../src/ops/deployStage.ts'
import { redactErrorMessage } from '../src/cex/errors.ts'

type Args = { out: string; ledgerDir: string; service?: string; snapshot: boolean; closedLoopLedgers: string[] }
function parseArgs(argv: string[]): Args {
    const args: Args = { out: '', ledgerDir: 'ledger', snapshot: false, closedLoopLedgers: [] }
    for (let i = 0; i < argv.length; i++) {
        const arg = argv[i]
        if (arg === '--out') args.out = argv[++i] ?? ''
        else if (arg === '--ledger-dir') args.ledgerDir = argv[++i] ?? ''
        else if (arg === '--service') args.service = argv[++i] ?? ''
        else if (arg === '--watch-snapshot' || arg === '--live-balances') args.snapshot = true
        else if (arg === '--include-closed-loops') continue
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

function directFiles(dir: string, pattern: RegExp) {
    try {
        return readdirSync(dir, { withFileTypes: true }).filter(f => f.isFile() && pattern.test(f.name))
            .map(f => resolve(dir, f.name))
    } catch (e) {
        if ((e as NodeJS.ErrnoException).code === 'ENOENT') return []
        throw e
    }
}

function ledgerFiles(args: Args) {
    const closed = new Set([...directFiles(closedLoopDir(args.ledgerDir), /\.jsonl$/), ...args.closedLoopLedgers.map(f => resolve(f))])
    const roots = directFiles(args.ledgerDir, /^[a-z0-9]+-sui-exec\.jsonl$/)
    return [...new Set([...roots, ...closed])].sort().map(file => {
        const closedLoop = closed.has(file)
        const venue = basename(file).match(/^([a-z0-9]+)(?:-sui-exec|\.jsonl)/)?.[1]
        return { file, closedLoop, corridorId: venue ? venue + '-sui' : '' }
    })
}

function exportOnce(args: Args, commit: string | null) {
    // Same shared rollout receipts the deploy check reads: <ledgerDir>/rollout/<corridor>.json.
    const receipts = Object.fromEntries(corridors.map(c => {
        try { return [c.id, readFileSync(join(args.ledgerDir, 'rollout', c.id + '.json'), 'utf8')] } catch { return [c.id, undefined] }
    }))
    const now = Date.now()
    const stages = corridorStages(corridors.map(c => c.id), receipts)
    const required = new Set(stages.filter(s => s.required).map(s => s.id))
    const active = corridors.filter(c => c.chain === 'sui' && (c.enabled !== false || required.has(c.id)))
    const walletAddresses = dashboardWalletAddresses()
    const snapshot = args.snapshot ? readSnapshots(args.ledgerDir, active, now, walletAddresses, required) : undefined
    const states = Object.fromEntries(stages.map(s => {
        const exchange = corridors.find(c => c.id === s.id)!.exchange
        // A local reader may lack the watch service's credentials. A recent heartbeat proves the watcher is running.
        const missing = !snapshot?.watch.scans[s.id] && policyMissing(exchange)
        return [s.id, corridorRunState(exchange, s.required, missing)]
    }))
    const service = readService(args.service)
    const out = resolve(args.out)
    const { suiPriceUsd, ...balances } = snapshot?.live ?? {}
    const files = ledgerFiles(args)
    const alerts = readWatchdogAlerts(args.ledgerDir, now)
    const inputs = [alerts, files.map(f => f.closedLoop), commit, service.unit, service.active, service.subState,
        states, walletAddresses, balances, materialWatch(snapshot?.watch)]
    const output = args.snapshot
        ? dashboardOutput(out, args.ledgerDir, files.map(f => f.file), inputs, suiPriceUsd ?? null, now) : undefined
    if (output?.current) return output.current
    const status = buildDashboardStatus({
        ledgers: files.map(f => ({ ...f, rows: args.snapshot ? readDashboardLedger(args.ledgerDir, f.file, f) : loadRecords(f.file) })),
        corridorIds: corridors.map(c => c.id), now, commit, service, walletAddresses, states, alerts, ...snapshot,
    })
    if (output?.save) {
        // The shared material-change comparison predates alerts. Publish alert-only changes too.
        const saved = output.save(status)
        if (JSON.stringify(saved.alerts) === JSON.stringify(alerts)) return saved
    }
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
    followDashboard([...ledgerFiles(args).map(f => f.file), ...files, join(args.ledgerDir, '*.jsonl'),
        join(args.ledgerDir, 'watchdog-alerts.jsonl'), join(closedLoopDir(args.ledgerDir), '*.jsonl')], () => {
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
        else await exportDashboard(argv)
    }
    catch (error) {
        process.stderr.write(JSON.stringify({ event: 'dashboard_export_failed', reason: redactErrorMessage(error) }) + '\n')
        process.exitCode = 1
    }
}
