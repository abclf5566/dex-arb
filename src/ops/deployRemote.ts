import { spawnSync } from 'node:child_process'
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, readlinkSync, realpathSync, renameSync,
    rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { loadRecords } from '../core/ledger.ts'
import { evaluateService, evaluateTicks, idleBlockers, parseEvents, parseScanned, reuseNodeModules } from './deployPlan.ts'

type Env = Record<string, string | undefined>
export type Io = {
    run: (cmd: string, args: string[], cwd?: string) => { status: number; out: string }
    cwdOf: (pid: number) => string
    sleep: (ms: number) => void
    now: () => number
    log: (line: string) => void
}

const links: [string, string][] = [['.env', '.env'], ['config/wallets.json', 'config/wallets.json'], ['config/rules.json', 'config/rules.json'],
    ['src/bots/executor/bot.config.json', 'config/bot.config.json'], ['ledger', 'ledger']]
const smokeEntries = ['scripts/watch.ts', 'scripts/export-dashboard.ts', 'src/cli/closedLoopTest.ts']

const real = (p: string) => { try { return realpathSync(p) } catch { return '' } }
const num = (v: string | undefined, d: number) => {
    if (v === undefined || v === '') return d
    if (!/^\d+$/.test(v)) throw Error('invalid_number:' + v)
    return Number(v)
}
function manifest(dir: string) {
    try { return { pkg: JSON.parse(readFileSync(join(dir, 'package.json'), 'utf8')), lock: readFileSync(join(dir, 'package-lock.json'), 'utf8') } }
    catch { return undefined }
}

