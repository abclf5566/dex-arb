import { existsSync } from 'node:fs'
import { join } from 'node:path'
import { corridorsOf, host, manifest, real, type Env, type Io } from './deployHost.ts'
import { reuseNodeModules } from './deployPlan.ts'

type Candidate = { ref: string; sha: string; corridors: string[]; scanned: Record<string, number>
    manifest: { pkg: { dependencies?: object; devDependencies?: object }; lock: string } }

// Remote dry run. Reads only: no files, locks, links or service actions.
export function inspect(c: Candidate, env: Env, io: Io) {
    const h = host(env, io, c.scanned)
    const live = real(h.current), previous = real(h.previous), target = join(h.releases, c.ref)
    const attempt = <T>(f: () => T) => { try { return f() } catch (e) { return { error: e instanceof Error ? e.message : String(e) } } }
    const modules = live && real(join(live, 'node_modules'))
    return {
        readOnly: true, sha: c.sha, current: live || null, previous: previous || null, target,
        targetExists: existsSync(target),
        liveHasReleaseSha: !!live && existsSync(join(live, 'RELEASE_SHA')),
        liveHasCheckProof: !!live && existsSync(join(live, 'CHECK_PROOF.json')),
        sharedProblems: h.sharedProblems(),
        nodeModules: modules && reuseNodeModules(manifest(live), c.manifest) ? 'reuse ' + modules : 'npm ci --omit=dev',
        expectedScanned: h.scanned,
        idle: attempt(() => {
            const { blockers, optional } = h.blockers(live ? corridorsOf(live) : c.corridors)
            return { ok: !blockers.length, blockers, optional }
        }),
        // The verification a new release must pass, applied to the running one.
        liveHealth: live ? attempt(() => h.health(live, 0)) : null,
        dashboard: attempt(() => ({ result: h.props(h.dash).Result, published: live ? h.published(live) || 'ok' : null })),
    }
}
