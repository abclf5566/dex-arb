import { corridorFor } from '../src/adapters/index.ts'
import { session } from '../src/execution/corridor/engineSetup.ts'
import { DEFAULT_KUCOIN_SUI_EXEC_CONFIG as defaults } from '../src/execution/corridor/riskGuard.ts'
import { first as request } from './closedLoopFixture.ts'
import { withTempDir } from './tempDir.ts'
import assert from 'node:assert/strict'
import test from 'node:test'
import { runCli, streamLimits } from '../scripts/exec-kucoin-sui.ts'
import { watchArgs } from '../scripts/watch.ts'
import { latencyTick } from '../src/core/latencyLog.ts'
import { aftermathConcurrency, createPriorityLimiter, type PriorityTier } from '../src/core/priorityLimiter.ts'
import { wrapAftermathQuote } from '../src/execution/corridor/suiClients.ts'
import { reportStatus, scan } from '../src/execution/corridor/watchScanner.ts'
import * as clients from '../src/strategies/kucoin-sui-arb/clients.ts'
import { SUI_TOKEN } from '../src/strategies/kucoin-sui-arb/tokens.ts'
import { targets, market, quote } from './aftermathMarket.ts'

const [first] = targets
const sui = SUI_TOKEN.coinType

function observe() {
    const events: Record<string, unknown>[] = []
    const tick = latencyTick('test', 'venue', 1, (event, data) => events.push({ event, ...data }))
    return { tick, events }
}

test('parallel paths overlap, share market reads and preserve sequential results and events', async t => {
    t.mock.timers.enable({ apis: ['Date'], now: 10000 })
    async function collect(parallelPaths: boolean) {
        const { tick, events } = observe()
        let active = 0, peak = 0
        const api = market(async (...args) => {
            peak = Math.max(peak, ++active)
            try { return await quote(...args) } finally { active-- }
        })
        const currency = t.mock.method(api, 'fetchKucoinCurrencySui')
        const symbol = t.mock.method(api, 'fetchKucoinSymbol')
        const book = t.mock.method(api, 'fetchKucoinOrderbook')
        const mid = t.mock.method(api, 'fetchKucoinMidPrice')
        // One worker isolates path overlap from concurrency between assets.
        const result = await tick.run(() => scan(targets, [1, 2], 50, 50, api, new AbortController().signal, new Map(), 1, true, { parallelPaths }))
        assert.equal(peak, parallelPaths ? 2 : 1)
        const pairs = ['SUI-USDT', ...targets.map(t => t.kucoinSymbol)]
        assert.deepEqual(currency.mock.calls.map(c => c.arguments[0]), ['SUI', ...targets.map(t => t.symbol)])
        assert.deepEqual(symbol.mock.calls.map(c => c.arguments[0]), pairs)
        assert.deepEqual(book.mock.calls.map(c => c.arguments[0]), pairs)
        assert.deepEqual(mid.mock.calls.map(c => c.arguments[0]), ['SUI-USDT'])
        const status: object[] = []
        reportStatus(result, new Set([first.symbol]), (event, data) => status.push({ event, ...data }))
        assert.deepEqual(status, [{ event: 'transfer_resumed', symbol: first.symbol }])
        assert.deepEqual(events.map(e => e.event), Array(4).fill('latency_quote'))
        assert.ok(result.best && result.winnerByPath[1] && result.winnerByPath[2])
        assert.equal(result.routes.length, 4)
        assert.ok(result.trials.length > 4)
        // Compare route functions by their outputs, keeping all other report fields intact.
        const routes = await Promise.all(result.routes.map(async ({ price, swap, ...route }) =>
            ({ ...route, price: await price(50), swap: await swap(100n) })))
        return { ...result, routes, status, events }
    }
    assert.deepEqual(await collect(true), await collect(false))
})

test('a rejected Aftermath quote leaves the other path eligible in either direction', async () => {
    for (const failed of [1, 2] as const) {
        const good = failed === 1 ? 2 : 1
        const { tick, events } = observe()
        const api = market(async (from, to, amount) => {
            if ((from === sui ? 2 : 1) === failed) throw Error('no quote')
            return quote(from, to, amount)
        })
        const result = await tick.run(() => scan([first], [1, 2], 50, 50, api, new AbortController().signal, new Map(), 1, false, { parallelPaths: true }))
        assert.equal(result.skippedNoRoute, 1)
        assert.equal(result.winnerByPath[failed], undefined)
        assert.equal(result.best?.path, good)
        assert.deepEqual(result.winnerByPath[good], result.best)
        assert.deepEqual(events.map(e => [e.event, e.path, e.edgeBps]), [1, 2].map(p => ['latency_quote', p, p === good ? result.best!.edge : null]))
    }
})

