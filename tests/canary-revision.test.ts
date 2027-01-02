import test from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { corridorFor, primary } from '../src/adapters/index.ts'
import { ledgerFor, type Corridor } from '../src/core/corridors.ts'
import { lifecycle } from '../src/core/engine.ts'
import { appendTransition, lintLedger, loadRecords } from '../src/core/ledger.ts'
import { assertStage, corridorRevision, recordCanarySettlement, rolloutMode } from '../src/core/rollout.ts'
import { liveLimits } from '../src/execution/corridor/riskGuard.ts'
import { owner } from './closedLoopFixture.ts'
import { isolatedRollout } from './rolloutFixture.ts'
import { inTempDir } from './tempDir.ts'

const previous = (c: Corridor) => ({ ...c, adapterRevision: c.adapterRevision - 1 })
const pathsFor = (c: Corridor) => join('ledger/rollout', c.id + '.paths.json')
const read = (file: string) => JSON.parse(readFileSync(file, 'utf8'))

async function trade(corridor: Corridor, path: 1 | 2, tradeId: string, file = ledgerFor(corridor),
    { retry = false, settle = true, dryRun = false } = {}) {
    const run = lifecycle({
        corridor, file, retry, limit: 1000, trade: { path, tradeId, dryRun, symbol: 'ABC', usd: 2.5 },
        validate: () => 'abc', quote: async () => ({ edge: 100 }), acquireAsset: () => () => {}
    })
    try {
        const { planned } = await run.plan()
        if (settle) run.record('settled', { realizedUsd: 0 })
        return planned
    } finally { run.release() }
}

test('only the first settlement per path in this revision counts toward promotion', async t => {
    inTempDir(t, 'upgrade-')
    const total = process.env.ARB_TOTAL_USD_CENTS
    delete process.env.ARB_TOTAL_USD_CENTS
    t.after(() => { if (total !== undefined) process.env.ARB_TOTAL_USD_CENTS = total })
    const old = previous(primary), newer = { ...primary, adapterRevision: primary.adapterRevision + 1 }
    isolatedRollout(t, old)
    const paths = pathsFor(primary), receipt = join('ledger/rollout', primary.id + '.json')
    writeFileSync(paths, JSON.stringify({ revision: corridorRevision(old), path2: 'stale' }))
    for (const id of ['first', 'another']) {
        await trade(primary, 1, id)
        assert.equal(recordCanarySettlement(primary, 1, id, owner), false)
    }
    assert.deepEqual(read(paths), { revision: corridorRevision(primary), path1: 'first' })
    assert.equal(rolloutMode(primary, owner), 'canary')
    await trade(primary, 2, 'second')
    assert.equal(recordCanarySettlement(primary, 2, 'second', owner), true)
    assert.equal(existsSync(paths), false)
    assertStage(primary, 'loop', owner)
    assert.deepEqual(read(receipt).evidence, { ids: ['first', 'second'], canary: true })
    const policy = { enabled: true, owner, reserve: 500000000n }
    assert.equal(liveLimits(primary, policy, 10).limit, 1000)
    await trade(newer, 2, 'same')
    for (const path of [2, 1] as const) assert.equal(recordCanarySettlement(newer, path, 'same', owner), false)
    assert.deepEqual(read(paths), { revision: corridorRevision(newer), path2: 'same' })
    assert.equal(rolloutMode(newer, owner), 'canary')
})

test('Gate reload rejects a resumed old trade and removes its saved path before promotion', async t => {
    inTempDir(t, 'upgrade-')
    const gate = corridorFor('gate'), old = previous(gate), file = 'watch.jsonl', paths = pathsFor(gate)
    isolatedRollout(t, old)
    const revision = corridorRevision(gate), id = '16267d5c'
    const record = (path: 1 | 2, id: string) => recordCanarySettlement(gate, path, id, owner, undefined, file)
    const start = await trade(old, 2, id, file, { settle: false })
    assert.equal(start.corridorRevision, corridorRevision(old))
    await trade(gate, 2, id, file, { retry: true })
    assert.deepEqual(loadRecords(file).map(r => [r.state, r.corridorRevision]), [
        ['planned', corridorRevision(old)], ['planned', undefined], ['settled', undefined]
    ])
    assert.equal(record(2, id), false)
    assert.equal(existsSync(paths), false)
    writeFileSync(paths, JSON.stringify({ revision, path2: id }))
    const fresh = await trade(gate, 1, 'fresh1', file)
    assert.equal(fresh.corridorRevision, revision)
    assert.equal(record(1, 'fresh1'), false)
    assert.deepEqual(read(paths), { revision, path1: 'fresh1' })
    assert.equal(rolloutMode(gate, owner), 'canary')
    await trade(gate, 2, 'fresh2', file)
    assert.equal(record(2, 'fresh2'), true)
    assertStage(gate, 'loop', owner)
    assert.deepEqual(lintLedger(readFileSync(file, 'utf8'), gate.id), [])
})

test('only the first live plan can qualify and an invalid saved path cannot displace a valid one', async t => {
    inTempDir(t, 'upgrade-')
    isolatedRollout(t, previous(primary))
    const revision = corridorRevision(primary), file = ledgerFor(primary), paths = pathsFor(primary)
    const dry = await trade(primary, 1, 'dry', file, { dryRun: true, settle: false })
    assert.equal(dry.corridorRevision, undefined)
    const plan = { ...dry, dryRun: false, corridorRevision: revision }
    for (const [tradeId, change] of Object.entries({
        legacy: { corridorRevision: undefined }, wrong: { corridorId: 'gate-sui' },
        terminal: { state: 'settled' as const }, other: { path: 2 as const }
    })) {
        appendTransition({ ...plan, tradeId, ...change }, file)
        appendTransition({ ...plan, tradeId }, file)
        assert.equal(recordCanarySettlement(primary, 1, tradeId, owner), false)
        assert.equal(existsSync(paths), false)
    }
    appendTransition({ ...plan, tradeId: 'good', path: 2 }, file)
    writeFileSync(paths, JSON.stringify({ revision, path1: 'legacy', path2: 'good' }))
    assert.equal(recordCanarySettlement(primary, 1, 'dry', owner), false)
    assert.deepEqual(read(paths), { revision, path2: 'good' })
    appendTransition({ ...plan, corridorId: undefined }, file)
    assert.ok(recordCanarySettlement(primary, 1, 'dry', owner))
})
