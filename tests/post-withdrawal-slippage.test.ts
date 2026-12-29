import assert from 'node:assert/strict'
import test, { type TestContext } from 'node:test'
import { DEFAULT_KUCOIN_SUI_EXEC_CONFIG as defaults, executePath1, executePath2, loadRecords, verify,
    type Dependencies, type Swap } from '../src/execution/kucoin-sui/index.ts'
import { POST_WITHDRAWAL_UNWIND_SLIPPAGE_CAP_BPS, unwindFloor, unwindSwap } from '../src/execution/kucoin-sui/unwindSlippage.ts'
import { fixture, first, second, sui, address, owner } from './closedLoopFixture.ts'

const entryOut = 3_056_950_444n
const planAmount = 1_998_000_000n
const atomic = { ...first, atomicDepositPtb: true }
const drift = (bps: number) => entryOut * BigInt(10000 - bps) / 10000n
const route = (out: bigint) => ({ coinOut: { amount: out + 'n' }, tag: 'fresh-' + out })

// Path 1 fixture whose Aftermath quote turns into a drifted fresh quote once the withdrawal lands on Sui.
function setup(t: TestContext, driftBps: number, sellBidAfterCredit?: number) {
    const f = fixture(t, entryOut, '3.05695044', 0.7)
    const api = f.deps.publicClients
    const quote = api.fetchAftermathQuote
    let freshCalls = 0
    api.fetchAftermathQuote = (async (...args: [string, string, bigint]) => {
        if (args[1] !== sui || !f.events.includes('withdraw')) return (quote as (...a: unknown[]) => ReturnType<typeof quote>)(...args)
        freshCalls++
        const out = drift(driftBps) * args[2] / planAmount
        return { coinOutRaw: out, protocols: ['Cetus'], completeRoute: route(out) }
    }) as unknown as typeof api.fetchAftermathQuote
    const book = api.fetchKucoinOrderbook
    api.fetchKucoinOrderbook = async (s?: string) => s === 'SUI-USDT' && sellBidAfterCredit !== undefined &&
        loadRecords(f.ledgerPath).some(r => r.state === 'kucoin_deposit_credited')
        ? { bids: [[sellBidAfterCredit, 100]], asks: [[sellBidAfterCredit + 0.01, 100]] } : book(s)
    // Mirror suiPtbBuilder.trade(): the route quote must cover minOutRaw, and the simulated output follows the fresh quote.
    const build = f.adapter.build
    const intents: Swap[] = []
    f.adapter.build = async i => {
        intents.push(i)
        const out = BigInt(String((i.completeRoute as { coinOut?: { amount?: string } })?.coinOut?.amount ?? entryOut).replace(/n$/, ''))
        if (i.kind === 'swap' && out < i.minOutRaw) throw Error('slippage_exceeded')
        return build(i)
    }
    const driftOutput = (e: Awaited<ReturnType<typeof f.adapter.simulateTransaction>>) => {
        const i = intents.at(-1)!
        const rt = i.completeRoute as { tag?: string } | undefined
        if (i.kind !== 'swap' || !rt?.tag) return e
        const out = BigInt(rt.tag.slice(6))
        return { ...e, balanceChanges: e.balanceChanges.map(c => c.coinType === sui && c.owner === i.recipient && c.amount > 0n ? { ...c, amount: out } : c) }
    }
    const simulate = f.adapter.simulateTransaction
    f.adapter.simulateTransaction = async b => driftOutput(await simulate(b))
    const sign = f.adapter.signAndExecute
    f.adapter.signAndExecute = async b => driftOutput(await sign(b))
    const deposits = f.kucoin.listDeposits
    f.kucoin.listDeposits = async c => {
        const list = await deposits(c)
        const last = intents.filter(i => i.kind === 'swap').at(-1)?.completeRoute as { tag?: string } | undefined
        if (c !== 'SUI' || !last?.tag) return list
        const credit = (BigInt(last.tag.slice(6)) / 10n * 10n)
        return { items: list.items.map(x => ({ ...x, amount: (Number(credit) / 1e9).toFixed(8) })) }
    }
    const sells = () => [...f.orders.values()].filter(x => x.side === 'sell')
    return { ...f, intents, sells, freshCalls: () => freshCalls }
}

