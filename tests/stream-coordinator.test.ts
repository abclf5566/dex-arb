import { gate } from './asyncGate.ts'
import assert from 'node:assert/strict'
import test, { type TestContext } from 'node:test'
import { setImmediate as nextTurn } from 'node:timers/promises'
import { acquireResource, reserve, reserved } from '../src/core/concurrency.ts'
import { latencyTick } from '../src/core/latencyLog.ts'
import type { Choice } from '../src/core/routing.ts'
import { streamCoordinator, type StreamAssetSubmission } from '../src/execution/corridor/streamCoordinator.ts'

function trial(venue: string, asset: string, path: 1 | 2, edge = 200): Choice {
    const usd = 25, profit = usd * edge / 10000
    return { asset, path, usd, edge, profit, legs: [{ venue, usd, edge, profit, input: 100n, output: 102n }] }
}

function fixture(t: TestContext) {
    t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 10000 })
    const executed: Choice[] = [], errors: object[] = [], blocked: object[] = []
    function item(venue: string, asset: string, path: 1 | 2 = 1, edge = 200): StreamAssetSubmission {
        const latency = latencyTick('test', venue, 1, (event, data) => {
            if (event === 'latency_selected_blocked') blocked.push(data)
        })
        return {
            venue, asset, tickId: 'test:1', symbol: asset, quotedAt: Date.now(),
            routes: [], trials: [trial(venue, asset, path, edge)], usd: 50, remaining: 50, threshold: 100,
            latency, signal: new AbortController().signal, eligible: () => true,
            log(event, data) { if (event === 'route_aborted') errors.push(data) },
            tryReserve: () => ({ ok: true, tradeId: venue + asset, release() {} }),
            execute: async choice => { executed.push(choice); return true }
        }
    }
    t.after(() => assert.deepEqual(errors, []))
    return { item, executed, blocked }
}

function block(venue: string, asset: string, reason: string, path = 1) {
    return { tickId: 'test:1', corridor: 'test', venue, asset, path, reason }
}

test('a bucket without a passing trial resolves immediately and a later candidate gets its own wait', async t => {
    const { item, executed } = fixture(t)
    const router = streamCoordinator(3)
    for (const venue of ['A', 'B', 'C']) router.registerTick(venue, venue, ['X'])
    const miss = item('A', 'X', 1, 99)
    miss.trials.push({ ...trial('A', 'X', 2), profit: 0 }, { ...trial('A', 'X', 1), usd: 51 })
    let resolved = false
    void router.submitAsset(miss).then(() => { resolved = true })
    await nextTurn()
    assert.equal(resolved, true)
    assert.deepEqual(executed, [])

    t.mock.timers.tick(100)
    const pass = { ...item('B', 'X', 1, 100), usd: 25 }
    const pending = router.submitAsset(pass)
    t.mock.timers.tick(399)
    await nextTurn()
    assert.deepEqual(executed, [])
    t.mock.timers.tick(1)
    await pending
    await router.drain()
    assert.deepEqual(executed, pass.trials)
})

test('a passing trial keeps the bucket waiting through a missed quote until the final peer reports', async t => {
    const { item, executed } = fixture(t)
    const router = streamCoordinator(3)
    for (const venue of ['A', 'B', 'C']) router.registerTick(venue, venue, ['X'])
    const first = router.submitAsset(item('A', 'X'))
    const second = router.submitAsset(item('B', 'X', 1, 99))
    await nextTurn()
    assert.deepEqual(executed, [])
    const best = item('C', 'X', 1, 300)
    await Promise.all([first, second, router.submitAsset(best)])
    await router.drain()
    assert.deepEqual(executed, best.trials)
})

test('a sole possible reporter flushes at 0 ms even when the peer finishes a pending bucket', async t => {
    const { item, executed } = fixture(t)
    for (const mode of ['single', 'finished', 'excluded', 'finishing']) {
        const router = streamCoordinator(mode === 'single' ? 1 : 2, { waitMs: 400 })
        router.registerTick('A', 'a', [mode])
        if (mode !== 'single') router.registerTick('B', 'b', mode === 'excluded' ? ['other'] : [mode])
        if (mode === 'finished') router.finishTick('B', 'b')
        const start = Date.now()
        const selection = router.submitAsset(item('A', mode))
        if (mode === 'finishing') {
            router.finishTick('B', 'previous')
            await nextTurn()
            assert.ok(!executed.some(x => x.asset === mode))
            router.finishTick('B', 'b')
        }
        await nextTurn()
        assert.equal(executed.at(-1)?.asset, mode)
        assert.equal(Date.now() - start, 0)
        await selection
        await router.drain()
    }
    assert.equal(executed.length, 4)
})

