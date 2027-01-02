import test from 'node:test'
import assert from 'node:assert/strict'
import { BASELINE_LOOP_CORRIDORS, corridorRunState, corridorStages, evaluateStages, idleProblems,
    idleScope, receiptStage } from '../src/ops/deployStage.ts'

const tick = (corridor: string, extra: object = {}) => ({ event: 'watch_tick', corridor, ready: true, mode: 'live', scanned: 20, ...extra })
const three = (corridor: string, extra: object = {}) => [tick(corridor, extra), tick(corridor, extra), tick(corridor, extra)]
const receipt = (stage: string) => JSON.stringify({ stage, revision: 'r', at: 1, evidence: {} })
const ids = ['kucoin-sui', 'gate-sui', 'bybit-sui', 'bitget-sui']
const scanned = { 'kucoin-sui': 14, 'gate-sui': 16, 'bybit-sui': 3, 'bitget-sui': 6 }
const want = { corridors: ids, rounds: 3, mode: 'live', scanned }
const live = [...three('kucoin-sui'), ...three('gate-sui'), ...three('bybit-sui', { scanned: 5 })]
const looped = { 'kucoin-sui': receipt('loop'), 'gate-sui': receipt('loop'), 'bybit-sui': receipt('loop') }
const skip = { event: 'corridor_skipped', corridor: 'bitget-sui', reason: 'bitget_credentials_missing' }
const deferred = (corridor: string) => ({ event: 'scan_deferred_active_trade', corridor, activeSlots: 0 })

test('busy Gate counts a deferred scan and its tick once, even with no local active slots', () => {
    const stages = corridorStages(ids, looped), gate = 'gate-sui'
    const busy = [deferred(gate), tick('kucoin-sui'), tick(gate, { scanned: 0, activeSlots: 0 })]
    const two = [...three('bybit-sui'), tick('kucoin-sui'), ...busy, ...busy]
    assert.deepEqual(evaluateStages(two, want, stages).pending, ['ticks:gate-sui:2'])
    assert.ok(evaluateStages([...two, ...busy], want, stages).ok)
    const third = [...two, deferred(gate)]
    assert.ok(evaluateStages(third, want, stages).ok)
    assert.deepEqual(evaluateStages([...third, tick(gate, { ready: false })], want, stages).pending, ['ticks:gate-sui:0'])
    assert.deepEqual(evaluateStages([...third, tick(gate, { mode: 'dry-run' })], want, stages).fatal, ['mode:gate-sui:dry-run'])
    assert.ok(evaluateStages([...two, tick(gate, { scanned: 0, activeSlots: 1 })], want, stages).ok)
    assert.deepEqual(evaluateStages([...two, tick(gate, { scanned: 0 })], want, stages).pending, ['ticks:gate-sui:0'])
})

test('another corridor’s deferred scans cannot satisfy a silent Gate', () => {
    const events = [...three('bybit-sui'), ...Array.from({ length: 3 }, () => deferred('kucoin-sui'))]
    const result = evaluateStages(events, want, corridorStages(ids, looped))
    assert.equal(result.ok, false)
    assert.deepEqual(result.pending, ['ticks:gate-sui:0'])
})

test('rollout receipt stage is read from the stage field and anything unreadable is none', () => {
    assert.deepEqual(receiptStage(receipt('loop')), { stage: 'loop', readable: true })
    assert.deepEqual(receiptStage(receipt('contract')), { stage: 'contract', readable: true })
    assert.deepEqual(receiptStage(undefined), { stage: 'none', readable: false })
    assert.deepEqual(receiptStage('{bad'), { stage: 'none', readable: false })
    assert.deepEqual(receiptStage('{"stage":"done"}'), { stage: 'none', readable: false })
    assert.deepEqual([...BASELINE_LOOP_CORRIDORS].sort(), ['bybit-sui', 'gate-sui', 'kucoin-sui'])
})

test('a corridor at loop that is skipped fails verification', () => {
    const stages = corridorStages(ids, { ...looped, 'bitget-sui': receipt('loop') })
    assert.equal(stages.find(s => s.id === 'bitget-sui')!.required, true)
    const r = evaluateStages([...live, skip], want, stages)
    assert.equal(r.ok, false)
    assert.deepEqual(r.fatal, ['corridor_skipped:bitget-sui:bitget_credentials_missing'])
})

