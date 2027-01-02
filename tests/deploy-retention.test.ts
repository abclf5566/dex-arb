import assert from 'node:assert/strict'
import { existsSync, mkdirSync, readdirSync, readFileSync, realpathSync, symlinkSync, utimesSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import test from 'node:test'
import { retentionPlan } from '../src/ops/deployReuse.ts'
import { withTempDir } from './tempDir.ts'

test('retain newest N plus both pointers, preserve caches and report the actual Tokyo difference', t => {
    const root = withTempDir('retention-', t)
    const releases = join(root, 'releases')
    const ids = ['aaaaaaa', 'bbbbbbb', 'ccccccc', 'ddddddd', 'eeeeeee']
    const [current, previous] = ['current', 'previous'].map(name => join(root, name))
    for (const [i, id] of ids.entries()) {
        const dir = join(releases, id)
        mkdirSync(join(dir, 'config'), { recursive: true })
        const marker = join(dir, 'RELEASE_SHA')
        writeFileSync(marker, id)
        utimesSync(marker, 100 + i, 100 + i)
    }
    const app = join(releases, ids[0])
    symlinkSync(app, current)
    symlinkSync('releases/bbbbbbb', previous)
    const cache = join(root, 'shared/node_modules', '1'.repeat(64))
    mkdirSync(cache, { recursive: true })
    for (const id of ids) symlinkSync(cache, join(releases, id, 'node_modules'))
    symlinkSync(cache, join(releases, 'fffffff'))
    mkdirSync(join(releases, 'unmanaged'))
    const policy = join(app, 'config/retained-releases.json')
    const logs: string[] = []
    const plan = () => retentionPlan(app, releases, current, previous, line => logs.push(line))
    writeFileSync(policy, '[]')
    assert.throws(plan, /Invalid retained/)
    assert.ok(existsSync(join(releases, 'ccccccc')))
    const original = '["ddddddd","9999999"]'
    writeFileSync(policy, original)
    plan()()
    assert.deepEqual(readdirSync(releases).sort(), ['aaaaaaa','bbbbbbb','ddddddd','eeeeeee','fffffff','unmanaged'])
    assert.equal(realpathSync(join(current, 'node_modules')), realpathSync(cache))
    assert.equal(readFileSync(policy, 'utf8'), original)
    assert.match(logs.at(-1)!, /repo-only=\["9999999"\] Tokyo-only=\["aaaaaaa","bbbbbbb","eeeeeee"\]/)
})
