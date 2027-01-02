import { execFileSync } from 'node:child_process'
import { corridorRevision } from './rollout.ts'

type ReplayEntry = { revision: string; commit: string; changed: string[]; introduced: string[] }
export type ReplayStamp = { sha: string; corridors: Record<string, ReplayEntry[]> }

export function replayHistory(root: string) {
    const git = (...args: string[]) => execFileSync('git', args, {
        cwd: root, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], maxBuffer: 16 * 1024 * 1024
    })
    const commit = (ref: string) => git('rev-parse', '--verify', '--end-of-options', ref + '^{commit}').trim()
    function* revisions(id: string, sha: string) {
        const path = 'config/corridors/' + id + '.json'
        const seen = new Set<string>()
        for (const ref of git('log', '--format=%H', sha, '--', path).trim().split('\n')) {
            if (!ref || !git('ls-tree', ref, '--', path)) continue // deleted profile
            const revision = corridorRevision(JSON.parse(git('show', ref + ':' + path)))
            if (seen.has(revision)) continue
            seen.add(revision)
            yield { revision, commit: ref }
        }
    }
    const diff = (from: string, sha: string) =>
        git('diff', '--name-only', '--no-renames', '-z', from, sha, '--').split('\0').filter(Boolean)
    function stamp(sha: string): ReplayStamp {
        const corridors: ReplayStamp['corridors'] = {}
        for (const path of git('ls-tree', '--name-only', sha, 'config/corridors/').split('\n')) {
            if (!path.endsWith('.json')) continue
            const id = path.slice('config/corridors/'.length, -5)
            corridors[id] = Array.from(revisions(id, sha), entry => ({
                ...entry, changed: diff(entry.commit, sha),
                introduced: git('log', '-1', '--root', '--diff-merges=first-parent', '--format=', '--name-only',
                    '--no-renames', '-z', entry.commit, '--').split('\0').filter(Boolean)
            }))
        }
        return { sha, corridors }
    }
    return { commit, revisions, diff, stamp }
}
