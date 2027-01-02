import assert from 'node:assert/strict'
import test from 'node:test'
import { latencyTick } from '../src/core/latencyLog.ts'
import { createPriorityLimiter } from '../src/core/priorityLimiter.ts'
import { tickReport } from '../src/execution/corridor/watchReport.ts'
import { fetchAftermathQuote } from '../src/strategies/kucoin-sui-arb/clients.ts'
import { gate } from './asyncGate.ts'

function report(latency: ReturnType<typeof latencyTick>) {
    return tickReport({ mode: 'dry-run', ready: true, ticks: 1, now: () => 0, tickStart: 0,
        scanned: 0, report: undefined, slots: [], latency })
}

test('watch_tick includes zero waits and attributes queued Aftermath scans to the submitting tick', async () => {
    let now = 0
    const limiter = createPriorityLimiter({ maxConcurrency: 2, executionReserve: 1, now: () => now })
    const a = latencyTick('a', 'a', 1, () => {})
    const b = latencyTick('b', 'b', 1, () => {})
    const scan = { tier: 'scan', service: 'aftermath', kind: 'quote' } as const
    const noop = async () => {}
    assert.equal(report(a).aftermathScanWaitP50Ms, 0)
    assert.equal(report(a).aftermathScanWaitMaxMs, 0)
    await a.run(() => limiter.run(scan, noop))
    for (const wait of [15, 2, 30]) {
        const hold = gate()
        const active = b.run(() => limiter.run(scan, hold.wait))
        const queued = a.run(() => limiter.run(scan, noop))
        now += wait
        hold.open()
        await Promise.all([active, queued])
    }
    await a.run(() => limiter.run({ ...scan, service: 'graphql' }, noop))
    await a.run(() => limiter.run({ ...scan, tier: 'execution' }, noop))
    const tick = report(a)
    assert.equal(tick.aftermathScanWaitP50Ms, 2)
    assert.equal(tick.aftermathScanWaitMaxMs, 30)
    assert.equal(report(b).aftermathScanWaitMaxMs, 0)
})

test('watch_tick counts each Aftermath fetch once across success, HTTP, JSON and network failures', async t => {
    const original = globalThis.fetch
    t.after(() => { globalThis.fetch = original })
    let calls = 0
    globalThis.fetch = async () => {
        switch (++calls) {
            case 1: return Response.json({ coinOut: { amount: '2n' } })
            case 2: return new Response(null, { status: 429 })
            case 3: return new Response('invalid JSON')
            default: throw Error('timeout')
        }
    }
    const tick = latencyTick('a', 'a', 1, () => {})
    const quote = () => tick.run(() => fetchAftermathQuote('in', 'out', 1n))
    assert.equal(report(tick).aftermathHttpCalls, 0)
    await quote()
    for (const caseValue of [/HTTP 429/, /request_failed/, /timeout/] as const) await assert.rejects(quote(), caseValue, 'case: ' + String(caseValue))
    assert.equal(report(tick).aftermathHttpCalls, 4)
    assert.equal(tick.counters.aftermath429, 1)
    assert.equal(tick.counters.aftermathTimeout, 1)
})
