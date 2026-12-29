import { spawnSync } from 'node:child_process'
import { lstatSync, readdirSync, readFileSync, readlinkSync, realpathSync } from 'node:fs'
import { basename, join } from 'node:path'
import { loadRecords } from '../core/ledger.ts'
import { dashboardProblem, evaluateService, idleBlockers, parseEvents, parseScanned } from './deployPlan.ts'
import { corridorStages, evaluateStages, idleProblems, idleScope } from './deployStage.ts'

export type Env = Record<string, string | undefined>
export type Io = {
    run: (cmd: string, args: string[], cwd?: string) => { status: number; out: string }
    cwdOf: (pid: number) => string
    sleep: (ms: number) => void
    now: () => number
    log: (line: string) => void
}

export const links: [string, string][] = [['.env', '.env'], ['config/wallets.json', 'config/wallets.json'], ['config/rules.json', 'config/rules.json'],
    ['src/bots/executor/bot.config.json', 'config/bot.config.json'], ['ledger', 'ledger']]
const statusUrl = 'https://abclf5566.github.io/dex-arb-dashboard/status.json'

export const real = (p: string) => { try { return realpathSync(p) } catch { return '' } }
const num = (v: string | undefined, d: number) => {
    if (v === undefined || v === '') return d
    if (!/^\d+$/.test(v)) throw Error('invalid_number:' + v)
    return Number(v)
}
export function manifest(dir: string) {
    try { return { pkg: JSON.parse(readFileSync(join(dir, 'package.json'), 'utf8')), lock: readFileSync(join(dir, 'package-lock.json'), 'utf8') } }
    catch { return undefined }
}
export const corridorsOf = (dir: string) => readdirSync(join(dir, 'config/corridors')).filter(n => n.endsWith('.json')).map(n => n.slice(0, -5))

// Read-only view of the host, shared by deployment and the remote dry run.
export function host(env: Env, io: Io, defaults: Record<string, number>) {
    const root = real(env.VPS_APP_ROOT!) || env.VPS_APP_ROOT!
    const service = env.VPS_SERVICE ?? 'dex-arb-watch.service', dash = env.VPS_DASHBOARD_SERVICE ?? 'dex-arb-dashboard.service'
    const idleMs = num(env.IDLE_TIMEOUT_SEC, 300) * 1000, quietMs = num(env.IDLE_QUIET_SEC, 120) * 1000
    const tickMaxAgeMs = num(env.IDLE_TICK_MAX_AGE_SEC, 120) * 1000
    const verifyMs = num(env.VERIFY_TIMEOUT_SEC, 180) * 1000, rounds = Math.max(3, num(env.VERIFY_ROUNDS, 3))
    const dashMs = num(env.DASHBOARD_TIMEOUT_SEC, 120) * 1000
    const scanned = parseScanned(env.EXPECTED_SCANNED, defaults), allowParked = env.DEPLOY_ALLOW_PARKED === '1'
    const releases = join(root, 'releases'), shared = join(root, 'shared'), current = join(root, 'current'), previous = join(root, 'previous')
    const must = (cmd: string, args: string[], cwd?: string) => {
        const r = io.run(cmd, args, cwd)
        if (r.status !== 0) throw Error(cmd + ' ' + args[0] + ' failed: ' + r.out.slice(-500))
        return r.out
    }
    const props = (unit: string): Record<string, string> =>
        Object.fromEntries(must('systemctl', ['show', unit, '-p', 'MainPID,ActiveState,NRestarts,InvocationID,Result'])
            .trim().split('\n').map(l => [l.slice(0, l.indexOf('=')), l.slice(l.indexOf('=') + 1)]))
    const sharedProblems = () => links.flatMap(([, to]) => {
        const p = join(shared, to), st = lstatSync(p, { throwIfNoEntry: false })
        if (!st) return ['Missing shared file: ' + p]
        if ((to === '.env' || to === 'config/wallets.json') && (!st.isFile() || (st.mode & 0o777) !== 0o600))
            return [p + ' must be a regular non-symlink file with mode 600']
        return []
    })
    const receiptsOf = (ids: string[]) => Object.fromEntries(ids.map(id => {
        try { return [id, readFileSync(join(shared, 'ledger/rollout', id + '.json'), 'utf8')] } catch { return [id, undefined] }
    }))
    const blockers = (corridors: string[], parked = allowParked) => {
        const dir = join(shared, 'ledger')
        const ledgers = readdirSync(dir).filter(n => n.endsWith('-sui-exec.jsonl')).map(n => loadRecords(join(dir, n)))
        const since = Math.floor((io.now() - Math.max(quietMs, tickMaxAgeMs)) / 1000) - 1
        const recent = io.run('journalctl', ['--no-pager', '-o', 'cat', '-u', service, '--since=@' + since])
        if (recent.status !== 0) throw Error('Cannot read journal for idle check')
        const events = parseEvents(recent.out)
        const stages = corridorStages(corridors, receiptsOf(corridors))
        const scope = idleScope(stages, events)
        const found = idleBlockers(ledgers, events, { corridors: scope.checked, now: io.now(), quietMs, tickMaxAgeMs, allowParked: parked })
        return { blockers: idleProblems(found, scope, stages), optional: scope.optional }
    }
    const health = (dir: string, oldPid: number) => {
        const p = props(service), pid = Number(p.MainPID)
        const bad = evaluateService({ current: real(current), pid, active: p.ActiveState, restarts: Number(p.NRestarts),
            cwd: pid > 0 ? io.cwdOf(pid) : '' }, dir, oldPid)
        const events = p.InvocationID ? parseEvents(io.run('journalctl', ['--no-pager', '-o', 'cat', '_SYSTEMD_INVOCATION_ID=' + p.InvocationID]).out) : []
        // Receipts live in shared/ledger/rollout, the target of the <release>/ledger symlink.
        const ids = corridorsOf(dir)
        const stages = corridorStages(ids, receiptsOf(ids))
        const ticks = evaluateStages(events, { corridors: ids, rounds, mode: env.VERIFY_MODE || 'live', scanned }, stages)
        return { pid, problems: [...bad, ...ticks.fatal, ...ticks.pending], fatal: ticks.fatal.length > 0 || Number(p.NRestarts) > 0,
            corridors: stages.map(s => s.id + ': ' + (s.required ? 'required' : 'optional') + ' (stage=' + s.stage + ')'),
            optional: ticks.optional }
    }
    const published = (dir: string) => {
        const r = io.run('curl', ['-fsS', '--max-time', '15', '-H', 'Cache-Control: no-cache', statusUrl + '?t=' + io.now()])
        return r.status !== 0 ? 'dashboard_status_unreachable' : dashboardProblem(r.out, basename(dir))
    }
    return { root, service, dash, idleMs, verifyMs, dashMs, scanned, releases, shared, current, previous,
        must, props, sharedProblems, blockers, health, published }
}

export const systemIo: Io = {
    run: (cmd, args, cwd) => {
        const r = spawnSync(cmd, args, { cwd, encoding: 'utf8', maxBuffer: 256 * 1024 * 1024, stdio: ['ignore', 'pipe', 'pipe'] })
        return { status: r.status ?? 1, out: (r.stdout ?? '') + (r.status ? r.stderr ?? String(r.error ?? '') : '') }
    },
    cwdOf: pid => { try { return readlinkSync('/proc/' + pid + '/cwd') } catch { return '' } },
    sleep: ms => { Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms) },
    now: Date.now,
    log: line => console.error(line),
}