test('pre-entry Path 1 below minEdgeBps is still rejected before any funding', async t => {
    const f = fixture(t, entryOut, '3.05695044', 0.62)
    const plan = await verify(1, atomic, { ...defaults, liveTradingEnabled: true }, [], f.deps.publicClients).catch(e => e)
    const result = await executePath1(atomic, f.deps).catch(e => e)
    assert.ok(plan instanceof Error || plan.edge < defaults.minEdgeBps)
    assert.match(String(result), /edge_or_slippage/)
    assert.deepEqual(f.events, [])
})

for (const bps of [60, 100, 150, 195]) {
    test('Path 1 post-withdrawal drift of ' + bps + ' bps completes with a fresh route and relaxed unwind floor', async t => {
        const f = setup(t, bps)
        const result = await executePath1(atomic, f.deps)
        assert.equal(result.state, 'settled', result.detail ?? result.reason)
        assert.equal(f.freshCalls(), 1)
        const swap = f.intents.find(i => i.kind === 'swap')!
        assert.equal((swap.completeRoute as { tag?: string }).tag, 'fresh-' + drift(bps) * swap.amountRaw / planAmount)
        assert.ok(swap.minOutRaw <= drift(bps))
        const floor = unwindFloor({ amount: planAmount, minimumOutputRaw: 0n, quote: { coinOutRaw: entryOut } }, swap.amountRaw, 5000)
        assert.ok(swap.minOutRaw >= floor && swap.minOutRaw < entryOut * swap.amountRaw / planAmount)
        assert.equal(swap.recipient, owner)
        const sent = f.intents.find(i => i.kind === 'transfer')!
        assert.deepEqual([sent.coinIn, sent.recipient], [sui, address])
    })
}

for (const bps of [250, 350, 500, 1500, 3500, 4900]) {
    test('Path 1 post-withdrawal drop of ' + bps + ' bps exits at market with a fresh-quote MEV buffer', async t => {
        const f = setup(t, bps)
        const result = await executePath1(atomic, f.deps)
        assert.equal(result.state, 'settled', result.detail ?? result.reason)
        const swap = f.intents.find(i => i.kind === 'swap')!
        const freshOut = drift(bps) * swap.amountRaw / planAmount
        assert.equal((swap.completeRoute as { tag?: string }).tag, 'fresh-' + freshOut)
        // minOut stays within the entry DEX buffer (<= 200 bps) below the fresh quote, never widened toward the 50% floor.
        assert.ok(swap.minOutRaw < freshOut && swap.minOutRaw >= freshOut * 9800n / 10000n, String(swap.minOutRaw))
    })
}

for (const bps of [5100, 5500, 9000]) {
    test('Path 1 post-withdrawal collapse of ' + bps + ' bps still fails closed', async t => {
        const f = setup(t, bps)
        const result = await executePath1(atomic, f.deps)
        assert.equal(result.state, 'manual_reconcile_required')
        assert.match(result.detail ?? '', /^unwind_exit_exhausted soldRaw=0 remainingRaw=\d+ suiReceivedRaw=0$/)
        assert.ok(!f.events.includes('p1'))
    })
}

test('configured unwind tolerance is bounded by the 5000 bps empty-pool cap', async t => {
    const f = setup(t, 150)
    const deps: Dependencies = { ...f.deps, config: { ...f.deps.config, unwindSlippageBps: 100 } }
    const result = await executePath1(atomic, deps)
    assert.equal(result.state, 'manual_reconcile_required')
    assert.match(result.detail ?? '', /^unwind_exit_exhausted soldRaw=0 remainingRaw=\d+ suiReceivedRaw=0$/)
    const g = setup(t, 0)
    await assert.rejects(executePath1({ ...atomic, tradeId: 'bad' }, { ...g.deps, config: { ...g.deps.config, unwindSlippageBps: 5001 } }),
        /invalid_limits/)
})

for (const [label, bid] of [['1 tick', 0.6999], ['5 ticks', 0.6995], ['50 bps', 0.6965], ['100 bps', 0.693]] as const) {
    test('Path 1 SUI-USDT sell-back after ' + label + ' drift fills with a market sell', async t => {
        const f = setup(t, 0, bid)
        const result = await executePath1(atomic, f.deps)
        assert.equal(result.state, 'settled', result.detail ?? result.reason)
        const sell = f.sells().find(x => x.symbol === 'SUI-USDT')!
        assert.deepEqual([sell.type, sell.price, sell.timeInForce], ['market', undefined, undefined])
    })
}