test('a corridor below loop that is skipped or paused passes and is listed', () => {
    for (const stage of ['checks', 'contract']) {
        const stages = corridorStages(ids, { ...looped, 'bitget-sui': receipt(stage) })
        const skipped = evaluateStages([...live, skip], want, stages)
        assert.equal(skipped.ok, true)
        const prefix = 'bitget-sui: optional (stage=' + stage + ') status='
        assert.deepEqual(skipped.optional, [prefix + 'corridor_skipped:bitget_credentials_missing'])
        const pause = { event: 'corridor_paused', corridor: 'bitget-sui', reason: 'rollout_required_loop' }
        const paused = evaluateStages([...live, pause], want, stages)
        assert.equal(paused.ok, true)
        assert.deepEqual(paused.optional, [prefix + 'corridor_paused:rollout_required_loop'])
    }
})

test('a corridor without a receipt is optional, and baseline corridors stay required even when unreadable', () => {
    const stages = corridorStages(ids, { 'kucoin-sui': receipt('loop'), 'gate-sui': '{bad' })
    assert.deepEqual(stages.map(s => [s.id, s.stage, s.required]), [
        ['kucoin-sui', 'loop', true], ['gate-sui', 'none', true], ['bybit-sui', 'none', true], ['bitget-sui', 'none', false],
    ])
    const r = evaluateStages([...live, skip], want, stages)
    assert.equal(r.ok, true)
    assert.deepEqual(r.optional, ['bitget-sui: optional (stage=none) status=corridor_skipped:bitget_credentials_missing'])
    const baseSkipped = evaluateStages([...three('kucoin-sui'), ...three('gate-sui'),
        { event: 'corridor_skipped', corridor: 'bybit-sui', reason: 'bybit_credentials_missing' }], want, stages)
    assert.deepEqual(baseSkipped.fatal, ['corridor_skipped:bybit-sui:bybit_credentials_missing'])
    const basePaused = evaluateStages([...live, { event: 'corridor_paused', corridor: 'gate-sui', reason: 'breaker' }], want, stages)
    assert.equal(basePaused.ok, false)
})

test('a corridor at loop whose scanned count is below its floor fails', () => {
    const stages = corridorStages(ids, { ...looped, 'bitget-sui': receipt('loop') })
    const r = evaluateStages([...live, ...three('bitget-sui', { scanned: 5 })], want, stages)
    assert.equal(r.ok, false)
    assert.deepEqual(r.pending, ['ticks:bitget-sui:0'])
    assert.equal(evaluateStages([...live, ...three('bitget-sui', { scanned: 6 })], want, stages).ok, true)
    const low = corridorStages(ids, looped)
    const optionalLow = evaluateStages([...live, ...three('bitget-sui', { scanned: 1 })], want, low)
    assert.equal(optionalLow.ok, true)
    assert.deepEqual(optionalLow.optional, ['bitget-sui: optional (stage=none) status=ready scanned=1'])
})

test('a corridor missing from the checked release is optional even when expected-scanned lists it', () => {
    const old = ['kucoin-sui', 'gate-sui', 'bybit-sui']
    const stages = corridorStages(old, looped)
    const r = evaluateStages(live, { corridors: old, rounds: 3, mode: 'live', scanned }, stages)
    assert.equal(r.ok, true)
    assert.deepEqual(r.pending, [])
    assert.deepEqual(r.required, old)
    assert.deepEqual(r.optional, ['bitget-sui: optional (stage=none) status=absent'])
})

test('idle checks only required corridors and still lists optional ones', () => {
    const stages = corridorStages(ids, looped)
    const scope = idleScope(stages, [{ event: 'corridor_skipped', corridor: 'bitget-sui', reason: 'bitget_credentials_missing' }])
    assert.deepEqual(scope.checked, ['kucoin-sui', 'gate-sui', 'bybit-sui'])
    assert.deepEqual(scope.optional, ['bitget-sui: optional (stage=none) status=held'])
    const blockers = ['no_recent_tick:bitget-sui', 'no_recent_tick:kucoin-sui', 'deferred_scan:bitget-sui']
    assert.deepEqual(idleProblems(blockers, scope, stages), ['no_recent_tick:kucoin-sui'])
    const paused = idleScope(corridorStages(ids, { ...looped, 'bitget-sui': receipt('loop') }),
        [{ event: 'corridor_paused', corridor: 'bitget-sui', reason: 'breaker' }])
    assert.ok(!paused.checked.includes('bitget-sui'))
    const allOptional = idleScope(corridorStages(['bitget-sui'], {}), [])
    assert.deepEqual(idleProblems(['no_corridors'], allOptional, corridorStages(['bitget-sui'], {})), [])
})

test('dashboard run state uses fixed codes and never credential values', () => {
    assert.deepEqual(corridorRunState('bitget', false, true), { state: 'skipped', reason: 'bitget_credentials_missing' })
    assert.deepEqual(corridorRunState('bitget', false, false), { state: 'paused', reason: 'rollout_required_loop' })
    assert.deepEqual(corridorRunState('kucoin', true, false), { state: 'active', reason: null })
})