test('a busy venue loses its waiting quote and stop releases waiting and comparing buckets', async t => {
    const { item, blocked, executed } = fixture(t)
    const trading = gate(), pricing = gate()
    const router = streamCoordinator(3, { waitMs: 400, splitTrialsFn: async () => { await pricing.pending; return [] } })
    router.registerTick('A', 'a', ['slow', 'fast'])
    for (const peer of ['B', 'C']) router.registerTick(peer, peer, ['slow', 'one', 'two', 'split'])
    const waiting = router.submitAsset(item('A', 'slow'))
    const fast = item('A', 'fast')
    fast.execute = async choice => {
        executed.push(choice)
        await trading.pending
        return true
    }
    await router.submitAsset(fast)
    for (const [case0, case1] of [[1, true], [2, false]] as const) assert.equal(router.busy('A', case0), case1, 'case: ' + [case0, case1].map(String).join(', '))
    assert.equal(router.busy('A'), false)
    t.mock.timers.tick(399)
    assert.deepEqual(blocked, [])
    t.mock.timers.tick(1)
    await waiting
    assert.deepEqual(blocked, [block('A', 'slow', 'venue_busy')])

    const pending = [item('B', 'one'), item('C', 'two'), item('B', 'split', 2), item('C', 'split', 2)]
    let released = 0
    const tasks = pending.map(entry => router.submitAsset(entry).then(() => released++))
    await nextTurn()
    assert.equal(released, 0)
    router.stop()
    await nextTurn()
    assert.equal(released, tasks.length)
    assert.equal(Date.now(), 10400)
    pricing.open()
    trading.open()
    await Promise.all(tasks)
    await router.drain()
    t.mock.timers.tick(400)
    assert.deepEqual(executed.map(x => x.asset), ['fast'])
    assert.equal(router.busy('A'), false)
})

test('late, out-of-order and duplicate quotes cannot displace the newest trial or double dispatch', async t => {
    const { item, executed, blocked } = fixture(t)
    const router = streamCoordinator(2)
    for (const venue of ['A', 'B']) router.registerTick(venue, venue, ['X'])
    await router.submitAsset({ ...item('A', 'X', 1, 900), quotedAt: Date.now() - 1501 })
    const latest = item('A', 'X', 1, 300)
    const older = { ...item('A', 'X', 1, 800), quotedAt: Date.now() - 1 }
    const trade = gate()
    latest.execute = async choice => {
        executed.push(choice)
        await trade.pending
        return true
    }
    const pending = [older, latest, latest, older, item('B', 'X')].map(entry => router.submitAsset(entry))
    await Promise.all(pending)
    await router.submitAsset(item('B', 'X', 1, 600))
    trade.open()
    await router.drain()
    assert.deepEqual(executed, latest.trials)
    assert.deepEqual(blocked, [block('A', 'X', 'stale_quote'), block('B', 'X', 'asset_inflight')])
})

test('quotes expiring during split comparison are checked again before reservation', async t => {
    const { item, executed, blocked } = fixture(t)
    const pricing = gate()
    const router = streamCoordinator(2, { splitTrialsFn: async () => { await pricing.pending; return [] } })
    for (const venue of ['A', 'B']) router.registerTick(venue, venue, ['X'])
    const tasks = ['A', 'B'].map(venue => router.submitAsset(item(venue, 'X', 2)))
    t.mock.timers.tick(1501)
    pricing.open()
    await Promise.all(tasks)
    await router.drain()
    assert.deepEqual(executed, [])
    assert.deepEqual(blocked, ['A', 'B'].map(v => block(v, 'X', 'stale_quote', 2)))
})

test('splitTrials requires qualifying Path 2 trials from two distinct venues', async t => {
    const { item } = fixture(t)
    const a = item('A', 'X', 2)
    a.trials.push(trial('A', 'X', 2, 250))
    const b = item('B', 'X', 2)
    const cases: [StreamAssetSubmission, StreamAssetSubmission, number][] = [
        [item('A', 'X'), item('B', 'X'), 0],
        [a, item('B', 'X'), 0],
        [a, item('B', 'X', 2, 99), 0],
        [a, { ...b, remaining: 24 }, 0],
        [a, { ...b, eligible: () => false }, 0],
        [a, b, 1]
    ]
    for (const [left, right, expected] of cases) {
        const splitTrialsFn = t.mock.fn(async () => [])
        const router = streamCoordinator(2, { splitTrialsFn })
        for (const venue of ['A', 'B']) router.registerTick(venue, venue, ['X'])
        await Promise.all([router.submitAsset(left), router.submitAsset(right)])
        await router.drain()
        assert.equal(splitTrialsFn.mock.callCount(), expected)
    }
})