const venues = ['gate', 'bitget', 'bybit', 'kucoin']
function boundRequotes(limiter: ReturnType<typeof createPriorityLimiter>, fetchQuote: typeof clients.fetchAftermathQuote) {
    const queue: Record<string, unknown>[] = []
    const asset = request.target.coinType
    const requotes = venues.map(venue => {
        const corridor = corridorFor(venue)
        const tick = latencyTick(corridor.id, venue, 1, (event, data) => {
            if (event === 'latency_exec_queue') queue.push({ ...data })
        })
        const publicClients = market((from, to, amount, opts) => wrapAftermathQuote(
            signal => fetchQuote(from, to, amount, { ...opts, signal }), limiter, 'execution', 'requote_aftermath', asset, opts?.signal))
        const bound = session(defaults, { corridor, publicClients }, 1, request, true)
        return () => tick.run(() => bound.marketData.fetchAftermathQuote(asset, sui, 100n))
    })
    return { requotes, queue }
}

test('Gate execution uses a reserved slot ahead of queued scans', async t => {
    t.mock.method(globalThis, 'fetch', async () => Response.json({ coinOut: { amount: '120n' } }))
    const limiter = createPriorityLimiter({maxConcurrency:4,executionReserve:1})
    const order:string[] = []
    const { requotes: [gate], queue } = boundRequotes(limiter, async () => {
        order.push('gate')
        assert.equal(limiter.stats().activeExec,1)
        return {protocols:['Momentum'],coinOutRaw:120n}
    })
    let release!:() => void
    const pending = new Promise<void>(resolve => { release = resolve })
    const scans = Array.from({length:5},(_,i) => limiter.run({tier:'scan',kind:'scan_aftermath',service:'aftermath'},async () => {
        order.push('scan'+i)
        await pending
    }))
    try {
        assert.equal(limiter.stats().activeScan,3)
        assert.equal(limiter.stats().queuedScan,2)
        await gate()
        assert.deepEqual(order,['scan0','scan1','scan2','gate'])
        assert.deepEqual(queue.map(e => [e.venue,e.kind]),[['gate','requote_aftermath']])
        assert.equal(typeof queue[0].waitMs,'number')
    } finally {
        release()
        await Promise.all(scans)
    }
    assert.equal(order.length,6)
})

test('four venues share one Aftermath cap, including reserved execution capacity', async t => {
    const fetch = t.mock.method(globalThis, 'fetch', async () => Response.json({ coinOut: { amount: '120n' } }))
    assert.equal(aftermathConcurrency(), 10)
    for (const [limit, scanCount, perVenue] of [[4, 12, 1], [aftermathConcurrency(), 12, 1], [10, 3, 3]]) {
        const limiter = createPriorityLimiter({ serviceLimits: { aftermath: limit }, executionReserve: 2 })
        let active = 0, scans = 0, peak = 0, peakScans = 0
        async function quote(tier: PriorityTier) {
            peak = Math.max(peak, ++active)
            if (tier === 'scan') peakScans = Math.max(peakScans, ++scans)
            await Promise.resolve()
            active--
            if (tier === 'scan') scans--
            return { protocols: ['Momentum'], coinOutRaw: 120n }
        }
        const { requotes, queue } = boundRequotes(limiter, () => quote('execution'))
        const jobs = Array.from({ length: scanCount }, (_, i) =>
            wrapAftermathQuote(() => quote('scan'), limiter, 'scan', venues[i % venues.length]))
        await Promise.all([...jobs, ...requotes.flatMap(requote => Array.from({ length: perVenue }, requote))])
        assert.equal(peak, limit)
        assert.equal(peakScans, Math.min(scanCount, limit - 2))
        for (const venue of venues) assert.equal(queue.filter(e => e.venue === venue).length, perVenue)
    }
    assert.equal(fetch.mock.callCount(), 0)
})

test('execution takes both reserved Aftermath slots immediately and overtakes queued scans', async () => {
    const limiter = createPriorityLimiter({ serviceLimits: { aftermath: 5 }, executionReserve: 2 })
    const starts: PriorityTier[] = []
    let release!: () => void, finish!: () => void
    const firstSlot = new Promise<void>(resolve => { release = resolve })
    const rest = new Promise<void>(resolve => { finish = resolve })
    function submit(tier: PriorityTier, pending = rest) {
        return wrapAftermathQuote(() => { starts.push(tier); return pending }, limiter, tier, 'quote')
    }
    const head = submit('scan', firstSlot)
    const jobs = Array.from({ length: 4 }, () => submit('scan'))
    assert.equal(limiter.stats().queuedScan, 2)
    jobs.push(submit('execution'), submit('execution'), submit('execution'))
    assert.deepEqual(starts, ['scan', 'scan', 'scan', 'execution', 'execution'])
    assert.equal(limiter.stats().queuedExec, 1)
    release()
    await head
    assert.deepEqual(starts.slice(3), ['execution', 'execution', 'execution'])
    assert.equal(limiter.stats().queuedScan, 2)
    finish()
    await Promise.all(jobs)
    assert.deepEqual(starts.slice(6), ['scan', 'scan'])
})

