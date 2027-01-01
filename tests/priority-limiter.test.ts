import test from 'node:test'
import assert from 'node:assert/strict'
import { Readable } from 'node:stream'
import { SuiGraphQLClient } from '@mysten/sui/graphql'
import { latencyTick } from '../src/core/latencyLog.ts'
import {
    createPriorityLimiter, DEFAULT_EXECUTION_RESERVE, DEFAULT_MAX_CONCURRENCY,
    type PriorityLimiter, type PriorityLimiterOptions, type PriorityRunOptions, type PriorityTier
} from '../src/core/priorityLimiter.ts'
import { createRoleSuiGraphql, wrapAftermathQuote } from '../src/execution/corridor/suiClients.ts'

function gate() {
    let open!: () => void
    const pending = new Promise<void>(resolve => { open = resolve })
    return { open, wait: () => pending }
}

const scan: PriorityRunOptions = { tier: 'scan', kind: 'quote' }
const exec: PriorityRunOptions = { tier: 'execution', kind: 'submit' }

test('defaults and invalid configurations', () => {
    const stats = createPriorityLimiter().stats()
    assert.equal(stats.maxConcurrency, DEFAULT_MAX_CONCURRENCY)
    assert.equal(stats.executionReserve, DEFAULT_EXECUTION_RESERVE)
    assert.equal(stats.effectiveScanLimit, 9)
    const invalid: PriorityLimiterOptions[] = [
        { maxConcurrency: 1 }, { maxConcurrency: 5.5 }, { executionReserve: 0 },
        { executionReserve: 2.5 }, { maxConcurrency: 5, executionReserve: 5 }, { serviceLimits: { graphql: 0 } }
    ]
    for (const options of invalid) assert.throws(() => createPriorityLimiter(options), /invalid_limiter_config/)
})

test('scans leave both reserved slots available and execution reduces further scan admissions', async t => {
    t.mock.timers.enable({ apis: ['Date'], now: 1000 })
    const waits: number[] = []
    const limiter = createPriorityLimiter({ maxConcurrency: 5, executionReserve: 2, onExecQueue: e => waits.push(e.waitMs) })
    const scans = gate(), execution = gate()
    const work = Array.from({ length: 8 }, () => limiter.run(scan, scans.wait))
    assert.equal(limiter.stats().activeScan, 3)
    assert.equal(limiter.stats().queuedScan, 5)
    work.push(limiter.run(exec, execution.wait), limiter.run(exec, execution.wait))
    assert.deepEqual(waits, [0, 0])
    assert.equal(limiter.stats().activeTotal, 5)
    assert.equal(limiter.stats().effectiveScanLimit, 1)
    scans.open()
    await Promise.all(work.slice(0, 3))
    assert.ok(limiter.stats().activeScan <= 1)
    execution.open()
    await Promise.all(work)
    assert.equal(limiter.stats().activeTotal, 0)
})

test('execution overtakes waiting scans without exceeding the global cap', async () => {
    const limiter = createPriorityLimiter({ maxConcurrency: 3, executionReserve: 1 })
    const first = gate(), rest = gate()
    const order: PriorityTier[] = []
    let running = 0, peak = 0
    function submit(req: PriorityRunOptions, wait = rest.wait) {
        return limiter.run(req, async () => {
            order.push(req.tier)
            peak = Math.max(peak, ++running)
            await wait()
            running--
        })
    }
    const head = submit(exec, first.wait)
    const work = [submit(exec), submit(exec), submit(scan), submit(exec), submit(scan)]
    assert.equal(limiter.stats().queuedExec, 1)
    assert.equal(limiter.stats().queuedScan, 2)
    first.open()
    await head
    assert.deepEqual(order, Array(4).fill('execution'))
    rest.open()
    await Promise.all(work)
    assert.equal(peak, 3)
    assert.equal(order.length, 6)
})

