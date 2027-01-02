import { existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync,
    readFileSync, renameSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { corridorsOf, host, links, real, type Env, type Io } from './deployHost.ts'
import { checkRelease, rollbackGate } from './deployPlan.ts'
import { linkModules, refreshMetadata, retentionPlan, verifyReusedRelease } from './deployReuse.ts'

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
        let reused = false
        let retain: (() => void) | undefined
        if (mode === 'deploy' || mode === 'prepare') {
            const sha = file('sha').trim(), proof = file('CHECK_PROOF.json')
            checkRelease(sha, proof, ref)
            const history = file('REPLAY_HISTORY.json')
            if (history && JSON.parse(history).sha !== sha) throw Error('Replay history SHA mismatch')
            const existing = lstatSync(target, { throwIfNoEntry: false })
            const app = existing ? target : join(stage, 'app')
            if (existing) {
                const marker = join(target, 'RELEASE_SHA')
                const markerStat = lstatSync(marker, { throwIfNoEntry: false })
                const actual = existing.isDirectory() && markerStat?.isFile() ? readFileSync(marker, 'utf8').trim() : ''
                if (actual !== sha) throw Error('Release exists with different or missing RELEASE_SHA: ' + ref)
                verifyReusedRelease(target, bundle, shared)
                reused = true
                io.log('Reusing existing release ' + target)
            } else {
                mkdirSync(app)
                must('tar', ['-xzf', join(bundle, 'release.tgz'), '-C', app])
                must('sha256sum', ['--quiet', '-c', join(bundle, 'manifest.sha256')], app)
                for (const f of ['config/chains.json', 'config/roadmap.json']) if (!existsSync(join(app, f))) throw Error('Missing release file: ' + f)
            }
            retain = retentionPlan(app, releases, current, previous, io.log)
            linkModules(app, shared, releases, stage, must)
            refreshMetadata(app, stage, proof, history)
            if (!existing) {
                must(process.execPath, ['--check', 'scripts/rollout.ts'], app)
                must(process.execPath, ['--input-type=module', '-e', smokeEntries.map(f => "await import('./" + f + "')").join(';') + ';process.exit(0)'], app)
                mkdirSync(join(app, 'src/bots/executor'), { recursive: true })
                for (const [from, to] of links) {
                    rmSync(join(app, from), { recursive: true, force: true })
                    symlinkSync(join(shared, to), join(app, from))
                }
                writeFileSync(join(app, 'RELEASE_SHA'), sha + '\n')
                renameSync(app, target)
            }
            if (mode === 'prepare') return io.log('Prepared release ' + target)
        } else if (!ref) target = real(previous)
        else {
            const hits = readdirSync(releases).filter(d => d.startsWith(ref) || ref.startsWith(d))
            if (hits.length !== 1) throw Error('Release not found: ' + ref)
            target = join(releases, hits[0])
        }
        if (reused && target && target.startsWith(releases + '/') && real(target) === prev) {
            io.log('Already active ' + target)
            retain?.()
            return
        }
        if (!target || !existsSync(target) || lstatSync(target).isSymbolicLink() || !target.startsWith(releases + '/') || target === prev)
            throw Error('Invalid target release')

        const waitIdle = (check: () => string[]) => {
            const deadline = io.now() + h.idleMs
            for (;;) {
                const blockers = check()
                if (!blockers.length || io.now() >= deadline) return blockers
                io.sleep(5000)
            }
        }
        const beforeRollback = (corridors: string[], parked?: boolean, force = false) => () => {
            const gate = rollbackGate(h.props(service).ActiveState, corridors, h.blockers(corridors, parked).blockers, force)
            if (gate.skipped) io.log('WARNING rolling back without waiting (' + gate.skipped + ')')
            return gate.wait
        }
        const watched = prev ? liveCorridors : corridorsOf(target)
        const blockers = waitIdle(mode === 'deploy' ? () => h.blockers(watched).blockers : beforeRollback(watched, undefined, env.ROLLBACK_FORCE === '1'))
        if (blockers.length) {
            if (mode === 'deploy' && !reused) rmSync(target, { recursive: true, force: true })
            throw Error('Not idle, aborted without switching: ' + blockers.join(' ') + (mode === 'deploy' ? '' : ' (use --force to override)'))
        }

        const activate = (dir: string) => {
            const oldPid = Number(h.props(service).MainPID)
            swap(dir, current)
            if (io.run('sudo', ['systemctl', 'restart', service]).status !== 0) return ['restart_failed']
            const end = io.now() + h.verifyMs
            let reported = ''
            for (;;) {
                const { problems, fatal, corridors, optional } = h.health(dir, oldPid)
                const report = [...corridors, ...optional].join(' | ')
                if (report !== reported) { io.log(report); reported = report }
                if (!problems.length) break
                if (fatal || io.now() >= end) return problems
                io.sleep(2000)
            }
            if (io.run('sudo', ['systemctl', 'start', dash]).status !== 0 || h.props(dash).Result !== 'success') return ['dashboard_failed']
            return []
        }
        // GitHub Pages may serve a cached copy for ten minutes, so this only warns.
        const followUp = (dir: string) => {
            const end = io.now() + h.dashMs
            for (;;) {
                const problem = h.published(dir)
                if (!problem) return
                if (io.now() >= end) return io.log('WARNING public dashboard not confirmed: ' + problem)
                io.sleep(15000)
            }
        }
        const attempt = (dir: string) => { try { return activate(dir) } catch (e) { return [String(e)] } }

        // previous always names the release just left, including after an automatic rollback.
        if (prev) swap(prev, previous)
        const problems = attempt(target)
        if (!problems.length) { io.log('Active ' + target); retain?.(); followUp(target); return }
        io.log('Verification failed: ' + problems.join(' '))
        if (!prev) {
            io.run('sudo', ['systemctl', 'stop', service])
            rmSync(current, { force: true })
            throw Error('Verification failed and no previous release')
        }
        // Give a trade opened by the failed release time to finish; parked trades must not block the way back.
        let busy: string[]
        try { busy = waitIdle(beforeRollback(corridorsOf(target), true)) } catch (e) { busy = [String(e)] }
        if (busy.length) io.log('WARNING rolling back while busy: ' + busy.join(' '))
        io.log('automatic rollback to ' + prev)
        swap(target, previous)
        const again = attempt(prev)
        io.log(again.length ? 'Rollback verification FAILED: ' + again.join(' ') : 'Rollback verified')
        if (!again.length) followUp(prev)
        throw Error('automatic rollback completed')
    } finally { rmSync(stage, { recursive: true, force: true }) }
}
