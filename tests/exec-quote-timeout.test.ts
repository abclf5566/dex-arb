import { withTempDir } from './tempDir.ts'
import { targets, market, quote } from './aftermathMarket.ts'
import assert from 'node:assert/strict'
import test from 'node:test'
import { setImmediate } from 'node:timers/promises'
import { runCli } from '../scripts/exec-kucoin-sui.ts'
import { watchArgs } from '../scripts/watch.ts'
import { createPriorityLimiter } from '../src/core/priorityLimiter.ts'
import { executePath1, executePath2 } from '../src/execution/corridor/engine.ts'
import { createRoleSuiGraphql } from '../src/execution/corridor/suiClients.ts'
import { createSuiAdapter, readBalance } from '../src/execution/corridor/suiSwapAdapter.ts'
import { runWatchLoop } from '../src/execution/corridor/watch.ts'
import { fetchAftermathQuote, type AftermathRequestOptions } from '../src/strategies/kucoin-sui-arb/clients.ts'
import { first, second, fixture, owner, sui } from './closedLoopFixture.ts'

const flag = '--exec-quote-timeout-ms'
const invalid = /invalid_exec_quote_timeout/

test('CLI rejects invalid execution deadlines before doing any work with or without the compatibility flag', async () => {
    for (const mode of [[], ['--stream-dispatch']]) {
        for (const value of ['2999', '10001', '0', '-1', '', 'x', 'Infinity']) {
            await assert.rejects(runCli([...mode, flag, value]), invalid)
            await assert.rejects(runCli([...mode, flag + '=' + value]), invalid)
        }
        await assert.rejects(runCli([...mode, flag]), invalid)
        await assert.rejects(runCli([flag, '--live', ...mode]), invalid)
    }
    await assert.rejects(executePath2(second, { execQuoteTimeoutMs: NaN }), invalid)
    await assert.rejects(runWatchLoop({
        execQuoteTimeoutMs: 10001, usd: 5, live: false, minEdgeBps: 50, maxSlippageBps: 50, disableCircuitBreaker: false, ledgerPath: ''
    }), invalid)
})

test('direct CLI passes the inclusive boundaries to both paths', async () => {
    for (const ms of [3000, 10000]) {
        for (const path of [1, 2]) {
            const args = ['--path', String(path), '--symbol', 'DEEP', '--usd', '5', flag, String(ms)]
            let observed: number | undefined
            const result = await runCli(args, {
                executePath1: async (r, d) => {
                    observed = d?.execQuoteTimeoutMs
                    return { ...r, path: 1, state: 'planned', at: 0, tradeId: 'test', dryRun: true }
                },
                executePath2: async (r, d) => {
                    observed = d?.execQuoteTimeoutMs
                    return { ...r, path: 2, state: 'planned', at: 0, tradeId: 'test', dryRun: true }
                }
            })
            assert.equal(result.state, 'planned')
            assert.equal(observed, ms)
        }
    }
})

function assertDeadlines(scans: (AftermathRequestOptions | undefined)[], execution: AftermathRequestOptions | undefined, ms = 5000) {
    assert.ok(scans.length && scans.every(o => o?.timeoutMs === 3500 && o.signal instanceof AbortSignal))
    assert.ok(execution?.signal instanceof AbortSignal)
    assert.equal(execution.timeoutMs, ms)
}

test('watchStream passes a 3500 ms scanStream deadline and a 5000 ms execution requote deadline', async t => {
    const [first] = targets
    const timeout = t.mock.method(AbortSignal, 'timeout')
    t.mock.method(globalThis, 'fetch', async () => Response.json({ coinOut: { amount: '120' } }))
    const scans: AftermathRequestOptions[] = []
    let execution: AftermathRequestOptions | undefined
    let active = 0, peak = 0
    const publicClients = market(async (from, to, amount, opts) => {
        if (amount === 100n) {
            execution = opts
            return fetchAftermathQuote(from, to, amount, opts)
        }
        scans.push(opts!)
        peak = Math.max(peak, ++active)
        try {
            const result = await quote(from, to, amount)
            // Keep Path 2 below threshold so only the mocked Path 1 executes.
            return from === sui ? { ...result, coinOutRaw: amount } : result
        } finally { active-- }
    })
    const result = await runWatchLoop({ ledgerPath: withTempDir('r2-watch-', t) + '/rows', live: false, disableCircuitBreaker: false,
        maxTicks: 1, paths: [1, 2], usd: 50, minEdgeBps: 50, maxSlippageBps: 50, scanQuoteTimeoutMs: 3500 }, {
        publicClients, discoverTargets: async () => [first], latency: false, log: () => {},
        executePath2: async () => { throw Error('unexpected Path 2 execution') },
        executePath1: async ({ symbol, usd, tradeId }, deps) => {
            await deps!.publicClients!.fetchAftermathQuote!(first.coinType, sui, 100n)
            return { tradeId: tradeId!, path: 1, symbol, usd, at: Date.now(), dryRun: true, state: 'planned' }
        }
    })
    assert.equal(result.trades, 1)
    assert.equal(peak, 2)
    assertDeadlines(scans, execution)
    assert.deepEqual(timeout.mock.calls.map(c => c.arguments[0]), [5000])
})