test('preparation aborts queued and running scans of one asset and halves capacity until the last release', async () => {
    const limiter = createPriorityLimiter({ maxConcurrency: 6, executionReserve: 2 })
    const signals: AbortSignal[] = []
    const paused = Array.from({ length: 5 }, () => wrapAftermathQuote(signal => new Promise<void>((_, reject) => {
        signals.push(signal)
        signal.addEventListener('abort', () => reject(signal.reason), { once: true })
    }), limiter, 'scan', 'quote', 'A'))
    const others = gate()
    const work = Array.from({ length: 4 }, () => limiter.run({ ...scan, asset: 'B' }, others.wait))
    assert.equal(limiter.stats().queuedScan, 5)
    const release = limiter.beginExecution('A')
    assert.equal(signals.length, 4)
    assert.ok(signals.every(signal => signal.aborted && signal.reason.message === 'scan_paused_for_execution'))
    assert.equal(limiter.stats().queuedScan, 4)
    const releaseAgain = limiter.beginExecution('A')
    await Promise.all(paused.map(job => assert.rejects(job, /scan_paused_for_execution/)))
    assert.equal(signals.length, 4)
    assert.equal(limiter.stats().effectiveScanLimit, 2)
    assert.equal(limiter.stats().activeScan, 2)
    assert.equal(limiter.stats().queuedScan, 2)
    release()
    release()
    assert.equal(limiter.stats().preparingAssets, 1)
    await assert.rejects(limiter.run({ ...scan, asset: 'A' }, others.wait), /scan_paused_for_execution/)
    assert.equal(limiter.stats().queuedScan, 2)
    releaseAgain()
    assert.equal(limiter.stats().preparingAssets, 0)
    assert.equal(limiter.stats().activeScan, 4)
    others.open()
    await Promise.all(work)
    assert.equal(limiter.stats().activeTotal, 0)
})

test('queued and pre-aborted requests never start or take a slot', async () => {
    const limiter = createPriorityLimiter({ maxConcurrency: 2, executionReserve: 1 })
    const hold = gate()
    const running = limiter.run(scan, hold.wait)
    const abort = new AbortController()
    const req = { ...scan, signal: abort.signal }
    let calls = 0
    const task = async () => ++calls
    const queued = limiter.run(req, task)
    assert.equal(limiter.stats().queuedScan, 1)
    const reason = Error('cancelled')
    abort.abort(reason)
    assert.equal(limiter.stats().queuedScan, 0)
    await assert.rejects(queued, error => error === reason)
    await assert.rejects(limiter.run(req, task), error => error === reason)
    assert.equal(limiter.stats().activeTotal, 1)
    hold.open()
    await running
    assert.equal(calls, 0)
    assert.equal(limiter.stats().activeTotal, 0)
})

test('service caps preserve execution priority, independent progress and the submitting tick', async t => {
    t.mock.timers.enable({ apis: ['Date'], now: 1000 })
    const limiter = createPriorityLimiter({ serviceLimits: { aftermath: 1 } })
    const hold = gate(), next = gate()
    const events: object[] = []
    const tick = latencyTick('test', 'venue', 1, (event, data) => events.push({ event, ...data }))
    const first = wrapAftermathQuote(hold.wait, limiter, 'scan', 'quote')
    const waiting = wrapAftermathQuote(async () => 'ok', limiter, 'scan', 'quote')
    const priority = tick.run(() => wrapAftermathQuote(next.wait, limiter, 'execution', 'requote'))
    await limiter.run({ ...exec, service: 'graphql' }, async () => {})
    t.mock.timers.tick(25)
    hold.open()
    await first
    assert.equal(limiter.stats().queuedScan, 1)
    assert.deepEqual(events, [{ event: 'latency_exec_queue', tickId: 'test:1', venue: 'venue', corridor: 'test', waitMs: 25, kind: 'requote' }])
    next.open()
    await priority
    assert.equal(await waiting, 'ok')
    assert.equal(await wrapAftermathQuote(async () => 42, undefined, 'scan', 'quote'), 42)
    for (const status of [200, 429, 499, 500, 599, 600]) limiter.reportServiceStatus('aftermath', status)
    assert.deepEqual(limiter.stats().serviceErrors, { aftermath: 3 })
})

