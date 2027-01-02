import { execFileSync, spawnSync } from 'node:child_process'
import { existsSync, readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'

type Impact = { tier: 'chain' | 'cex'; corridors: 'all' | string[]; reason: string }
type Range = { baseRef: string; targetRef?: string }
type Target = { kind: 'worktree' } | { kind: 'staged' } | { kind: 'ref'; ref: string }

function comparison(root: string, git: (...args: string[]) => string, range?: Range) {
    const files = (output: string) => output.split('\0').filter(Boolean)
    const diff = (...refs: string[]) => files(git('diff', '--name-only', '-z', '--no-renames', ...refs, '--'))
    const worktree = (base: string) => [...diff(base), ...files(git('ls-files', '--others', '--exclude-standard', '-z'))]
    const result = (baseRef: string, target: Target, changed: string[]) => ({ baseRef, target, changed })
    if (range) {
        const { baseRef, targetRef } = range
        if (baseRef.startsWith('-') || targetRef?.startsWith('-')) throw Error('invalid ref')
        return targetRef ? result(baseRef, { kind: 'ref', ref: targetRef }, diff(baseRef, targetRef))
            : result(baseRef, { kind: 'worktree' }, worktree(baseRef))
    }
    if (!existsSync(join(root, '.git'))) return
    const staged = diff('--cached')
    if (staged.length) return result('HEAD', { kind: 'staged' }, staged)
    if (!process.env.ARB_CHECK_STAGED) {
        const changed = worktree('HEAD')
        if (changed.length) return result('HEAD', { kind: 'worktree' }, changed)
    }
    const parent = spawnSync('git', ['rev-parse', '--verify', '--quiet', 'HEAD~1'], { cwd: root, stdio: 'ignore' })
    if (parent.status === 0) return result('HEAD~1', { kind: 'ref', ref: 'HEAD' }, diff('HEAD~1', 'HEAD'))
}

export function revisionGate(root = '.', range?: Range): string[] {
    const git = (...args: string[]) => execFileSync('git', args, { cwd: root, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] })
    const read = (path: string) => readFileSync(join(root, path), 'utf8')
    const revision = (path: string, target: Target): number => {
        try {
            const data = target.kind === 'worktree' ? read(path) : git('show', (target.kind === 'ref' ? target.ref : '') + ':' + path)
            return JSON.parse(data).adapterRevision
        } catch { return NaN }
    }
    try {
        const impacts: Record<string, Impact> = JSON.parse(read('config/tx-affecting-files.json'))
        const missing = Object.keys(impacts).filter(path => !existsSync(join(root, path)))
        if (missing.length) return missing.map(path => 'Missing tx-affecting file ' + path)
        const change = comparison(root, git, range)
        if (!change) return []
        const all = readdirSync(join(root, 'config/corridors')).filter(f => f.endsWith('.json')).map(f => f.slice(0, -5))
        const tier = change.changed.some(f => Object.hasOwn(impacts, f) && impacts[f].tier !== 'chain') ? 'cex' : 'chain'
        const affected = new Map<string, string[]>()
        for (const path of change.changed) {
            if (!Object.hasOwn(impacts, path)) continue
            const { corridors } = impacts[path]
            for (const id of corridors === 'all' ? all : corridors) {
                const touched = affected.get(id) ?? []
                touched.push(path)
                affected.set(id, touched)
            }
        }
        const findings: string[] = []
        for (const [id, paths] of affected) {
            const path = 'config/corridors/' + id + '.json'
            const oldRev = revision(path, { kind: 'ref', ref: change.baseRef })
            const newRev = revision(path, change.target)
            if (Number.isSafeInteger(oldRev) && Number.isSafeInteger(newRev) && newRev > oldRev) continue
            findings.push(tier + '-tier: ' + id + ' changed ' + paths.join(', ') + ' — bump adapterRevision in ' + path)
        }
        return findings
    } catch { return ['Cannot determine adapter revisions from the tx-affecting file map and Git diff.'] }
}
