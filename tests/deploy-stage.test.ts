import test from 'node:test'
import assert from 'node:assert/strict'
import { evaluateCorridors, idleProblems, idleScope } from '../src/ops/deployStage.ts'
import { corridorRunState } from '../src/dashboard/exportStatus.ts'

const tick = (corridor: string, extra: object = {}) => ({ event: 'watch_tick', corridor, ready: true, mode: 'live', scanned: 20, ...extra })
const three = (corridor: string, extra: object = {}) => [tick(corridor, extra), tick(corridor, extra), tick(corridor, extra)]
const ids = ['kucoin-sui', 'gate-sui', 'bybit-sui', 'bitget-sui']
const scanned = { 'kucoin-sui': 14, 'gate-sui': 16, 'bybit-sui': 3, 'bitget-sui': 6 }
const profiles = ids.map(id => ({ id, required: id !== 'bitget-sui' }))
const want = { corridors: profiles, rounds: 3, mode: 'live', scanned }
const live = [...three('kucoin-sui'), ...three('gate-sui'), ...three('bybit-sui', { scanned: 5 })]
const skip = { event: 'corridor_skipped', corridor: 'bitget-sui', reason: 'bitget_credentials_missing' }
const deferred = (corridor: string) => ({ event: 'scan_deferred_active_trade', corridor, activeSlots: 0 })

test('busy Gate counts a deferred scan and its tick once, even with no local active slots', () => {
    const gate = 'gate-sui'
    const busy = [deferred(gate), tick('kucoin-sui'), tick(gate, { scanned: 0, activeSlots: 0 })]
    const two = [...three('bybit-sui'), tick('kucoin-sui'), ...busy, ...busy]
    assert.deepEqual(evaluateCorridors(two, want).pending, ['ticks:gate-sui:2'])
    assert.ok(evaluateCorridors([...two, ...busy], want).ok)
    const third = [...two, deferred(gate)]
    assert.ok(evaluateCorridors(third, want).ok)
    assert.deepEqual(evaluateCorridors([...third, tick(gate, { ready: false })], want).pending, ['ticks:gate-sui:0'])
    assert.deepEqual(evaluateCorridors([...third, tick(gate, { mode: 'dry-run' })], want).fatal, ['mode:gate-sui:dry-run'])
    assert.ok(evaluateCorridors([...two, tick(gate, { scanned: 0, activeSlots: 1 })], want).ok)
    assert.deepEqual(evaluateCorridors([...two, tick(gate, { scanned: 0 })], want).pending, ['ticks:gate-sui:0'])
})

test('another corridor’s deferred scans cannot satisfy a silent Gate', () => {
    const events = [...three('bybit-sui'), ...Array.from({ length: 3 }, () => deferred('kucoin-sui'))]
    const result = evaluateCorridors(events, want)
    assert.equal(result.ok, false)
    assert.deepEqual(result.pending, ['ticks:gate-sui:0'])
})

test('every enabled corridor needs healthy ticks at or above its scan floor', () => {
    const all = { ...want, corridors: ids.map(id => ({ id, required: true })) }
    assert.deepEqual(evaluateCorridors([...live, skip], all).fatal, ['corridor_skipped:bitget-sui:bitget_credentials_missing'])
    assert.deepEqual(evaluateCorridors([...live, ...three('bitget-sui', { scanned: 5 })], all).pending, ['ticks:bitget-sui:0'])
    assert.ok(evaluateCorridors([...live, ...three('bitget-sui', { scanned: 6 })], all).ok)
    assert.ok(!evaluateCorridors([...live, { event: 'corridor_paused', corridor: 'gate-sui', reason: 'manual_reconcile_required' }], want).ok)
})

test('disabled corridors and corridors absent from an older release are optional', () => {
    const skipped = evaluateCorridors([...live, skip], want)
    assert.ok(skipped.ok)
    assert.deepEqual(skipped.optional, ['bitget-sui: optional status=corridor_skipped:bitget_credentials_missing'])
    const old = evaluateCorridors(live, { ...want, corridors: profiles.slice(0, 3) })
    assert.ok(old.ok)
    assert.deepEqual(old.optional, ['bitget-sui: optional status=absent'])
})

test('idle checks cover enabled corridors and preserve ledger blockers', () => {
    const scope = idleScope(profiles)
    assert.deepEqual(scope.checked, ids.slice(0, 3))
    assert.deepEqual(scope.optional, ['bitget-sui: optional'])
    const blockers = ['no_recent_tick:bitget-sui', 'no_recent_tick:kucoin-sui', 'deferred_scan:bitget-sui', 'open_trade:x']
    assert.deepEqual(idleProblems(blockers, scope), ['no_recent_tick:kucoin-sui', 'open_trade:x'])
    assert.deepEqual(idleProblems(['no_corridors'], idleScope(profiles.slice(3))), [])
})

test('dashboard reports credentials and enabled status without exposing credentials', () => {
    const venue = { exchange: 'bitget' }
    assert.deepEqual(corridorRunState(venue, true), { state: 'skipped', reason: 'bitget_credentials_missing' })
    assert.deepEqual(corridorRunState({ ...venue, enabled: false }, false), { state: 'skipped', reason: 'corridor_disabled' })
    assert.deepEqual(corridorRunState(venue, false), { state: 'active', reason: null })
})