test('watch keeps scan deadlines independent of execution', async t => {
    const timeout = t.mock.method(AbortSignal, 'timeout')
    t.mock.method(globalThis, 'fetch', async (_: string, init: RequestInit) => {
        const amount = BigInt(JSON.parse(String(init.body)).coinInAmount.slice(0, -1))
        return Response.json({ coinOut: { amount: String(amount * 6n / 10n) }, routes: [{ paths: [{ protocolName: 'Momentum' }] }] })
    })
    for (const custom of [undefined, 7300]) {
        const { deps, args } = fixture(t)
        const flags = custom ? [flag + '=' + custom] : []
        const calls: Parameters<typeof fetchAftermathQuote>[] = []
        let scans = 0
        timeout.mock.resetCalls()
        const result = await runCli(watchArgs([...flags, '--paths', '1', '--usd', '5', '--max-ticks', '1']).concat(args), {
            latency: false, log: () => {}, discoverTargets: async () => [first.target],
            publicClients: { ...deps.publicClients, fetchAftermathQuote: (...params) => {
                calls.push(params)
                return fetchAftermathQuote(...params)
            } },
            executePath1: (request, options) => {
                scans = calls.length
                return executePath1(request, { ...options, kucoin: deps.kucoin })
            }
        })
        assert.ok('trades' in result && result.trades === 1)
        assertDeadlines(calls.slice(0, scans).map(a => a[3]), calls[scans][3], custom)
        assert.deepEqual(timeout.mock.calls.map(c => c.arguments[0]), [...Array(scans).fill(3500), custom ?? 5000])
    }
})

for (const stage of ['planning', 'unwind', 'initial simulation', 'final simulation']) {
    test(stage + ' aborts at the deadline and retries with a fresh route before signing', async t => {
        t.mock.timers.enable({ apis: ['setTimeout'] })
        const { deps, events, adapter } = fixture(t)
        const { build, simulateTransaction } = adapter
        const { fetchAftermathQuote: quote } = deps.publicClients
        const ms = stage === 'unwind' ? 6300 : 5000
        const routes: unknown[] = [], timeouts: (number | undefined)[] = []
        const signals: (AbortSignal | undefined)[] = []
        let pending: AbortSignal | undefined
        let rejectLate!: (error: Error) => void
        function hang(signal?: AbortSignal) {
            pending = signal
            return new Promise<never>((_, reject) => { rejectLate = reject })
        }
        const mid = t.mock.method(deps.publicClients, 'fetchKucoinMidPrice')
        const fetchQuote: typeof fetchAftermathQuote = async (from, to, _amount, opts) => {
            const n = timeouts.push(opts?.timeoutMs)
            if ((stage === 'planning' && n === 1) || (stage === 'unwind' && n === 2)) return hang(opts?.signal)
            return { ...await quote(from, to), completeRoute: { n } }
        }
        adapter.build = async intent => {
            if (intent.kind === 'swap') routes.push(intent.completeRoute)
            return build(intent)
        }
        adapter.simulateTransaction = async (bytes, signal) => {
            const n = signals.push(signal)
            if ((stage === 'initial simulation' && n === 1) || (stage === 'final simulation' && n === 2)) return hang(signal)
            return simulateTransaction(bytes)
        }
        const options = { ...deps, preSignRetryDelayMs: 0, execQuoteTimeoutMs: stage === 'unwind' ? ms : undefined,
            publicClients: { ...deps.publicClients, fetchAftermathQuote: fetchQuote } }
        const run = stage === 'unwind' ? executePath1(first, options) : executePath2(second, options)
        await setImmediate()
        assert.ok(pending)
        t.mock.timers.tick(ms - 1)
        await setImmediate()
        assert.equal(pending.aborted, false)
        assert.ok(!events.includes('p1') && !events.includes('p2'))
        t.mock.timers.tick(1)
        assert.equal(pending.aborted, true)
        const simulation = stage.includes('simulation')
        assert.match(pending.reason.message, simulation ? /sui-graphql_timeout/ : /aggregator\(aftermath.finance\)_timeout/)
        const result = await run
        rejectLate(Error('late failure'))
        assert.equal(result.state, 'settled', result.detail ?? result.reason)
        if (stage === 'planning') assert.equal(mid.mock.callCount(), 2)
        assert.deepEqual(timeouts, stage === 'unwind' ? [ms, ms, ms] : [ms, ms])
        assert.deepEqual(routes, simulation ? [{ n: 1 }, { n: 2 }] : [{ n: timeouts.length }])
        const swaps = stage === 'initial simulation' ? 3 : stage === 'final simulation' ? 4 : 2
        assert.ok(signals.slice(0, swaps).every(s => s instanceof AbortSignal))
        assert.deepEqual(signals.slice(swaps), stage === 'unwind' ? [] : [undefined, undefined])
        assert.equal(events.filter(e => e === 'p1' || e === 'p2').length, 1)
        t.mock.timers.tick(10000)
        assert.ok(signals.every(s => s === pending || !s?.aborted))
    })
}

