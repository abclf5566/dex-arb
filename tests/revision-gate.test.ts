import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { test, type TestContext } from 'node:test'
import { revisionGate } from '../scripts/revision-gate.ts'

const shared = 'src/core/amounts.ts'
const gate = 'src/cex/gate.ts'
const checks = 'src/execution/corridor/suiChecks.ts'
const profile = (id: string) => 'config/corridors/' + id + '.json'

function fixture(t: TestContext) {
    const root = mkdtempSync(join(tmpdir(), 'revision-gate-'))
    const staged = process.env.ARB_CHECK_STAGED
    delete process.env.ARB_CHECK_STAGED
    t.after(() => {
        if (staged !== undefined) process.env.ARB_CHECK_STAGED = staged
        else delete process.env.ARB_CHECK_STAGED
        rmSync(root, { recursive: true, force: true })
    })
    const git = (...args: string[]) => execFileSync('git', ['-c', 'user.name=test', '-c', 'user.email=test@localhost', ...args],
        { cwd: root, stdio: ['ignore', 'ignore', 'inherit'] })
    const write = (path: string, data: unknown) => {
        mkdirSync(dirname(join(root, path)), { recursive: true })
        writeFileSync(join(root, path), JSON.stringify(data) + '\n')
    }
    const bump = (adapterRevision: unknown) => write(profile('gate-sui'), { id: 'gate-sui', adapterRevision })
    git('init', '-q')
    write('config/tx-affecting-files.json', {
        [shared]: { tier: 'chain', corridors: 'all', reason: 'sizes transfers' },
        [gate]: { tier: 'cex', corridors: ['gate-sui'], reason: 'places orders' },
    })
    bump(1)
    write(profile('kucoin-sui'), { id: 'kucoin-sui', adapterRevision: 2, enabled: false })
    for (const file of [shared, gate, checks]) write(file, 'original')
    git('add', '.')
    git('commit', '-qm', 'base')
    return { root, git, write, bump }
}

test('shared changes require every corridor including disabled profiles to advance', t => {
    const { root, write } = fixture(t)
    write(shared, 'changed')
    const errors = revisionGate(root)
    assert.equal(errors.length, 2)
    for (const id of ['gate-sui', 'kucoin-sui']) {
        assert.ok(errors.some(e => e.includes('chain-tier') && e.includes(shared) && e.includes('bump adapterRevision in ' + profile(id))))
    }
})

test('Gate changes affect only gate-sui and require a safe integer increase', t => {
    const { root, write, bump } = fixture(t)
    write(gate, 'changed')
    for (const revision of [1, 0, 1.5, '2', Number.MAX_SAFE_INTEGER + 1]) {
        bump(revision)
        const errors = revisionGate(root, { baseRef: 'HEAD' })
        assert.equal(errors.length, 1)
        assert.ok(errors[0].includes('cex-tier') && errors[0].includes(gate) && errors[0].includes(profile('gate-sui')))
    }
    bump(2)
    assert.deepEqual(revisionGate(root, { baseRef: 'HEAD' }), [])
})

test('staged and committed revisions are compared independently of worktree edits', t => {
    const { root, git, write, bump } = fixture(t)
    write(gate, 'changed')
    git('add', gate)
    bump(2)
    assert.equal(revisionGate(root).length, 1)
    git('add', profile('gate-sui'))
    bump(1)
    assert.deepEqual(revisionGate(root), [])
    git('commit', '-qm', 'bump adapter')
    assert.deepEqual(revisionGate(root, { baseRef: 'HEAD~1', targetRef: 'HEAD' }), [])
})

test('clean checkout and staged checks without a staged diff inspect the last commit', t => {
    const { root, git, write, bump } = fixture(t)
    assert.deepEqual(revisionGate(root), [])
    write(gate, 'changed')
    git('commit', '-qam', 'missing bump')
    assert.equal(revisionGate(root).length, 1)
    bump(2)
    process.env.ARB_CHECK_STAGED = '1'
    assert.equal(revisionGate(root).length, 1)
})

test('verification-only changes pass without a bump', t => {
    const { root, write } = fixture(t)
    write(checks, 'changed')
    assert.deepEqual(revisionGate(root), [])
})

test('a missing listed file fails even when Git metadata is absent', t => {
    const { root } = fixture(t)
    rmSync(join(root, '.git'), { recursive: true })
    assert.deepEqual(revisionGate(root), [])
    rmSync(join(root, gate))
    assert.ok(revisionGate(root)[0].includes(gate))
})
