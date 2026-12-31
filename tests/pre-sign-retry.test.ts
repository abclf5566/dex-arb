import assert from 'node:assert/strict'
import test, { type TestContext } from 'node:test'
import { endpoint } from '../src/cex/ccxtFactory.ts'
import { executePath1, executePath2 } from '../src/execution/corridor/engine.ts'
import { isTransientPreSignError, tagServiceError, withPreSignRetry } from '../src/execution/corridor/preSignRetry.ts'
import { readBalance, readTxReceipt } from '../src/execution/corridor/suiChecks.ts'
import { fetchAftermathQuote } from '../src/strategies/kucoin-sui-arb/clients.ts'
import { fixture, first, second, sui, owner } from './closedLoopFixture.ts'

const timeout = () => tagServiceError('sui-graphql', new DOMException('deadline exceeded', 'TimeoutError'))

function setup(t: TestContext) {
    const f = fixture(t)
    return { ...f, deps: { ...f.deps, preSignRetryDelayMs: 1 } }
}

test('Path 1 retries retention reads both before quoting and after withdrawal', async t => {
    const { deps, events } = setup(t)
    const balance = deps.balance
    const reads = [0, 0]
    deps.balance = async (address, coin) => {
        const stage = events.includes('withdraw') ? 1 : 0
        if (coin === sui && reads[stage] < 3 && ++reads[stage] < 3) throw timeout()
        return balance(address, coin)
    }
    const result = await executePath1({ ...first, returnSuiToCex: true }, deps)
    assert.equal(result.state, 'settled', result.detail ?? result.reason)
    assert.deepEqual(reads, [3, 3])
    assert.equal(events.filter(event => event === 'withdraw').length, 1)
})

test('Path 1 retries remaining token reads without replaying the swap', async t => {
    const { deps, events } = setup(t)
    const balance = deps.balance
    let reads = 0
    deps.balance = async (address, coin) => {
        if (coin === first.target.coinType && events.includes('p1') && ++reads < 3) throw timeout()
        return balance(address, coin)
    }
    const result = await executePath1(first, deps)
    assert.equal(result.state, 'settled', result.detail ?? result.reason)
    assert.ok(reads >= 3)
    assert.equal(events.filter(event => event === 'p1').length, 1)
})

for (const path of [1, 2] as const) {
    const run = path === 1 ? executePath1 : executePath2
    const request = path === 1 ? first : second
    test('Path ' + path + ' refreshes the route and repeats both simulations after a final simulation timeout', async t => {
        const { deps, events, adapter } = setup(t)
        const quote = deps.publicClients.fetchAftermathQuote
        const { build, simulateTransaction } = adapter
        const attempts = path === 1 ? 3 : 4
        const routes: unknown[] = []
        let quotes = 0, simulations = 0, swapping = false
        deps.publicClients.fetchAftermathQuote = async (input, output) => {
            const result = await quote(input, output)
            if (path === 1 && !events.includes('withdraw')) return result
            return { ...result, completeRoute: { sequence: ++quotes } }
        }
        adapter.build = async intent => {
            swapping = intent.kind === 'swap'
            if (swapping) routes.push(intent.completeRoute)
            return build(intent)
        }
        adapter.simulateTransaction = async bytes => {
            if (swapping && ++simulations % 2 === 0 && simulations < attempts * 2) throw timeout()
            return simulateTransaction(bytes)
        }
        const result = await run(request, deps)
        assert.equal(result.state, 'settled', result.detail ?? result.reason)
        assert.equal(quotes, attempts)
        assert.deepEqual(routes, Array.from({ length: attempts }, (_, i) => ({ sequence: i + 1 })))
        assert.equal(simulations, attempts * 2)
        assert.equal(events.filter(event => event === 'p' + path).length, 1)
    })

    for (const phase of ['sign', 'wait']) {
        test('Path ' + path + ' never replays a swap on ' + phase + ' timeout', async t => {
            const { deps, adapter } = setup(t)
            const sign = adapter.signAndExecute
            let calls = 0
            adapter.signAndExecute = async bytes => {
                calls++
                if (phase === 'sign') throw timeout()
                return sign(bytes)
            }
            adapter.waitForTransaction = async () => { throw timeout() }
            const result = await run(request, deps)
            assert.equal(calls, 1)
            assert.equal(result.state, 'manual_reconcile_required')
            assert.match(result.detail ?? result.reason ?? '', /sui-graphql_timeout/)
            if (phase === 'wait') assert.equal(result.reference, 'p' + path)
        })
    }
}

