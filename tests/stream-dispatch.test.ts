import { gate } from './asyncGate.ts'
import { withTempDir } from './tempDir.ts'
import assert from 'node:assert/strict'
import { runLocal } from './runLocal.ts'
import test, { type TestContext } from 'node:test'
import { setImmediate as nextTurn } from 'node:timers/promises'
import { runCli } from '../scripts/exec-kucoin-sui.ts'
import { watchArgs } from '../scripts/watch.ts'
import { primary } from '../src/adapters/index.ts'
import { appendTransition, loadRecords } from '../src/core/ledger.ts'
import { createPriorityLimiter } from '../src/core/priorityLimiter.ts'
import { streamCoordinator } from '../src/execution/corridor/streamCoordinator.ts'
import { runWatchLoop, type WatchDeps, type WatchOptions } from '../src/execution/corridor/watch.ts'
import { tickReport } from '../src/execution/corridor/watchReport.ts'
import { reportStatus, scan, scanStream } from '../src/execution/corridor/watchScanner.ts'
import * as clients from '../src/strategies/kucoin-sui-arb/clients.ts'
import { KUCOIN_SUI_TARGETS, SUI_TOKEN } from '../src/strategies/kucoin-sui-arb/tokens.ts'

const targets = [KUCOIN_SUI_TARGETS[0], KUCOIN_SUI_TARGETS[3]]
const [first, second] = targets
type Row = { event: string } & Record<string, unknown>

function market(paused = new Set<string>()) {
    return {
        fetchKucoinCurrencySui: async (symbol: string) => ({
            chainId: 'sui', contractAddress: targets.find(t => t.symbol === symbol)!.coinType,
            isDepositEnabled: !paused.has(symbol), isWithdrawEnabled: true, withdrawalMinFee: '1', withdrawalMinSize: '2'
        }),
        fetchKucoinSymbol: async () => ({ enableTrading: true, feeCategory: 1, baseIncrement: '0.000001' }),
        fetchKucoinOrderbook: async () => ({ asks: [[1, 10000]], bids: [[1, 10000]] }),
        fetchKucoinMidPrice: async () => 1,
        fetchAftermathQuote: async (from, _to, amount) => ({
            protocols: ['Momentum'], coinOutRaw: amount * (from === first.coinType ? 120n : 130n) / 100n
        })
    } satisfies NonNullable<WatchDeps['publicClients']>
}

function fixture(t: TestContext) {
    const dir = withTempDir('r1-watch-', t)
    const options: WatchOptions = {
        ledgerPath: dir + '/rows', maxTicks: 1, paths: [1], usd: 50, minEdgeBps: 50, maxSlippageBps: 50,
        live: false, disableCircuitBreaker: false, streamDispatch: true, tickTimeoutMs: 100
    }
    const events: Row[] = [], trades: string[] = []
    const paused = new Set<string>()
    const api = market(paused)
    const deps: WatchDeps = {
        publicClients: api, discoverTargets: async () => targets, now: () => 10000,
        latency: (event, data) => events.push({ event, ...data }),
        log: line => events.push(JSON.parse(line)),
        executePath1: async ({ symbol, usd, tradeId }) => {
            trades.push(symbol)
            const record = { tradeId: tradeId!, path: 1, symbol, usd, at: Date.now(), dryRun: true, state: 'planned' } as const
            appendTransition(record, options.ledgerPath)
            return record
        }
    }
    return { options, deps, api, paused, events, trades }
}

function pendingScan(t: TestContext) {
    t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 10000 })
    const f = fixture(t)
    const quote = f.api.fetchAftermathQuote, hold = gate()
    const order: string[] = []
    f.api.fetchAftermathQuote = async (from, to, amount) => {
        if (from === second.coinType) {
            order.push('waiting')
            await hold.pending
            order.push('returned')
        }
        return quote(from, to, amount)
    }
    const execute = f.deps.executePath1!
    f.deps.executePath1 = (request, deps) => {
        order.push(request.symbol)
        return execute(request, deps)
    }
    return { ...f, hold, order }
}