test('initial verification retries only Aftermath timeouts and stops after three retries', async t => {
    for (const reason of ['sui-graphql_timeout', 'aggregator(aftermath.finance)_request_failed', 'aggregator(aftermath.finance)_timeout']) {
        const { deps } = fixture(t)
        const fail = t.mock.fn(async () => { throw Error(reason) })
        if (reason.startsWith('sui')) deps.publicClients.fetchKucoinMidPrice = fail
        else deps.publicClients.fetchAftermathQuote = fail
        await assert.rejects(executePath1(first, { ...deps, preSignRetryDelayMs: 0 }), { message: reason })
        assert.equal(fail.mock.callCount(), reason.startsWith('aggregator') && reason.endsWith('_timeout') ? 4 : 1)
    }
})

test('post-sign timeout never requotes, rebuilds or resends', async t => {
    const { deps, adapter, events } = fixture(t)
    const quote = t.mock.method(deps.publicClients, 'fetchAftermathQuote')
    adapter.waitForTransaction = async () => { throw Error('sui-graphql_timeout') }
    const result = await executePath2(second, { ...deps, preSignRetryDelayMs: 0 })
    assert.equal(result.state, 'manual_reconcile_required')
    assert.equal(quote.mock.callCount(), 1)
    assert.deepEqual(events.filter(e => e === 'build-p2' || e === 'p2'), ['build-p2', 'p2'])
})

test('adapter forwards simulation signal to GraphQL and both balance readers still use 10000 ms', async t => {
    const timeout = t.mock.method(AbortSignal, 'timeout')
    const role = createRoleSuiGraphql('execution')
    const { signal } = new AbortController()
    let received: AbortSignal | undefined
    t.mock.method(role.client, 'simulateTransaction', async (options: { signal?: AbortSignal }) => {
        received = options.signal
        throw Error('mock simulation')
    })
    await assert.rejects(createSuiAdapter(false, { client: role.client }).simulateTransaction(Uint8Array.of(1), signal), /mock simulation/)
    assert.equal(received, signal)
    t.mock.method(globalThis, 'fetch', async () => Response.json({ data: { address: { balance: { totalBalance: '1' } } } }))
    for (const balance of [readBalance, role.readBalance]) assert.equal(await balance(owner, sui), 1n)
    assert.deepEqual(timeout.mock.calls.map(c => c.arguments[0]), [10000, 10000])
})

