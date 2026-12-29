import test from 'node:test'
import assert from 'node:assert/strict'
import { evaluateService, evaluateTicks, idleBlockers, parseEvents, parseScanned, reuseNodeModules } from '../src/ops/deployPlan.ts'
import type { LedgerRecord } from '../src/core/ledger.ts'

const row = (tradeId: string, state: string, extra: object = {}) => ({ tradeId, state, dryRun: false, ...extra }) as unknown as LedgerRecord

test('node_modules reuse ignores description and scripts but not dependencies or the lockfile', () => {
    const live = { pkg: { description: 'a', scripts: { x: '1' }, dependencies: { a: '1', b: '2' }, devDependencies: { t: '1' } }, lock: 'L' }
    const edit = (pkg: object, lock = 'L') => reuseNodeModules(live, { pkg: { ...live.pkg, ...pkg }, lock })
    assert.equal(edit({ description: 'b', scripts: {} }), true)
    assert.equal(edit({ dependencies: { b: '2', a: '1' } }), true)
    assert.equal(edit({ dependencies: { a: '2', b: '2' } }), false)
    assert.equal(edit({ devDependencies: { t: '2' } }), false)
    assert.equal(edit({}, 'M'), false)
    assert.equal(reuseNodeModules(undefined, live), false)
})

test('idle needs closed trades, no recent deferral and zero slots', () => {
    const closed = [row('a', 'planned'), row('a', 'settled'), row('b', 'aborted'), row('c', 'failed', { realizedUsd: -1 }),
        row('d', 'planned', { dryRun: true })]
    const tick = { event: 'watch_tick', corridor: 'x', activeSlots: 0 }
    assert.deepEqual(idleBlockers([closed], [tick], 100_000, 30_000), [])
    assert.deepEqual(idleBlockers([closed, [row('e', 'withdrawal_submitted')]], [tick], 0, 1), ['open_trade:e:withdrawal_submitted'])
    const parked = [[row('f', 'manual_reconcile_required'), row('g', 'failed')]]
    assert.equal(idleBlockers(parked, [], 0, 1).length, 2)
    assert.deepEqual(idleBlockers(parked, [], 0, 1, true), [])
    const deferred = { event: 'scan_deferred_active_trade', corridor: 'x', timestamp: 90_000 }
    assert.deepEqual(idleBlockers([], [deferred], 100_000, 30_000), ['deferred_scan:x'])
    assert.deepEqual(idleBlockers([], [deferred], 200_000, 30_000), [])
    assert.deepEqual(idleBlockers([], [{ ...tick, activeSlots: 1 }], 0, 1), ['active_slots:x'])
    assert.deepEqual(idleBlockers([], [{ ...tick, activeSlots: 1 }, tick], 0, 1), [])
})

test('verification needs three consecutive healthy ticks per corridor', () => {
    const tick = (corridor: string, extra: object = {}) => ({ event: 'watch_tick', corridor, mode: 'live', ready: true, scanned: 18, ...extra })
    const three = (c: string, extra?: object) => [tick(c, extra), tick(c, extra), tick(c, extra)]
    const want = { corridors: ['x', 'y'], rounds: 3, mode: 'live', scanned: parseScanned('x:10') }
    assert.equal(evaluateTicks([...three('x'), ...three('y')], want).ok, true)
    assert.deepEqual(evaluateTicks([...three('x'), tick('y')], want).pending, ['ticks:y:1'])
    assert.equal(evaluateTicks([...three('x'), ...three('y'), tick('y', { ready: false })], want).ok, false)
    assert.equal(evaluateTicks([...three('x'), ...three('y', { scanned: 0 })], want).ok, false)
    assert.equal(evaluateTicks([...three('x', { scanned: 9 }), ...three('y')], want).ok, false)
    assert.equal(evaluateTicks(three('x', { mode: 'dry-run' }), want).fatal.length, 3)
    assert.equal(evaluateTicks([{ event: 'corridor_skipped', corridor: 'y' }, ...three('x')], want).ok, true)
    assert.equal(evaluateTicks([...three('x'), ...three('y'), { event: 'corridor_paused', corridor: 'y', reason: 'r' }], want).ok, false)
    assert.throws(() => parseScanned('x:0'))
    assert.deepEqual(parseEvents('Started\n{"a":1}\n{"event":"e"}'), [{ event: 'e' }])
})

test('service checks cover target, pid, state, restarts and cwd', () => {
    const good = { current: '/r/b', pid: 2, active: 'active', restarts: 0, cwd: '/r/b' }
    assert.deepEqual(evaluateService(good, '/r/b', 1), [])
    assert.equal(evaluateService({ current: '/r/a', pid: 1, active: 'failed', restarts: 1, cwd: '/r/a' }, '/r/b', 1).length, 5)
})