test('Path 1 stops after four failed unwind quotes without widening or splitting', async t => {
    const { deps, events } = setup(t)
    const quote = deps.publicClients.fetchAftermathQuote
    let calls = 0
    deps.publicClients.fetchAftermathQuote = async (input, output) => {
        if (!events.includes('withdraw')) return quote(input, output)
        calls++
        throw tagServiceError('aggregator(aftermath.finance)', Error('ETIMEDOUT'))
    }
    const result = await executePath1(first, deps)
    assert.equal(calls, 4)
    assert.equal(result.state, 'manual_reconcile_required')
    assert.match(result.detail ?? result.reason ?? '', /aggregator\(aftermath\.finance\)_timeout/)
    assert.ok(!events.includes('build-p1'))
})

test('service tags identify fetch and JSON timeouts and aggregator HTTP errors', async t => {
    const quote = () => fetchAftermathQuote(sui, first.target.coinType, 1n)
    const abort = async () => { throw new DOMException('cancelled', 'AbortError') }
    const request = t.mock.method(globalThis, 'fetch', abort)
    await assert.rejects(readBalance(owner, sui), /sui-graphql_timeout: cancelled/)
    await assert.rejects(quote(), /aggregator\(aftermath\.finance\)_timeout: cancelled/)
    request.mock.mockImplementation(async () => Object.assign(new Response(), { json: abort }))
    await assert.rejects(readTxReceipt('digest'), /sui-graphql_timeout: cancelled/)
    await assert.rejects(quote(), /aggregator\(aftermath\.finance\)_timeout: cancelled/)
    request.mock.mockImplementation(async () => new Response(null, { status: 503 }))
    await assert.rejects(quote(), /aggregator\(aftermath\.finance\)_request_failed: HTTP 503/)
})

test('CCXT distinguishes venue timeouts from other request failures', async () => {
    const send = endpoint('gate', false, async () => { throw Error('unexpected fetch') }, {})
    await assert.rejects(send('public', async () => { throw new DOMException('deadline', 'TimeoutError') }), { message: 'gate_timeout' })
    await assert.rejects(send('public', async () => { throw Error('socket hang up') }), { message: 'gate_REQUEST_FAILED' })
})

test('permanent errors override transient text and service tags are idempotent', () => {
    const tagged = timeout()
    assert.equal(tagServiceError('sui-graphql', tagged), tagged)
    for (const reason of ['lock_lost', 'invalid effects', 'insufficient_balance', 'unsafe transaction', 'sui_execution_failed', 'breaker'])
        assert.equal(isTransientPreSignError(Error(reason + ' timeout')), false)
    for (const reason of ['ECONNRESET', 'gate_REQUEST_FAILED', 'HTTP 429', 'status=599', 'fetch failed', 'timed out'])
        assert.equal(isTransientPreSignError(Error(reason)), true)
    assert.equal(isTransientPreSignError('status=400'), false)
})

test('backoff checks the lock around each delay and caps the final wait at the remaining budget', async () => {
    const waits: number[] = [], attempts: number[] = []
    let elapsed = 0, checks = 0
    await assert.rejects(withPreSignRetry(async attempt => {
        attempts.push(attempt)
        throw timeout()
    }, {
        now: () => elapsed, maxTotalMs: 7000, maxRetries: 5,
        sleep: async ms => { elapsed += ms },
        assertLock: () => { checks++ },
        onRetry: (_, ms) => waits.push(ms)
    }), /sui-graphql_timeout/)
    assert.deepEqual(waits, [2000, 4000, 1000])
    assert.deepEqual(attempts, [0, 1, 2, 3])
    assert.equal(checks, 7)
})