for (const scenario of ['queued', 'active', 'stop']) {
    test('stream releases limiter capacity on cancellation (' + scenario + ')', async t => {
        t.mock.timers.enable({ apis: ['setTimeout'] })
        const { deps, args } = fixture(t)
        const limiter = createPriorityLimiter({ serviceLimits: { aftermath: 1 } })
        let stop!: () => void, release!: () => void
        let executing = false, reads = 0, requests = 0
        let signal: AbortSignal | undefined
        const run = runCli(['--watch', '--stream-dispatch', '--max-ticks', '1', '--paths', '1', '--usd', '5', ...args], {
            limiter, registerSignals: fn => { stop = fn }, latency: false, log: () => {}, discoverTargets: async () => [first.target],
            publicClients: {
                ...deps.publicClients,
                fetchKucoinMidPrice: async () => {
                    if (executing) reads++
                    return 2
                },
                fetchAftermathQuote: async (_from, _to, amount, options) => {
                    if (executing && ++requests === 1 && scenario !== 'queued') {
                        signal = options?.signal
                        return new Promise<never>(() => {})
                    }
                    return { coinOutRaw: amount * 6n / 10n, protocols: ['Momentum'] }
                }
            },
            executePath1: (request, options) => {
                executing = true
                if (scenario === 'queued') {
                    const blocker = new Promise<void>(resolve => { release = resolve })
                    void limiter.run({ tier: 'execution', service: 'aftermath', kind: 'blocker' }, () => blocker)
                }
                return executePath1(request, { ...options, kucoin: deps.kucoin, preSignRetryDelayMs: 0 })
            }
        })
        await setImmediate()
        assert.equal(reads, 1)
        assert.equal(limiter.stats().queuedExec, scenario === 'queued' ? 1 : 0)
        if (scenario === 'stop') stop()
        else t.mock.timers.tick(5000)
        assert.equal(limiter.stats().queuedExec, 0)
        if (scenario === 'queued') release()
        else assert.equal(signal?.aborted, true)
        await run
        assert.equal(limiter.stats().activeExec, 0)
        assert.equal(reads, scenario === 'stop' ? 1 : 2)
        assert.equal(requests, scenario === 'active' ? 2 : 1)
    })
}

test('a fallback quote during swap construction shares the configured deadline', async t => {
    t.mock.timers.enable({ apis: ['setTimeout'] })
    const { deps, adapter } = fixture(t)
    const { build } = adapter
    let calls = 0, signal: AbortSignal | undefined
    const quote: typeof fetchAftermathQuote = async (from, to, _amount, options) => {
        if (++calls === 2) {
            signal = options?.signal
            return new Promise<never>(() => {})
        }
        return deps.publicClients.fetchAftermathQuote(from, to)
    }
    adapter.build = async (intent, fallback) => {
        if (intent.kind === 'swap') await fallback!(intent.coinIn, intent.coinOut, intent.amountRaw)
        return build(intent)
    }
    const run = executePath2(second, { ...deps, execQuoteTimeoutMs: 3200, preSignRetryDelayMs: 0,
        publicClients: { ...deps.publicClients, fetchAftermathQuote: quote } })
    await setImmediate()
    t.mock.timers.tick(3199)
    assert.equal(signal?.aborted, false)
    t.mock.timers.tick(1)
    assert.equal(signal?.aborted, true)
    assert.equal((await run).state, 'settled')
    assert.equal(calls, 4)
})

test('Path 2 resume leaves the planning read and both saved transfer simulations unchanged', async t => {
    const { deps, adapter, events } = fixture(t)
    const { build, signAndExecute } = adapter
    adapter.build = async intent => ({ ...await build(intent), digest: intent.kind === 'transfer' ? 'transfer' : 'p2' })
    adapter.signAndExecute = async bytes => {
        if (events.includes('build-transfer')) throw Error('unknown submission')
        return signAndExecute(bytes)
    }
    assert.equal((await executePath2(second, deps)).state, 'deposit_transfer_failed')
    adapter.signAndExecute = signAndExecute
    const simulations = t.mock.method(adapter, 'simulateTransaction')
    const quotes = t.mock.method(deps.publicClients, 'fetchAftermathQuote')
    const result = await executePath2(second, {
        ...deps, resumeDeposit: true, execQuoteTimeoutMs: 3100,
        readTx: async digest => digest !== 'p2' ? deps.readTx(digest) : {
            status: 'SUCCESS', gasMist: 1n, balanceChanges: [
                { owner, coinType: sui, amount: -1_000_000_001n },
                { owner, coinType: second.target.coinType, amount: 2_200_000n }
            ]
        }
    })
    assert.equal(result.state, 'settled', result.detail ?? result.reason)
    assert.deepEqual(quotes.mock.calls.map(c => c.arguments.length), [3])
    assert.deepEqual(simulations.mock.calls.map(c => c.arguments.length), [1, 1])
    assert.deepEqual(events.filter(e => e.startsWith('build-')), ['build-p2', 'build-transfer'])
})