test('HTTP failures delay scans with capped jitter, count errors and reset the streak on success', async t => {
    t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: 1000 })
    const { tick, events } = observe()
    const limiter = createPriorityLimiter({
        random: () => 0.5, backoffBaseMs: 20, backoffMaxMs: 60, serviceLimits: { aftermath: 4 }
    })
    let status = 200
    t.mock.method(globalThis, 'fetch', async () => Response.json({ coinOut: { amount: '100' } }, { status }))
    function request(code: number) {
        status = code
        return tick.run(() => clients.fetchAftermathQuote(sui, first.coinType, 100n, {
            onStatus: value => limiter.reportServiceStatus('aftermath', value)
        }))
    }
    // Apply jitter after capping the exponential delay at 60 ms.
    const steps = [[429, 1, 15], [503, 2, 30], [429, 3, 45], [503, 4, 45], [429, 1, 15]]
    for (const [code, streak, delay] of steps) {
        if (events.length && streak === 1) await request(200)
        await assert.rejects(request(code), new RegExp('HTTP ' + code))
        let started = false
        const scan = wrapAftermathQuote(async () => { started = true }, limiter, 'scan', 'quote')
        assert.equal(limiter.stats().queuedScan, 1)
        t.mock.timers.tick(delay - 1)
        await Promise.resolve()
        assert.equal(started, false)
        t.mock.timers.tick(1)
        await Promise.resolve()
        assert.equal(started, true)
        await scan
    }
    assert.deepEqual(events.map(e => [e.event, e.service, e.status, e.streak, e.delayMs]),
        steps.map(step => ['latency_service_backoff', 'aftermath', ...step]))
    assert.equal(limiter.stats().serviceErrors.aftermath, 5)
    assert.equal(limiter.stats().serviceBackoffCount.aftermath, 5)
    assert.equal(tick.counters.aftermath429, 3)
    assert.equal(tick.counters.aftermath5xx, 2)
})

test('both parent cancellation and the quote deadline abort the signal seen by fetch', async t => {
    const deadline = new AbortController()
    const timeout = t.mock.method(AbortSignal, 'timeout', () => deadline.signal)
    let signal!: AbortSignal
    t.mock.method(globalThis, 'fetch', (_url: string, init: RequestInit) => new Promise<Response>((_, reject) => {
        signal = init.signal!
        signal.addEventListener('abort', () => reject(signal.reason), { once: true })
    }))
    for (const expired of [false, true]) {
        const parent = new AbortController()
        const pending = clients.fetchAftermathQuote(sui, first.coinType, 100n, { timeoutMs: 3500, signal: parent.signal })
        assert.equal(signal.aborted, false)
        const reason = expired ? new DOMException('deadline', 'TimeoutError') : Error('cancelled')
        const source = expired ? deadline : parent
        source.abort(reason)
        assert.equal(signal.aborted, true)
        assert.equal(signal.reason, reason)
        await assert.rejects(pending, expired ? /_timeout/ : /cancelled/)
    }
    assert.deepEqual(timeout.mock.calls.map(c => c.arguments[0]), [3500, 3500])
})

test('watch CLI validates Aftermath concurrency and scan timeout boundaries', async t => {
    assert.deepEqual(streamLimits({}), { aftermathConcurrency: 10, scanQuoteTimeoutMs: 3500 })
    const ledgerPath = withTempDir('r2-watch-', t) + '/rows'
    function parse(limit: number, ms: number) {
        const flags = ['--stream-dispatch', '--aftermath-concurrency', String(limit), '--scan-quote-timeout-ms', String(ms)]
        return runCli([...watchArgs(flags), '--dry-run', '--preflight', '--ledger', ledgerPath, '--usd', '50'])
    }
    for (const ms of [3000, 3500, 4000]) assert.equal((await parse(10, ms)).state, 'preflight_ok')
    await assert.rejects(parse(1, 3500), /invalid_aftermath_concurrency/)
    for (const ms of [2999, 4001]) await assert.rejects(parse(10, ms), /invalid_scan_quote_timeout/)
})