test('Path 1 SUI-USDT sell-back uses a market sell while the fresh bid stays above the planned limit', async t => {
    const f = setup(t, 0)
    assert.equal((await executePath1(atomic, f.deps)).state, 'settled')
    const sell = f.sells().find(x => x.symbol === 'SUI-USDT')!
    assert.deepEqual([sell.type, sell.price], ['market', undefined])
})

for (const mode of ['partial', 'unknown'] as const) {
    test('Path 2 thin book: ' + mode + ' sale stops before SUI buy-back and is never resubmitted', async t => {
        const f = fixture(t)
        const api = f.deps.publicClients
        const book = api.fetchKucoinOrderbook
        api.fetchKucoinOrderbook = async symbol => symbol === 'DEEP-USDT' &&
            loadRecords(f.ledgerPath).some(r => r.state === 'kucoin_deposit_credited')
            ? { bids: [[0.2, 0.5]], asks: [] } : book(symbol)
        const { placeOrder, getOrder } = f.kucoin
        let attempts = 0
        f.kucoin.placeOrder = async order => {
            attempts++
            const ack = await placeOrder(order)
            if (mode === 'unknown') throw Error('lost_sell_response')
            return ack
        }
        f.kucoin.getOrder = async id => ({ ...await getOrder(id), dealSize: '0.25', dealFunds: '0.05' })
        const request = { ...second, atomicDepositPtb: true }
        const result = await executePath2(request, f.deps)
        assert.equal(result.state, 'manual_reconcile_required')
        if (mode === 'partial') {
            // Partial fills are kept and the remainder is resold with fresh clientOids, bounded; exhaustion records the remainder.
            assert.match(result.detail ?? '', /^sell_incomplete remainingRaw=700000 remaining=0.7 proceedsRaw=\d+ netUsdt=/)
            assert.equal(result.remainingSize, '0.7')
            assert.equal(result.netUsdt, '0.288')
            assert.ok(result.realizedUsd! > -request.usd, String(result.realizedUsd))
            assert.ok(attempts > 1 && attempts <= 6, String(attempts))
        } else {
            assert.equal(result.detail, 'lost_sell_response')
            assert.equal(attempts, 1)
        }
        assert.ok(!f.events.includes('buy-sui') && !f.events.includes('withdraw-sui'))
        await assert.rejects(executePath2(request, f.deps), /manual_reconcile_required|duplicate_or_inflight/)
    })
}

test('Path 1 books actual proceeds after a 50% drop, not the entry or estimated bid', async t => {
    const f = fixture(t, entryOut, '3.05695044', 0.7)
    const api = f.deps.publicClients
    const book = api.fetchKucoinOrderbook
    api.fetchKucoinOrderbook = async symbol => symbol === 'SUI-USDT' &&
        loadRecords(f.ledgerPath).some(r => r.state === 'kucoin_deposit_credited')
        ? { bids: [[0.36, 100]], asks: [[0.37, 100]] } : book(symbol)
    const deps: Dependencies = { ...f.deps, sharedWallet: true }
    const get = f.kucoin.getOrder
    f.kucoin.getOrder = async id => {
        const fill = await get(id)
        return fill.side === 'sell' ? { ...fill, dealFunds: '1.05' } : fill
    }
    const result = await executePath1(atomic, deps)
    assert.equal(result.state, 'settled', result.detail ?? result.reason)
    assert.equal(f.orders.get('first-sell')?.size, '3')
    const dust = 3_056_950_440n - 3_000_000_000n
    const expected = (1.05 - 0.002) - (1.9 + 0.002) + Number(dust - 2n) * 2 / 1e9
    assert.ok(Math.abs(result.realizedUsd! - expected) < 1e-12, String(result.realizedUsd) + ' vs ' + expected)
})

