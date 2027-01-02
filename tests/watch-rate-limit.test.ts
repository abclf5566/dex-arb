import { withTempDir } from './tempDir.ts'
import test, { type TestContext } from 'node:test'
import { mockWallets } from './walletFixture.ts'
import { primary } from '../src/core/corridors.ts'
import { readFileSync } from 'node:fs'
import { readTxReceipt } from '../src/execution/corridor/suiSwapAdapter.ts'
import assert from 'node:assert/strict'
import { runWatchLoop, type WatchDeps, type WatchOptions } from '../src/execution/corridor/index.ts'
import { scan } from '../src/execution/corridor/watchScanner.ts'
import * as clients from '../src/strategies/kucoin-sui-arb/clients.ts'
import { KUCOIN_SUI_TARGETS, SUI_TOKEN } from '../src/strategies/kucoin-sui-arb/tokens.ts'

const targets = KUCOIN_SUI_TARGETS.filter(t => !['SUI', 'USDC'].includes(t.symbol)).slice(0, 6)
const chain = { chainId: 'sui', isDepositEnabled: true, isWithdrawEnabled: true, withdrawalMinFee: '1', withdrawalMinSize: '2' }
const record = { tradeId: 'test', symbol: 'X', usd: 10, dryRun: true, at: Date.now(), state: 'planned' as const }

function fixture(t: TestContext) {
    mockWallets(t, [{ walletId: primary.wallet, enabled: true, chain: 'sui', publicAddress: '0x1' }])
    const logs: string[] = [], counts = { book: 0, meta: 0, mid: 0 }
    const o: WatchOptions = { ledgerPath: withTempDir('watch-rl-') + '/ledger', maxTicks: 4, paths: [1], usd: 100,
        minEdgeBps: 50, maxSlippageBps: 50, live: false, disableCircuitBreaker: true, cooldownSec: 0 }
    const d: WatchDeps = {
        latency: false,
        discoverTargets: async () => targets,
        publicClients: {
            fetchKucoinCurrencySui: async s => {
                counts.meta++
                return { ...chain, contractAddress: s === 'SUI' ? SUI_TOKEN.coinType : targets.find(t => t.symbol === s)!.coinType }
            },
            fetchKucoinSymbol: async () => { counts.meta++; return { enableTrading: true, feeCategory: 1, baseIncrement: '0.000001' } },
            fetchKucoinOrderbook: async () => { counts.book++; return { asks: [[1, 10000]], bids: [[1, 10000]] } },
            fetchKucoinMidPrice: async () => { counts.mid++; return 1 },
            fetchAftermathQuote: async input => ({ protocols: ['Cetus'], coinOutRaw: (input === SUI_TOKEN.coinType ? 130n : 120n) * 1000000000n })
        },
        executePath1: async () => ({ ...record, path: 1 }),
        executePath2: async () => ({ ...record, path: 2 }),
        sleep: async () => {}, log: s => logs.push(s)
    }
    return { o, d, logs, counts }
}

test('watch stream dispatch passes the receipt reader alongside the execution balance reader', async t => {
    const { o, d } = fixture(t)
    const calls: Parameters<NonNullable<WatchDeps['executePath2']>>[1][] = []
    d.executePath2 = async (_, deps) => {
        calls.push(deps)
        return { ...record, path: 2 }
    }
    await runWatchLoop({ ...o, paths: [2], maxTicks: 1 }, d)
    assert.ok(calls.length > 0)
    for (const deps of calls) {
        assert.equal(typeof deps?.balance, 'function')
        assert.equal(deps?.readTx, readTxReceipt)
    }
})

test('in-watch closed loops pass the receipt reader alongside the execution balance reader', () => {
    const watch = readFileSync(new URL('../src/execution/corridor/watch.ts', import.meta.url), 'utf8')
    const deps = readFileSync(new URL('../src/execution/corridor/watchStream.ts', import.meta.url), 'utf8')
    assert.match(watch, /runClosedLoopTest\(req\.argv,\s*\{\s*\.\.\.execution\(\)/)
    assert.match(deps, /runCorridorTrade\(path, request, execution\(\)\)/)
    assert.match(deps, /balance:\s*execGql\.readBalance\b/)
    assert.match(deps, /readTx:\s*readTxReceipt\b/)
})

test('watch defers KuCoin scans while the only path has an active trade and keeps heartbeats', async t => {
    const { o, d, logs, counts } = fixture(t)
    let release!: () => void
    const held = new Promise<void>(resolve => { release = resolve })
    let started = 0
    let firstId: string | undefined
    d.executePath1 = async request => {
        firstId ??= request.tradeId
        started++
        await held
        return { ...record, path: 1 }
    }
    let sleeps = 0
    d.sleep = async () => {
        if (++sleeps === 3) { release(); await new Promise(resolve => setImmediate(resolve)) }
    }
    await runWatchLoop({ ...o, maxTicks: 5 }, d)
    const events = logs.map(s => JSON.parse(s))
    const deferred = events.filter(e => e.event === 'scan_deferred_active_trade')
    assert.ok(started >= 1)
    assert.ok(deferred.length >= 2, JSON.stringify(events.map(e => e.event)))
    assert.ok(deferred.every(e => e.activeSlots === 1))
    assert.ok(firstId)
    assert.ok(deferred.every(e => e.busyReason === 'coordinator_venue_busy'))
    assert.equal(deferred[0].activeTradeId, firstId)
    // One scan on tick 1 (dispatch), deferred ticks make no KuCoin calls, and scanning resumes after the trade settles.
    assert.equal(counts.book, targets.length * 3)
    const beats = events.filter(e => e.event === 'watch_tick')
    assert.equal(beats.length, 5)
    assert.deepEqual(beats.map(e => e.scanned), [targets.length, 0, 0, targets.length, targets.length])
})

test('idle scans of both paths share one SUI buy-back book per tick', async t => {
    const { o, d, logs, counts } = fixture(t)
    d.publicClients!.fetchAftermathQuote = async () => ({ protocols: ['Cetus'], coinOutRaw: 90n * 1000000000n })
    await runWatchLoop({ ...o, paths: [1, 2], minEdgeBps: 5000, maxTicks: 3 }, d)
    assert.doesNotMatch(logs.join(''), /scan_deferred_active_trade/)
    // Each scan also reads the SUI-USDT ask book once for the Path 2 SUI buy-back leg.
    assert.equal(counts.book, targets.length * 3 + 3)
})

test('scanner bounds simultaneous KuCoin requests to its concurrency', async () => {
    let running = 0, peak = 0
    const track = async <T>(value: T) => {
        peak = Math.max(peak, ++running)
        await new Promise(resolve => setTimeout(resolve, 1))
        running--
        return value
    }
    const api = {
        ...clients,
        fetchKucoinCurrencySui: (s: string) => track({ ...chain, contractAddress: targets.find(t => t.symbol === s)!.coinType }),
        fetchKucoinSymbol: () => track({ enableTrading: true, feeCategory: 1, baseIncrement: '0.000001' }),
        fetchKucoinOrderbook: () => track({ asks: [[1, 10000]], bids: [[1, 10000]] }),
        fetchKucoinMidPrice: () => track(1),
        fetchAftermathQuote: async () => ({ protocols: ['Cetus'], coinOutRaw: 1n })
    }
    await scan(targets, [1, 2], 100, 50, api as unknown as typeof clients, new AbortController().signal, new Map(), 2)
    assert.ok(peak <= 2, 'peak=' + peak)
    assert.equal(running, 0)
})
