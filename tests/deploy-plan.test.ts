import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { checkRelease, dashboardProblem, evaluateService, evaluateTicks, idleBlockers, parseEvents,
    parseScanned, reuseNodeModules, rollbackGate } from '../src/ops/deployPlan.ts'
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

test('idle needs closed trades, no recent deferral and a fresh zero-slot tick per corridor', () => {
    const closed = [row('a', 'planned'), row('a', 'settled'), row('b', 'aborted'), row('c', 'failed', { realizedUsd: -1 }),
        row('d', 'planned', { dryRun: true })]
    const rule = { corridors: ['x'], now: 200_000, quietMs: 120_000, tickMaxAgeMs: 120_000 }
    const tick = { event: 'watch_tick', corridor: 'x', activeSlots: 0, timestamp: 195_000 }
    assert.deepEqual(idleBlockers([closed], [tick], rule), [])
    assert.deepEqual(idleBlockers([closed, [row('e', 'withdrawal_submitted')]], [tick], rule), ['open_trade:e:withdrawal_submitted'])
    const parked = [[row('f', 'manual_reconcile_required'), row('g', 'failed')]]
    assert.equal(idleBlockers(parked, [tick], rule).length, 2)
    assert.deepEqual(idleBlockers(parked, [tick], { ...rule, allowParked: true }), [])
    const deferred = { event: 'scan_deferred_active_trade', corridor: 'x', timestamp: 90_000 }
    assert.deepEqual(idleBlockers([], [deferred, tick], rule), ['deferred_scan:x'])
    assert.deepEqual(idleBlockers([], [{ ...deferred, timestamp: 70_000 }, tick], rule), [])
    assert.deepEqual(idleBlockers([], [{ ...tick, activeSlots: 1 }], rule), ['active_slots:x'])
    assert.deepEqual(idleBlockers([], [{ ...tick, activeSlots: 1 }, tick], rule), [])
    assert.deepEqual(idleBlockers([], [], rule), ['no_recent_tick:x'])
    assert.deepEqual(idleBlockers([], [tick], { ...rule, corridors: ['x', 'y'] }), ['no_recent_tick:y'])
    assert.deepEqual(idleBlockers([], [{ ...tick, timestamp: 1 }], rule), ['no_recent_tick:x'])
    assert.deepEqual(idleBlockers([], [{ ...tick, activeSlots: undefined }], rule), ['no_active_slots:x'])
})

test('verification needs three consecutive healthy ticks per corridor', () => {
    const tick = (corridor: string, extra: object = {}) => ({ event: 'watch_tick', corridor, mode: 'live', ready: true, scanned: 18, ...extra })
    const three = (c: string, extra?: object) => [tick(c, extra), tick(c, extra), tick(c, extra)]
    const want = { corridors: ['x', 'y'], rounds: 3, mode: 'live', scanned: parseScanned('x=10', {}) }
    assert.equal(evaluateTicks([...three('x'), ...three('y')], want).ok, true)
    assert.deepEqual(evaluateTicks([...three('x'), tick('y')], want).pending, ['ticks:y:1'])
    assert.equal(evaluateTicks([...three('x'), ...three('y'), tick('y', { ready: false })], want).ok, false)
    assert.equal(evaluateTicks([...three('x'), ...three('y', { scanned: 0 })], want).ok, false)
    assert.equal(evaluateTicks([...three('x', { scanned: 9 }), ...three('y')], want).ok, false)
    assert.equal(evaluateTicks(three('x', { mode: 'dry-run' }), want).fatal.length, 3)
    assert.deepEqual(evaluateTicks([{ event: 'corridor_skipped', corridor: 'y', reason: 'r' }, ...three('x')], want).fatal, ['corridor_skipped:y:r'])
    assert.equal(evaluateTicks([...three('x'), ...three('y'), { event: 'corridor_paused', corridor: 'y', reason: 'r' }], want).ok, false)
    assert.throws(() => parseScanned('x=0', {}))
    assert.deepEqual(parseEvents('Started\n{"a":1}\n{"event":"e"}'), [{ event: 'e' }])
})

test('service checks cover target, pid, state, restarts and cwd', () => {
    const good = { current: '/r/b', pid: 2, active: 'active', restarts: 0, cwd: '/r/b' }
    assert.deepEqual(evaluateService(good, '/r/b', 1), [])
    assert.equal(evaluateService({ current: '/r/a', pid: 1, active: 'failed', restarts: 1, cwd: '/r/a' }, '/r/b', 1).length, 5)
})

test('shipped scanned minimums apply unless overridden', () => {
    const defaults = JSON.parse(readFileSync('deploy/expected-scanned.json', 'utf8'))
    assert.deepEqual(parseScanned(undefined, defaults), { 'kucoin-sui': 14, 'gate-sui': 16, 'bybit-sui': 3, 'bitget-sui': 6, 'mexc-sui': 8 })
    assert.deepEqual(parseScanned('kucoin-sui=10,gate-sui:12', defaults), { 'kucoin-sui': 10, 'gate-sui': 12 })
    assert.ok(evaluateTicks([], { corridors: [], rounds: 3, mode: 'live', scanned: defaults }).pending.includes('ticks:bybit-sui:0'))
})

test('dashboard commit and check proof must match the release', () => {
    assert.equal(dashboardProblem('{"commit":"abcdef1"}', 'abcdef1'), '')
    assert.equal(dashboardProblem('{"commit":"1234567"}', 'abcdef1'), 'dashboard_commit:1234567')
    assert.equal(dashboardProblem('<html>', 'abcdef1'), 'dashboard_status_unreadable')
    const sha = 'abcdef1' + '0'.repeat(33)
    checkRelease(sha, JSON.stringify({ sha, passed: true }), 'abcdef1')
    assert.throws(() => checkRelease(sha, JSON.stringify({ sha, passed: true }), '1234567'), /invalid_release_sha/)
    assert.throws(() => checkRelease(sha, JSON.stringify({ sha, passed: false }), 'abcdef1'), /invalid_check_proof/)
})

test('rollback gate ignores outages and holds only for live activity', () => {
    const ids = ['x', 'y'], trade = 'open_trade:t:planned'
    assert.deepEqual(rollbackGate('failed', ids, [trade], false), { wait: [], skipped: 'service_failed: ' + trade })
    assert.deepEqual(rollbackGate('active', ids, [trade, 'no_recent_tick:x', 'no_recent_tick:y'], false).wait, [])
    assert.deepEqual(rollbackGate('active', ids, ['no_recent_tick:y', 'no_active_slots:x'], false), { wait: [], skipped: '' })
    assert.deepEqual(rollbackGate('active', ids, [trade, 'no_recent_tick:y'], false).wait, [trade])
    assert.deepEqual(rollbackGate('active', ids, [trade], true), { wait: [], skipped: 'forced: ' + trade })
})