test('the first asset starts Path 1 while the second Aftermath quote is pending', async t => {
    const { options, deps, order, hold, events } = pendingScan(t)
    const loop = runWatchLoop(options, deps)
    await nextTurn()
    const before = order.slice()
    const tickFinished = events.some(e => e.event === 'watch_tick')
    hold.open()
    const result = await loop
    assert.deepEqual(before, ['waiting', first.symbol])
    assert.equal(tickFinished, false)
    assert.ok(order.includes('returned'))
    assert.equal(result.trades, 1)
    assert.equal(events.find(e => e.event === 'latency_tick')?.timedOut, false)
})

test('a tick deadline interrupts the scan but an active trade can still requote and record planned', async t => {
    const { options, deps, hold, order, events } = pendingScan(t)
    const finish = gate(), execute = deps.executePath1!
    deps.executePath1 = async (request, context) => {
        order.push('started')
        await finish.pending
        await context!.publicClients!.fetchAftermathQuote!(first.coinType, SUI_TOKEN.coinType, 100n)
        return execute(request, context)
    }
    const loop = runWatchLoop(options, deps)
    await nextTurn()
    const before = order.slice()
    t.mock.timers.tick(100)
    await nextTurn()
    const deadline = events.find(e => e.event === 'latency_tick')
    const pending = loadRecords(options.ledgerPath)
    finish.open()
    hold.open()
    const result = await loop
    assert.deepEqual(before, ['waiting', 'started'])
    assert.equal(deadline?.timedOut, true)
    assert.deepEqual(pending, [])
    assert.equal(result.trades, 1)
    assert.ok(events.indexOf(deadline!) < events.findIndex(e => e.event === 'latency_exec_queue' && e.kind === 'requote_aftermath'))
    assert.equal(events.find(e => e.event === 'watch_trade')?.state, 'planned')
    assert.deepEqual(loadRecords(options.ledgerPath).map(r => [r.symbol, r.state]), [[first.symbol, 'planned']])
})

async function summary(t: TestContext, streamDispatch: boolean) {
    const { options, deps, events, api, paused } = fixture(t)
    options.streamDispatch = streamDispatch
    options.minEdgeBps = 5000
    paused.add(second.symbol)
    await runWatchLoop(options, deps)

    // The dry-run loop logs the tick but does not publish the snapshot's transfer blocks.
    const args = [targets, [1], 50, 5000, { ...clients, ...api }, new AbortController().signal, new Map(), 2] satisfies Parameters<typeof scan>
    async function collect() {
        if (!streamDispatch) return scan(...args)
        const stream = scanStream(...args, false, { limiter: createPriorityLimiter() })
        for (;;) {
            const next = await stream.next()
            if (next.done) return next.value
        }
    }
    const report = await collect()
    const status: object[] = []
    reportStatus(report, new Set([first.symbol]), (event, data) => status.push({ event, ...data }))
    const tick = tickReport({ mode: 'dry-run', ready: true, ticks: 1, now: () => 0, tickStart: 0, scanned: 2, report, slots: [] })
    const { suspended, reopened, transferBlocks } = report
    const logged = events.filter(e => e.event === 'watch_tick' || e.event.startsWith('transfer_'))
    return { logged, tick, status, suspended, reopened, transferBlocks }
}

test('streaming preserves legacy tick summaries, transfer blocks and status transitions', async t => {
    const legacy = await summary(t, false)
    assert.deepEqual(await summary(t, true), legacy)
    assert.equal(legacy.tick.bestSymbol, first.symbol)
    assert.deepEqual(legacy.logged.map(e => e.event), ['transfer_paused', 'watch_tick'])
    assert.deepEqual(legacy.suspended, [second.symbol])
    assert.deepEqual(legacy.reopened, [first.symbol])
    assert.deepEqual(legacy.transferBlocks, [second.symbol + ':deposit'])
    assert.deepEqual(legacy.status, [
        { event: 'transfer_paused', symbol: second.symbol }, { event: 'transfer_resumed', symbol: first.symbol }
    ])
})