export function remoteDeploy(mode: string, ref: string, bundle: string, env: Env, io: Io) {
    const root = real(env.VPS_APP_ROOT!) || env.VPS_APP_ROOT!
    const service = env.VPS_SERVICE ?? 'dex-arb-watch.service', dash = env.VPS_DASHBOARD_SERVICE ?? 'dex-arb-dashboard.service'
    const idleMs = num(env.IDLE_TIMEOUT_SEC, 300) * 1000, quietMs = num(env.IDLE_QUIET_SEC, 30) * 1000
    const verifyMs = num(env.VERIFY_TIMEOUT_SEC, 180) * 1000, rounds = Math.max(3, num(env.VERIFY_ROUNDS, 3))
    const scanned = parseScanned(env.EXPECTED_SCANNED ?? '')
    const releases = join(root, 'releases'), shared = join(root, 'shared'), current = join(root, 'current'), previous = join(root, 'previous')
    const must = (cmd: string, args: string[], cwd?: string) => {
        const r = io.run(cmd, args, cwd)
        if (r.status !== 0) throw Error(cmd + ' ' + args[0] + ' failed: ' + r.out.slice(-500))
        return r.out
    }
    const props = (unit: string) => Object.fromEntries(must('systemctl', ['show', unit, '-p', 'MainPID,ActiveState,NRestarts,InvocationID,Result'])
        .trim().split('\n').map(l => [l.slice(0, l.indexOf('=')), l.slice(l.indexOf('=') + 1)]))
    const journal = (args: string[]) => parseEvents(io.run('journalctl', ['--no-pager', '-o', 'cat', ...args]).out)

    for (const [, to] of links) {
        const p = join(shared, to), st = lstatSync(p, { throwIfNoEntry: false })
        if (!st) throw Error('Missing shared file: ' + p)
        if ((to === '.env' || to === 'config/wallets.json') && (!st.isFile() || (st.mode & 0o777) !== 0o600))
            throw Error(p + ' must be a regular non-symlink file with mode 600')
    }
    mkdirSync(releases, { recursive: true })
    const prev = real(current), oldPrevious = real(previous)
    const stage = mkdtempSync(join(root, '.stage.'))
    const swap = (target: string, link: string) => {
        const tmp = join(stage, 'link')
        must('ln', ['-sfn', target, tmp])
        must('mv', ['-T', tmp, link])
    }
    try {
        let target = join(releases, ref)
        if (mode === 'deploy') {
            if (existsSync(target)) throw Error('Release exists. Use --rollback ' + ref)
            const app = join(stage, 'app')
            mkdirSync(app)
            must('tar', ['-xzf', join(bundle, 'release.tgz'), '-C', app])
            must('sha256sum', ['--quiet', '-c', join(bundle, 'manifest.sha256')], app)
            for (const f of ['config/chains.json', 'config/roadmap.json']) if (!existsSync(join(app, f))) throw Error('Missing release file: ' + f)
            const next = manifest(app)
            if (!next) throw Error('Missing package manifest')
            const modules = prev && real(join(prev, 'node_modules'))
            if (modules && reuseNodeModules(manifest(prev), next)) {
                symlinkSync(modules, join(app, 'node_modules'))
                io.log('node_modules reused from ' + modules)
            } else must('npm', ['ci', '--omit=dev', '--no-audit', '--no-fund'], app)
            must(process.execPath, ['--check', 'scripts/rollout.ts'], app)
            must(process.execPath, ['--input-type=module', '-e', smokeEntries.map(f => "await import('./" + f + "')").join(';') + ';process.exit(0)'], app)
            mkdirSync(join(app, 'src/bots/executor'), { recursive: true })
            for (const [from, to] of links) {
                rmSync(join(app, from), { recursive: true, force: true })
                symlinkSync(join(shared, to), join(app, from))
            }
            writeFileSync(join(app, 'RELEASE_SHA'), readFileSync(join(bundle, 'sha')))
            if (existsSync(join(bundle, 'CHECK_PROOF.json'))) writeFileSync(join(app, 'CHECK_PROOF.json'), readFileSync(join(bundle, 'CHECK_PROOF.json')))
            renameSync(app, target)
        } else if (!ref) target = oldPrevious
        else {
            const hits = readdirSync(releases).filter(d => d.startsWith(ref) || ref.startsWith(d))
            if (hits.length !== 1) throw Error('Release not found: ' + ref)
            target = join(releases, hits[0])
        }
        if (!target || !existsSync(target) || lstatSync(target).isSymbolicLink() || !target.startsWith(releases + '/') || target === prev)
            throw Error('Invalid target release')

        const waitIdle = (allowParked: boolean) => {
            const deadline = io.now() + idleMs, dir = join(shared, 'ledger')
            for (;;) {
                const ledgers = readdirSync(dir).filter(n => n.endsWith('-sui-exec.jsonl')).map(n => loadRecords(join(dir, n)))
                const recent = io.run('journalctl', ['--no-pager', '-o', 'cat', '-u', service, '-n', '500'])
                if (recent.status !== 0) throw Error('Cannot read journal for idle check')
                const blockers = idleBlockers(ledgers, parseEvents(recent.out), io.now(), quietMs, allowParked)
                if (!blockers.length || io.now() >= deadline) return blockers
                io.sleep(5000)
            }
        }
        const blockers = waitIdle(env.DEPLOY_ALLOW_PARKED === '1')
        if (blockers.length) {
            if (mode === 'deploy') rmSync(target, { recursive: true, force: true })
            throw Error('Not idle, aborted without switching: ' + blockers.join(' '))
        }

        const activate = (dir: string) => {
            const oldPid = Number(props(service).MainPID)
            const corridors = readdirSync(join(dir, 'config/corridors')).filter(n => n.endsWith('.json')).map(n => n.slice(0, -5))
            const want = { corridors, rounds, mode: env.VERIFY_MODE || 'live', scanned }
            swap(dir, current)
            if (io.run('sudo', ['systemctl', 'restart', service]).status !== 0) return ['restart_failed']
            const end = io.now() + verifyMs
            for (;;) {
                const p = props(service), pid = Number(p.MainPID)
                const bad = evaluateService({ current: real(current), pid, active: p.ActiveState, restarts: Number(p.NRestarts),
                    cwd: pid > 0 ? io.cwdOf(pid) : '' }, dir, oldPid)
                const ticks = evaluateTicks(p.InvocationID ? journal(['_SYSTEMD_INVOCATION_ID=' + p.InvocationID]) : [], want)
                const problems = [...bad, ...ticks.fatal, ...ticks.pending]
                if (!problems.length) break
                if (ticks.fatal.length || Number(p.NRestarts) > 0 || io.now() >= end) return problems
                io.sleep(2000)
            }
            if (io.run('sudo', ['systemctl', 'start', dash]).status !== 0 || props(dash).Result !== 'success') return ['dashboard_failed']
            return []
        }
        const attempt = (dir: string) => { try { return activate(dir) } catch (e) { return [String(e)] } }

        if (prev) swap(prev, previous)
        const problems = attempt(target)
        if (!problems.length) { io.log('Active ' + target); return }
        io.log('Verification failed: ' + problems.join(' '))
        if (!prev) {
            io.run('sudo', ['systemctl', 'stop', service])
            rmSync(current, { force: true })
            throw Error('Verification failed and no previous release')
        }
        // Give a trade opened by the failed release time to finish; parked trades must not block the way back.
        let busy: string[]
        try { busy = waitIdle(true) } catch (e) { busy = [String(e)] }
        if (busy.length) io.log('WARNING rolling back while busy: ' + busy.join(' '))
        io.log('automatic rollback to ' + prev)
        const again = attempt(prev)
        if (oldPrevious && oldPrevious !== prev) swap(oldPrevious, previous)
        else rmSync(previous, { force: true })
        io.log(again.length ? 'Rollback verification FAILED: ' + again.join(' ') : 'Rollback verified')
        throw Error('automatic rollback completed')
    } finally { rmSync(stage, { recursive: true, force: true }) }
}

export const systemIo: Io = {
    run: (cmd, args, cwd) => {
        const r = spawnSync(cmd, args, { cwd, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024, stdio: ['ignore', 'pipe', 'pipe'] })
        return { status: r.status ?? 1, out: (r.stdout ?? '') + (r.status ? r.stderr ?? String(r.error ?? '') : '') }
    },
    cwdOf: pid => { try { return readlinkSync('/proc/' + pid + '/cwd') } catch { return '' } },
    sleep: ms => { Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms) },
    now: Date.now,
    log: line => console.error(line),
}