test('Path 2 post-deposit token sell fills with a market sell on a moderate fresh bid drop', async t => {
    const f = fixture(t, 1_100_000_000n, '1.1', 2)
    const api = f.deps.publicClients
    const book = api.fetchKucoinOrderbook
    api.fetchKucoinOrderbook = async (s?: string) => s === second.symbol + '-USDT' &&
        loadRecords(f.ledgerPath).some(r => r.state === 'kucoin_deposit_credited') ? { bids: [[1.995, 100000]], asks: [[2.01, 100000]] }
        : book(s)
    const result = await executePath2({ ...second, atomicDepositPtb: true }, f.deps)
    assert.equal(result.state, 'settled', result.detail ?? result.reason)
    const sell = [...f.orders.values()].find(x => x.side === 'sell')!
    assert.deepEqual([sell.type, sell.price], ['market', undefined])
})

test('unwind floor and fresh-route minimum follow the specified bounds', async () => {
    const plan = { amount: 1000n, minimumOutputRaw: 10n, quote: { coinOutRaw: 1_000_000n }, coinIn: 'a', coinOut: sui, dexSlippageBps: 20 }
    assert.equal(unwindFloor(plan, 1000n, 200), 980_000n)
    assert.equal(unwindFloor({ ...plan, minimumOutputRaw: 990_000n }, 1000n, 200), 990_000n)
    assert.equal(unwindFloor(plan, 500n, 200), 490_000n)
    const fresh = (out: bigint) => ({ fetchAftermathQuote: async () => ({ coinOutRaw: out, protocols: [], completeRoute: route(out) }) })
    const ok = await unwindSwap(plan, 1000n, 200, fresh(990_000n))
    assert.equal(ok.minOutRaw, 988_020n)
    // An unchanged fresh quote keeps the entry DEX buffer (20 bps) below itself.
    assert.equal((await unwindSwap(plan, 1000n, 200, fresh(1_000_000n))).minOutRaw, 998_000n)
    assert.equal((await unwindSwap(plan, 1000n, 200, fresh(985_000n))).minOutRaw, 983_030n)
    await assert.rejects(unwindSwap(plan, 1000n, 200, fresh(979_999n)), /slippage_exceeded/)
})

test('Path 1 unwind logs the fresh quote, floor and entry slippage on proceed and on slippage_exceeded', async t => {
    const plan = { amount: 1000n, minimumOutputRaw: 10n, quote: { coinOutRaw: 1_000_000n }, coinIn: 'a', coinOut: sui, dexSlippageBps: 20 }
    const fresh = (out: bigint) => ({ fetchAftermathQuote: async () => ({ coinOutRaw: out, protocols: [], completeRoute: route(out) }) })
    const lines: string[] = []
    t.mock.method(console, 'error', (line: string) => { lines.push(line) })
    assert.equal(POST_WITHDRAWAL_UNWIND_SLIPPAGE_CAP_BPS, 5000)
    for (const [drop, out] of [[500, 950_000n], [1500, 850_000n], [3500, 650_000n]] as const) {
        const swap = await unwindSwap(plan, 1000n, 5000, fresh(out))
        assert.equal(swap.minOutRaw, out * 9980n / 10000n)
        const log = JSON.parse(lines.at(-1)!)
        assert.equal(log.event, 'unwind_swap_quote')
        assert.deepEqual([log.outcome, log.inputRaw, log.freshCoinOutRaw, log.expectedOutRaw, log.floorRaw, log.minOutRaw],
            ['proceed', '1000', String(out), '1000000', '500000', String(swap.minOutRaw)])
        assert.deepEqual([log.entrySlippageBps, log.capBps], [drop, 5000])
    }
    const better = await unwindSwap(plan, 1000n, 5000, fresh(1_010_000n))
    assert.equal(better.minOutRaw, 1_007_980n)
    assert.equal(JSON.parse(lines.at(-1)!).entrySlippageBps, -100)
    await assert.rejects(unwindSwap(plan, 1000n, 5000, fresh(450_000n)), /slippage_exceeded/)
    const failed = JSON.parse(lines.at(-1)!)
    assert.deepEqual([failed.outcome, failed.freshCoinOutRaw, failed.floorRaw, failed.inputRaw, failed.entrySlippageBps],
        ['slippage_exceeded', '450000', '500000', '1000', 5500])
    assert.equal(lines.length, 5)
    assert.ok(lines.every(line => !/secret|private|key|mnemonic/i.test(line)))
})
