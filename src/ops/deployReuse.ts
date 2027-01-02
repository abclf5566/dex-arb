import { createHash } from 'node:crypto'
import { copyFileSync, readdirSync, realpathSync, rmSync, lstatSync, mkdirSync,
    symlinkSync, readFileSync, readlinkSync, renameSync, writeFileSync } from 'node:fs'
import { basename, dirname, join, resolve } from 'node:path'
import { links } from './deployHost.ts'
import { sharedModules } from './deployPlan.ts'

const stat = (p: string) => lstatSync(p, { throwIfNoEntry: false })

export function verifyReusedRelease(target: string, bundle: string, shared: string) {
    const parents = (name: string, create = false) => {
        const parts = name.split('/')
        for (let i = 1; i < parts.length; i++) {
            const parent = join(target, ...parts.slice(0, i))
            if (create && !stat(parent)) mkdirSync(parent)
            if (!stat(parent)?.isDirectory()) throw Error('Existing release has invalid parent directory: ' + name)
        }
    }
    let content: string
    try { content = readFileSync(join(bundle, 'manifest.sha256'), 'utf8') }
    catch { throw Error('Missing release manifest') }
    const entries = content.split('\n').filter(Boolean)
    if (!entries.length) throw Error('Missing release manifest')
    const sharedPaths = new Set(links.map(([from]) => from))
    for (const entry of entries) {
        const m = /^([0-9a-f]{64}) [ *](.+)$/.exec(entry)
        if (!m) throw Error('Invalid release manifest')
        const name = m[2].startsWith('./') ? m[2].slice(2) : m[2]
        if (name.startsWith('/') || name.split('/').some(p => !p || p === '.' || p === '..'))
            throw Error('Invalid release manifest path: ' + name)
        if (sharedPaths.has(name)) continue
        parents(name)
        const path = join(target, name)
        if (!stat(path)?.isFile() || createHash('sha256').update(readFileSync(path)).digest('hex') !== m[1])
            throw Error('Existing release file missing or checksum mismatch: ' + name)
    }

    for (const [from, to] of links) {
        const path = join(target, from), expected = join(shared, to)
        const bot = to === 'config/bot.config.json'
        parents(from, bot)
        if (bot && !stat(path)) symlinkSync(expected, path)
        if (!stat(path)?.isSymbolicLink() || readlinkSync(path) !== expected)
            throw Error('Existing release has incorrect symlink: ' + from)
    }
}

export function linkModules(app: string, shared: string, releases: string, stage: string,
    must: (cmd: string, args: string[], cwd: string) => string) {
    const modules = join(app, 'node_modules'), st = stat(modules)
    const files = ['package.json', 'package-lock.json']
    if (files.some(f => !stat(join(app, f))?.isFile())) throw Error('Missing package manifest')
    const cache = sharedModules(shared, readFileSync(join(app, 'package-lock.json')))
    const parent = dirname(cache)
    if (!stat(parent)) mkdirSync(parent)
    if (!stat(parent)?.isDirectory()) throw Error('Invalid shared node_modules directory')
    if (st?.isSymbolicLink()) {
        const destination = resolve(app, readlinkSync(modules)), owner = dirname(destination)
        const legacy = dirname(owner) === releases && owner !== app && basename(destination) === 'node_modules'
        const hashed = owner === parent && /^[a-f0-9]{64}$/.test(basename(destination))
        if (!hashed && !legacy) throw Error('Existing release has incorrect symlink: node_modules')
    } else if (st && !st.isDirectory()) throw Error('Existing release has invalid node_modules')

    if (!stat(cache)) {
        const install = join(stage, 'install')
        mkdirSync(install)
        for (const f of files) copyFileSync(join(app, f), join(install, f))
        must('npm', ['ci', '--omit=dev', '--no-audit', '--no-fund'], install)
        const installed = join(install, 'node_modules')
        // Node resolves packages by realpath. Let hoisted dependencies find siblings under the hash.
        symlinkSync('.', join(installed, 'node_modules'))
        renameSync(installed, cache)
    }
    if (!stat(cache)?.isDirectory()) throw Error('Invalid dependency cache: ' + cache)
    const lookup = join(cache, 'node_modules')
    if (!stat(lookup)) symlinkSync('.', lookup)
    if (!stat(lookup)?.isSymbolicLink() || readlinkSync(lookup) !== '.') throw Error('Invalid module lookup: ' + lookup)
    if (st?.isSymbolicLink() && readlinkSync(modules) === cache) return
    const next = join(stage, 'modules-link')
    symlinkSync(cache, next)
    // Preserve a legacy installation in case another release still uses it.
    const backup = join(app, 'node_modules.legacy')
    if (st?.isDirectory()) {
        if (stat(backup)) throw Error('Existing node_modules backup: ' + backup)
        renameSync(modules, backup)
    }
    try { renameSync(next, modules) }
    catch (error) {
        if (st?.isDirectory()) renameSync(backup, modules)
        throw error
    }
}

export function refreshMetadata(app: string, stage: string, proof: string, history: string) {
    for (const [name, content] of [['REPLAY_HISTORY.json', history], ['CHECK_PROOF.json', proof]]) {
        if (!content) continue
        const next = join(stage, name)
        writeFileSync(next, content)
        renameSync(next, join(app, name))
    }
}

// Validate the archived policy before activation. Prune only after verification.
export function retentionPlan(app: string, releases: string, current: string, previous: string, log: (line: string) => void) {
    const repo: unknown = JSON.parse(readFileSync(join(app, 'config/retained-releases.json'), 'utf8'))
    const ref = /^[a-f0-9]{7,40}$/
    if (!Array.isArray(repo) || !repo.length || new Set(repo).size !== repo.length ||
        repo.some(id => typeof id !== 'string' || !ref.test(id))) throw Error('Invalid retained release list')
    return () => {
        const root = realpathSync(releases)
        const list = () => readdirSync(root, { withFileTypes: true })
            .filter(d => d.isDirectory() && ref.test(d.name)).map(d => d.name)
        const ordered = list().map(id => {
            const dir = join(root, id)
            const marker = stat(join(dir, 'RELEASE_SHA'))
            return { id, time: marker?.isFile() ? marker.mtimeMs : lstatSync(dir).mtimeMs }
        }).sort((a, b) => b.time - a.time || a.id.localeCompare(b.id))
        const keep = new Set(ordered.slice(0, repo.length).map(r => r.id))
        for (const link of [current, previous]) {
            if (!stat(link)) continue
            const active = realpathSync(link)
            if (dirname(active) !== root) throw Error('Invalid release pointer: ' + link)
            keep.add(basename(active))
        }
        // Older deployments may link modules through another release, even transitively.
        for (const id of keep) {
            const modules = join(root, id, 'node_modules')
            if (!stat(modules)?.isSymbolicLink()) continue
            const owner = dirname(resolve(dirname(modules), readlinkSync(modules)))
            if (dirname(owner) === root) keep.add(basename(owner))
        }
        for (const { id } of ordered) {
            if (keep.has(id)) continue
            rmSync(join(root, id), { recursive: true })
            log('Pruned release ' + id)
        }
        const host = list().sort()
        const missing = repo.filter(id => !host.includes(id)), extra = host.filter(id => !repo.includes(id))
        if (missing.length || extra.length)
            log('WARNING retained releases mismatch: repo-only=' + JSON.stringify(missing) + ' Tokyo-only=' + JSON.stringify(extra))
        else log('Retained releases match: ' + host.join(','))
    }
}
