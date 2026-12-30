import { createHash } from 'node:crypto'
import { lstatSync, readFileSync, readlinkSync, renameSync, writeFileSync } from 'node:fs'
import { basename, dirname, join } from 'node:path'
import { links, manifest } from './deployHost.ts'
import { reuseNodeModules } from './deployPlan.ts'

const stat = (p: string) => lstatSync(p, { throwIfNoEntry: false })

export function verifyReusedRelease(target: string, bundle: string, shared: string, releases: string,
    stage: string, proof: string) {
    const parents = (name: string) => {
        const parts = name.split('/')
        for (let i = 1; i < parts.length; i++) {
            const parent = join(target, ...parts.slice(0, i))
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
        parents(from)
        const path = join(target, from), expected = join(shared, to)
        if (!stat(path)?.isSymbolicLink() || readlinkSync(path) !== expected)
            throw Error('Existing release has incorrect symlink: ' + from)
    }

    const modules = join(target, 'node_modules'), st = stat(modules)
    if (st?.isSymbolicLink()) {
        const destination = readlinkSync(modules)
        const owner = dirname(destination)
        if (basename(destination) !== 'node_modules' || dirname(owner) !== releases || owner === target ||
            !stat(owner)?.isDirectory() || !stat(destination)?.isDirectory())
            throw Error('Existing release has incorrect symlink: node_modules')
        const current = manifest(target), dependency = manifest(owner)
        if (!current || !dependency || !reuseNodeModules(dependency, current))
            throw Error('Existing release has incompatible node_modules symlink: node_modules')
    } else if (!st?.isDirectory()) {
        // A release that changed dependencies installs its own node_modules directory.
        throw Error('Existing release is missing or has invalid node_modules')
    }

    const next = join(stage, 'CHECK_PROOF.json')
    writeFileSync(next, proof)
    renameSync(next, join(target, 'CHECK_PROOF.json'))
}