test('distinct SDK clients and balance reads use the correct GraphQL tier and request kind', async () => {
    const limiter: PriorityLimiter = createPriorityLimiter()
    const calls: string[] = []
    const run = limiter.run
    limiter.run = (req, fn) => {
        calls.push([req.tier, req.kind, req.service].join('/'))
        return run(req, fn)
    }
    const balance = { totalBalance: '9007199254740993', coinBalance: '2', addressBalance: '9007199254740991' }
    const rawFetch: typeof fetch = async (input, init) => {
        assert.equal(String(input), 'https://graphql.mainnet.sui.io/graphql')
        assert.ok(init?.signal instanceof AbortSignal)
        return Response.json({ data: { address: { balance } } })
    }
    const a = createRoleSuiGraphql('scan', limiter, rawFetch)
    const b = createRoleSuiGraphql('execution', limiter, rawFetch)
    assert.ok(a.client instanceof SuiGraphQLClient && b.client instanceof SuiGraphQLClient)
    assert.notEqual(a.client, b.client)
    await a.client.query({ query: '{ chainIdentifier }' })
    await b.client.query({ query: '{ chainIdentifier }' })
    assert.equal(await a.readBalance('0x1', 'sui'), 9007199254740993n)
    assert.deepEqual(await b.readBalanceBreakdown('0x1', 'sui'), {
        totalBalance: 9007199254740993n, coinBalance: 2n, addressBalance: 9007199254740991n
    })
    const pair = ['scan/scan_graphql/graphql', 'execution/exec_graphql/graphql']
    assert.deepEqual(calls, [...pair, ...pair])
    await assert.rejects(a.readBalance('0x1', 'sui', AbortSignal.abort(Error('cancelled'))), /cancelled/)
    assert.equal(limiter.stats().activeTotal, 0)
})

test('unlimited balance reads validate values and attribute body timeouts', async () => {
    const tick = latencyTick('test', 'venue', 1, () => {})
    const invalid = createRoleSuiGraphql('scan', undefined, async () => Response.json({ data: { address: { balance: { totalBalance: '-1' } } } }))
    await assert.rejects(invalid.readBalance('0x1', 'sui'), /balance unavailable/)
    const broken = createRoleSuiGraphql('execution', undefined, async () => {
        const res = new Response()
        res.json = async () => { throw new DOMException('deadline', 'TimeoutError') }
        return res
    })
    await assert.rejects(tick.run(() => broken.readBalance('0x1', 'sui')), /sui-graphql_timeout/)
    assert.equal(tick.counters.graphqlTimeout, 1)
})

test('latency report aggregates execution waits and selected blocks separately from tick deadlines', async t => {
    const rows: object[] = []
    const timestamp = '2027-01-01T00:00:00Z'
    const tick = latencyTick('test', 'venue', 1, (event, data) => rows.push({ event, timestamp, ...data }))
    for (let i = 100; i >= 0; i--) tick.execQueue(i, 'exec_graphql')
    tick.emit('latency_exec_queue', { waitMs: 'ignored' })
    tick.selectedBlocked('A', 1, 'busy')
    tick.requote('B', 2, 'trade1', 10, null, 'blocked')
    tick.requote('C', 1, 'trade2', 20, 21, null)
    tick.emit('latency_tick', { durationMs: 5, timedOut: true })
    tick.emit('latency_tick', { durationMs: 30000, timedOut: false })
    tick.emit('latency_tick', { durationMs: 40000, timedOut: false })
    const args = ['scripts/latency-report.ts', '--since', timestamp, '--until', '2027-01-01T00:00:01Z', '--json']
    const argv = process.argv
    const stdin = Object.getOwnPropertyDescriptor(process, 'stdin')!
    t.after(() => {
        process.argv = argv
        Object.defineProperty(process, 'stdin', stdin)
    })
    process.argv = [process.execPath, ...args]
    Object.defineProperty(process, 'stdin', { value: Readable.from(rows.map(row => JSON.stringify(row) + '\n')), configurable: true })
    let output = ''
    t.mock.method(console, 'log', (line: string) => { output = line })
    await import('../scripts/latency-report.ts')
    const { overall, venues } = JSON.parse(output)
    assert.deepEqual(venues.venue, overall)
    assert.deepEqual(overall.execQueueWaitMs, { p50: 50, p90: 90, p99: 99 })
    assert.equal(overall.execQueueCount, 101)
    assert.equal(overall.selectedBlocked, 1)
    assert.equal(overall.blocked, 1)
    assert.equal(overall.passed, 1)
    assert.equal(overall.blockedShare, 2 / 3)
    assert.equal(overall.timedOutShare, 1 / 3)
    assert.equal(overall.atLeast30sShare, 2 / 3)
})
