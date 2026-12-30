import { accessSync, constants, existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync,
    readFileSync, renameSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { corridorsOf, host, links, manifest, real, type Env, type Io } from './deployHost.ts'
import { checkRelease, reuseNodeModules, rollbackGate } from './deployPlan.ts'
import { verifyReusedRelease } from './deployReuse.ts'

const smokeEntries = ['scripts/watch.ts', 'scripts/export-dashboard.ts', 'src/cli/closedLoopTest.ts']

export function refreshDashboardTracking(shared: string, io: Pick<Io, 'log' | 'run'>) {
    const pages = join(shared, 'dashboard-pages')
    const key = join(shared, 'dashboard_deploy_key')
    if (!existsSync(join(pages, '.git')) || !existsSync(key)) return
    try {
        accessSync(key, constants.R_OK)
        let repo = ''
        for (const name of ['dashboard.env', '.env']) {
            const config = join(shared, name)
            if (!existsSync(config)) continue
            for (const line of readFileSync(config, 'utf8').split(/\r?\n/)) {
                const entry = /^\s*DASHBOARD_REPO\s*=(.*)$/.exec(line)
                if (entry) repo = entry[1].replace(/(^|\s)#.*$/, '').trim().replace(/^(['"])(.*)\1$/, '$2').trim()
            }
            if (repo) break
        }
        if (!repo) return
        const quotedKey = "'" + key.replaceAll("'", "'\\''") + "'"
        const ssh = 'ssh -o BatchMode=yes -o ConnectTimeout=8 -o IdentitiesOnly=yes -i ' + quotedKey
        const result = io.run('timeout', ['-k', '3', '20', 'env', 'GIT_SSH_COMMAND=' + ssh,
            'git', '-C', pages, 'fetch', '--no-tags', 'origin', '+refs/heads/main:refs/remotes/origin/main'])
        if (result.status === 0) return io.log('dashboard_legacy_tracking_refreshed')
    } catch { /* Rollback must remain available even if the dashboard is offline. */ }
    io.log('WARNING dashboard_legacy_tracking_refresh_failed')
}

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
        if (mode === 'deploy') {
            const sha = file('sha').trim(), proof = file('CHECK_PROOF.json')
            checkRelease(sha, proof, ref)
            const existing = lstatSync(target, { throwIfNoEntry: false })
            if (existing) {
                const marker = join(target, 'RELEASE_SHA')
                const markerStat = lstatSync(marker, { throwIfNoEntry: false })
                const actual = existing.isDirectory() && markerStat?.isFile() ? readFileSync(marker, 'utf8').trim() : ''
                if (actual !== sha) throw Error('Release exists with different or missing RELEASE_SHA: ' + ref)
                verifyReusedRelease(target, bundle, shared, releases, stage, proof)
                reused = true
                io.log('Reusing existing release ' + target)
            } else {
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
            }
        } else if (!ref) target = real(previous)
        else {
            const hits = readdirSync(releases).filter(d => d.startsWith(ref) || ref.startsWith(d))
            if (hits.length !== 1) throw Error('Release not found: ' + ref)
            target = join(releases, hits[0])
        }
        if (reused && target && target.startsWith(releases + '/') && real(target) === prev) {
            io.log('Already active ' + target)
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
        if (mode === 'rollback') refreshDashboardTracking(shared, io)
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
        if (!problems.length) { io.log('Active ' + target); followUp(target); return }
        io.log('Verification failed: ' + problems.join(' '))
        if (!prev) {
            io.run('sudo', ['systemctl', 'stop', service])
            rmSync(current, { force: true })
            throw Error('Verification failed and no previous release')
        }
        // Give a trade opened by the failed release time to finish; parked trades must not block the way back.
        refreshDashboardTracking(shared, io)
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