test('48 submissions contend for shared asset locks and $50 without double spending or leaking reservations', async t => {
    const { item, blocked } = fixture(t)
    const venues = ['A', 'B', 'C', 'D'], assets = ['X', 'Y', 'Z', 'U', 'V', 'W']
    const pricing = gate(), trading = gate()
    const pool = 'stream-test', budget = 50n
    const running = new Set<string>(), conflicts: string[] = []
    let peak = 0n, starts = 0, releases = 0, denied = 0, comparisons = 0
    const router = streamCoordinator(venues.length, { splitTrialsFn: async () => {
        comparisons++
        await pricing.pending
        return []
    } })
    const submissions: Promise<void>[] = []
    for (const tickId of ['first', 'second']) {
        for (const venue of venues) router.registerTick(venue, tickId, assets)
        for (const asset of assets) for (const venue of venues) {
            const entry = item(venue, asset, 2)
            entry.tickId = tickId
            entry.tryReserve = (_, leg) => {
                let unlock: () => void
                try { unlock = acquireResource(pool + asset) }
                catch {
                    conflicts.push(asset)
                    return { ok: false, reason: 'asset_inflight' }
                }
                let refund: () => void
                try { refund = reserve(pool, BigInt(leg.usd), budget, 0n) }
                catch {
                    denied++
                    unlock()
                    return { ok: false, reason: 'insufficient_budget' }
                }
                if (reserved(pool) > peak) peak = reserved(pool)
                return { ok: true, tradeId: tickId + venue + asset, release() {
                    releases++
                    refund()
                    unlock()
                } }
            }
            entry.execute = async () => {
                starts++
                if (running.has(asset)) conflicts.push(asset)
                running.add(asset)
                await trading.pending
                running.delete(asset)
                return true
            }
            submissions.push(router.submitAsset(entry))
        }
    }
    // Both ticks saw the same unspent balance. Resume every comparison together.
    assert.equal(comparisons, 12)
    pricing.open()
    await Promise.all(submissions)
    assert.equal(starts, 2)
    assert.equal(running.size, 2)
    assert.deepEqual(conflicts, [])
    assert.ok(denied > 0)
    assert.ok(blocked.some(row => 'reason' in row && row.reason === 'asset_inflight'))
    assert.equal(peak, budget)
    assert.equal(reserved(pool), budget)
    trading.open()
    await router.drain()
    assert.equal(reserved(pool), 0n)
    assert.equal(releases, starts)
    assert.equal(running.size, 0)
    for (const venue of venues) assert.equal(router.busy(venue), false)
    for (const asset of assets) acquireResource(pool + asset)()
})

test('same venue executes Path 1 and Path 2 concurrently on distinct assets while serializing same path', async t => {
    const { item, executed, blocked } = fixture(t)
    const router = streamCoordinator(1)
    const g1 = gate(), g2 = gate()
    let activeCount = 0, maxActive = 0
    const make = (asset: string, path: 1 | 2, g: ReturnType<typeof gate>) => ({
        ...item('A', asset, path),
        async execute(choice: { asset: string; path: 1 | 2; usd: number; legs: { venue: string; usd: number }[] }) {
            activeCount++; maxActive = Math.max(maxActive, activeCount)
            executed.push(choice as never)
            await g.pending
            activeCount--
            return true
        }
    })
    router.registerTick('A', 't1', ['X', 'Y', 'Z'])
    await router.submitAsset(make('X', 1, g1))
    await router.submitAsset(make('Y', 2, g2))
    for (const caseValue of [1, 2] as const) assert.equal(router.busy('A', caseValue), true, 'case: ' + String(caseValue))
    assert.equal(router.busy('A'), true)
    assert.equal(maxActive, 2)
    await router.submitAsset(item('A', 'Z', 1))
    assert.deepEqual(blocked, [block('A', 'Z', 'venue_busy', 1)])
    g1.open(); g2.open()
    await router.drain('A')
    assert.equal(router.busy('A'), false)
})

test('a failed execution logs the trade, venue, asset, path and redacted error', async t => {
    const { item } = fixture(t)
    const router = streamCoordinator(1), logged: object[] = []
    const failing = { ...item('A', 'X', 2), log(event: string, data: object) { if (event === 'route_aborted') logged.push(data) },
        execute: async () => { throw Error('cex_order_rejected') } }
    await router.submitAsset(failing)
    await router.drain('A')
    assert.deepEqual(logged, [{ asset: 'X', path: 2, reason: 'execution_failed',
        legs: [{ venue: 'A', tradeId: 'AX' }], error: 'cex_order_rejected' }])
})