test('a manual ledger entry arriving during scanning blocks the selected asset on reservation', async t => {
    const { options, deps, api, trades, events } = fixture(t)
    deps.discoverTargets = async () => [first]
    const quote = api.fetchAftermathQuote
    let posted = false
    api.fetchAftermathQuote = async (...args) => {
        if (!posted) {
            posted = true
            appendTransition({ tradeId: 'manual', corridorId: primary.id, assetId: first.coinType, symbol: first.symbol,
                dryRun: false, usd: 25, path: 1, at: Date.now(), state: 'manual_reconcile_required' }, options.ledgerPath)
        }
        return quote(...args)
    }
    const result = await runWatchLoop(options, deps)
    assert.equal(result.trades, 0)
    assert.deepEqual(trades, [])
    assert.ok(events.some(e => e.event === 'asset_paused' && e.assetId === first.coinType))
    assert.ok(events.some(e => e.event === 'latency_selected_blocked' && e.reason === 'asset_paused' &&
        e.asset === first.coinType && e.path === 1 && e.venue === primary.exchange && e.tickId === primary.id + ':1'))
})

test('omitted and false flags retain full-scan decisions and events without using R1 dependencies', async t => {
    t.mock.timers.enable({ apis: ['Date'], now: 10000 })
    const limiter = createPriorityLimiter(), streamRouter = streamCoordinator(1)
    const run = t.mock.method(limiter, 'run'), prepare = t.mock.method(limiter, 'beginExecution')
    const register = t.mock.method(streamRouter, 'registerTick'), submit = t.mock.method(streamRouter, 'submitAsset')
    async function legacy(inject: boolean, flag?: boolean) {
        const { options, deps, trades, events } = fixture(t)
        delete options.streamDispatch
        if (flag !== undefined) options.streamDispatch = flag
        if (inject) Object.assign(deps, { limiter, streamRouter })
        const result = await runWatchLoop(options, deps)
        return { trades, result, events }
    }
    const baseline = await legacy(false)
    assert.deepEqual(baseline.trades, [second.symbol])
    assert.deepEqual(baseline.events.filter(e => e.event.startsWith('latency_')).map(e => e.event),
        ['latency_quote', 'latency_quote', 'latency_tick'])
    assert.deepEqual(await legacy(true), baseline)
    assert.deepEqual(await legacy(true, false), baseline)
    for (const spy of [run, prepare, register, submit]) assert.equal(spy.mock.callCount(), 0)
})

test('both CLI parsers accept stream dispatch at 300–500 ms and reject waits outside the range', async t => {
    for (const wait of [299, 300, 400, 500, 501]) {
        const flags = ['--stream-dispatch', '--coordinator-wait-ms', String(wait)]
        const { options, deps, events } = fixture(t)
        const args = [...watchArgs(flags), '--dry-run', '--ledger', options.ledgerPath, '--usd', '50', '--paths', '1', '--max-ticks', '1']
        const valid = wait >= 300 && wait <= 500
        if (valid) {
            await runCli(args, deps)
            assert.ok(events.some(e => e.event === 'latency_dispatch' && e.asset === first.coinType))
        } else await assert.rejects(runCli(args, deps), /invalid_coordinator_wait/)

        // Exercise watch.ts main as well. Stop valid parses at interval validation, before any ledger or network access.
        const argv = ['scripts/watch.ts', ...flags, '--dry-run', '--usd', '50', '--interval-sec', '1']
        const { status, stderr } = runLocal(process.execPath, argv)
        assert.equal(status, valid ? 2 : 1, stderr)
        const row = JSON.parse(stderr.split('\n').find(line => line.startsWith('{'))!)
        assert.equal(row.event, valid ? 'corridor_paused' : 'watch_rejected')
        assert.equal(row.reason, valid ? 'invalid_interval' : 'invalid_coordinator_wait')
    }
})

test('watch keeps every aggregate and samples ordinary quotes once per ten ticks', async t => {
    t.mock.timers.enable({ apis: ['Date'], now: 10000 })
    const { options, deps, events } = fixture(t)
    deps.sleep = async () => {}
    await runWatchLoop({ ...options, streamDispatch: false, maxTicks: 20, minEdgeBps: 4000 }, deps)
    assert.equal(events.filter(e => e.event === 'watch_tick').length, 20)
    for (const event of ['latency_tick', 'latency_quote']) {
        const ids = events.filter(e => e.event === event).map(e => e.tickId)
        assert.deepEqual([...new Set(ids)], [primary.id + ':1', primary.id + ':11'])
    }
})
