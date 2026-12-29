import { existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, renameSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { corridorsOf, host, links, manifest, real, type Env, type Io } from './deployHost.ts'
import { checkRelease, reuseNodeModules } from './deployPlan.ts'

const smokeEntries = ['scripts/watch.ts', 'scripts/export-dashboard.ts', 'src/cli/closedLoopTest.ts']

export function remoteDeploy(mode: string, ref: string, bundle: string, env: Env, io: Io) {
    const file = (name: string) => existsSync(join(bundle, name)) ? readFileSync(join(bundle, name), 'utf8') : ''
    const h = host(env, io, JSON.parse(file('expected-scanned.json') || '{}'))
    const { root, service, dash, releases, shared, current, previous, must } = h
    const missing = h.sharedProblems()
    if (missing.length) throw Error(missing[0])
    mkdirSync(releases, { recursive: true })
    const prev = real(current)
    const liveCorridors = prev ? corridorsOf(prev) : []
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
            const sha = file('sha').trim(), proof = file('CHECK_PROOF.json')
            checkRelease(sha, proof, ref)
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
            writeFileSync(join(app, 'RELEASE_SHA'), sha + '\n')
            writeFileSync(join(app, 'CHECK_PROOF.json'), proof)
            renameSync(app, target)
        } else if (!ref) target = real(previous)
        else {
            const hits = readdirSync(releases).filter(d => d.startsWith(ref) || ref.startsWith(d))
            if (hits.length !== 1) throw Error('Release not found: ' + ref)
            target = join(releases, hits[0])
        }
        if (!target || !existsSync(target) || lstatSync(target).isSymbolicLink() || !target.startsWith(releases + '/') || target === prev)
            throw Error('Invalid target release')

        const waitIdle = (corridors: string[], parked?: boolean) => {
            const deadline = io.now() + h.idleMs
            for (;;) {
                const blockers = h.blockers(corridors, parked)
                if (!blockers.length || io.now() >= deadline) return blockers
                io.sleep(5000)
            }
        }
        const blockers = waitIdle(prev ? liveCorridors : corridorsOf(target))
        if (blockers.length) {
            if (mode === 'deploy') rmSync(target, { recursive: true, force: true })
            throw Error('Not idle, aborted without switching: ' + blockers.join(' '))
        }

        const activate = (dir: string) => {
            const oldPid = Number(h.props(service).MainPID)
            swap(dir, current)
            if (io.run('sudo', ['systemctl', 'restart', service]).status !== 0) return ['restart_failed']
            const end = io.now() + h.verifyMs
            for (;;) {
                const { problems, fatal } = h.health(dir, oldPid)
                if (!problems.length) break
                if (fatal || io.now() >= end) return problems
                io.sleep(2000)
            }
            if (io.run('sudo', ['systemctl', 'start', dash]).status !== 0 || h.props(dash).Result !== 'success') return ['dashboard_failed']
            const dashEnd = io.now() + h.dashMs
            for (;;) {
                const problem = h.published(dir)
                if (!problem) break
                if (io.now() >= dashEnd) return [problem]
                io.sleep(15000)
            }
            // The wait for Pages can be long, so confirm the service survived it.
            const p = h.props(service)
            return p.ActiveState === 'active' && Number(p.NRestarts) === 0 ? [] : ['service_degraded_after_dashboard']
        }
        const attempt = (dir: string) => { try { return activate(dir) } catch (e) { return [String(e)] } }

        // previous always names the release just left, including after an automatic rollback.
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
        try { busy = waitIdle(corridorsOf(target), true) } catch (e) { busy = [String(e)] }
        if (busy.length) io.log('WARNING rolling back while busy: ' + busy.join(' '))
        io.log('automatic rollback to ' + prev)
        swap(target, previous)
        const again = attempt(prev)
        io.log(again.length ? 'Rollback verification FAILED: ' + again.join(' ') : 'Rollback verified')
        throw Error('automatic rollback completed')
    } finally { rmSync(stage, { recursive: true, force: true }) }
}
