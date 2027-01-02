import type { KucoinPrivateClient } from '../src/cex/kucoinPrivateClient.ts'
import assert from 'node:assert/strict'
import test from 'node:test'
import { DEFAULT_KUCOIN_SUI_EXEC_CONFIG as defaults, executePath1, executePath2, loadRecords, verify,
} from '../src/execution/corridor/index.ts'
import { guardMarketBuy, PATH2_SUI_BUYBACK_SPIKE_CAP_BPS } from '../src/execution/corridor/unwindSlippage.ts'
import { fixture as engineFixture, request } from './engineFixture.ts'
import { withSuiReplenishMarket } from './suiLoopFixture.ts'
import { fixture as loopFixture, first, second } from './closedLoopFixture.ts'

type Placed = Parameters<KucoinPrivateClient['placeOrder']>[0]
const sells = (orders: Map<string, Placed>) => [...orders.values()].filter(x => x.side === 'sell')

test('SUI buy-back still requires full depth under the spike ceiling', async () => {
    const book = (asks: number[][]) => ({ fetchKucoinOrderbook: async () => ({ bids: [], asks }) })
    await assert.rejects(guardMarketBuy(10, 2, 200, book([])), /unwind_book_empty/)
    await assert.rejects(guardMarketBuy(10, 2, 200, book([[2.05, 100]])), /unwind_price_crash/)
    await assert.rejects(guardMarketBuy(10, 2, 200, book([[2, 1], [2.1, 100]])), /unwind_price_crash/)
})

test('Path 2 SUI buy-back tolerates normal ask spikes and blocks only empty books or extreme spikes', async t => {
    const book = (asks: number[][]) => ({ fetchKucoinOrderbook: async () => ({ bids: [], asks }) })
    const cap = PATH2_SUI_BUYBACK_SPIKE_CAP_BPS
    assert.equal(cap, 5000)
    for (const ask of [2.06, 2.3, 2.7, 3]) assert.equal(await guardMarketBuy(10, 2, cap, book([[ask, 100]])), ask)
    await assert.rejects(guardMarketBuy(10, 2, cap, book([])), /unwind_book_empty/)
    await assert.rejects(guardMarketBuy(10, 2, cap, book([[3.01, 100]])), /unwind_price_crash/)
    await assert.rejects(guardMarketBuy(10, 2, cap, book([[2.5, 1], [3.5, 100]])), /unwind_price_crash/)
    for (const [askAfter, settles] of [[2.3, true], [3.2, false]] as const) {
        let spiked = false
        const f = loopFixture(t, 1_100_000_000n, '1.1', 2)
        const api = f.deps.publicClients
        const source = api.fetchKucoinOrderbook
        api.fetchKucoinOrderbook = async (s?: string) => s === 'SUI-USDT' &&
            loadRecords(f.ledgerPath).some(r => r.state === 'kucoin_deposit_credited')
            ? (spiked = true, { bids: [[askAfter, 1e6]], asks: [[askAfter + 0.1, 1e6]] }) : source(s)
        const result = await executePath2({ ...second, returnSuiToCex: true }, f.deps)
        assert.ok(spiked)
        if (settles) assert.equal(result.state, 'settled', result.detail ?? result.reason)
        else assert.deepEqual([result.state, result.detail], ['manual_reconcile_required', 'unwind_price_crash'])
        assert.equal(f.events.includes('buy-sui'), settles)
    }
})

test('HF13 Path 1 SUI-USDT sell-back places one market sell after credit', async t => {
    const f = loopFixture(t, 3_056_950_444n, '3.05695044', 0.7)
    const result = await executePath1({ ...first, returnSuiToCex: true }, f.deps)
    assert.equal(result.state, 'settled', result.detail ?? result.reason)
    assert.deepEqual(sells(f.orders).map(x => [x.symbol, x.type, x.price]), [['SUI-USDT', 'market', undefined]])
})

test('HF13 Path 2 target sell places one market sell for the credited lots', async t => {
    const f = loopFixture(t, 1_100_000_000n, '1.1', 2)
    const result = await executePath2({ ...second, returnSuiToCex: true }, f.deps)
    assert.equal(result.state, 'settled', result.detail ?? result.reason)
    const placed = sells(f.orders)
    assert.deepEqual(placed.map(x => [x.symbol, x.type, x.timeInForce]), [['DEEP-USDT', 'market', undefined]])
})

for (const path of [1, 2] as const) {
    for (const [label, bids, canSell] of [
        ['empty book', [], false],
        ['no valid bid', [[0, 1], [1, 0], [-1, 1], [Infinity, 1], [1, NaN]], false],
        ['drop beyond 200 bps', [[path === 1 ? 0.679 : 1.94, 100000]], true],
        ['high impact', [[path === 1 ? 0.7 : 2, 0.01], [0.1, 10]], true],
        ['only one tiny bid', [[0.001, 0.00001]], true]
    ] as const) {
        test('post-credit Path ' + path + ' sell with ' + label, async t => {
            const f = loopFixture(t, path === 1 ? 3_056_950_444n : 1_100_000_000n, path === 1 ? '3.05695044' : '1.1', path === 1 ? 0.7 : 2)
            const api = f.deps.publicClients
            const book = api.fetchKucoinOrderbook
            const symbol = path === 1 ? 'SUI-USDT' : second.symbol + '-USDT'
            api.fetchKucoinOrderbook = async (s?: string) => s === symbol &&
                loadRecords(f.ledgerPath).some(r => r.state === 'kucoin_deposit_credited') ? { bids: bids.map(b => [...b]), asks: [] } : book(s)
            const run = path === 1 ? executePath1 : executePath2
            const result = await run({ ...(path === 1 ? first : second), returnSuiToCex: true }, f.deps)
            if (canSell) {
                assert.equal(result.state, 'settled', result.detail ?? result.reason)
                const placed = sells(f.orders)
                if (path === 2) {
                    assert.equal(placed.length, 1)
                    assert.equal(placed[0].type, 'limit')
                    assert.equal(placed[0].timeInForce, 'IOC')
                    assert.ok(Number(placed[0].price) > 0)
                    return
                }
                const count = label === 'high impact' ? 3 : 1
                assert.equal(f.events.filter(e => e === 'sell').length, count)
                assert.ok(placed.every(x => x.symbol === symbol && x.type === 'market' && !x.price))
                assert.equal(placed.reduce((sum, x) => sum + Number(x.size), 0).toFixed(6), '3.000000')
                return
            }
            assert.equal(result.state, 'manual_reconcile_required')
            assert.equal(result.detail, 'unwind_book_empty')
            assert.equal(sells(f.orders).length, 0)
            assert.equal(loadRecords(f.ledgerPath).at(-2)?.state, 'kucoin_sell_transfer_pending')
        })
    }
}

// HF14: the Path 2 entry gate prices the SUI buy-back with the KuCoin withdrawalMinFee read from SUI chain settings.
function priced(t: Parameters<typeof engineFixture>[0], bid: number) {
    const f = engineFixture(t, 2)
    const api = f.deps.publicClients!
    const book = api.fetchKucoinOrderbook!
    api.fetchKucoinOrderbook = async s => s === 'SUI-USDT' ? book(s) : { asks: [[0.01, 100000]], bids: [[bid, 100000]] }
    f.order.dealFunds = (2200 * bid).toFixed(8)
    return { ...f, api, plan: (fee: string) => verify(2, request, defaults, [], withSuiReplenishMarket(api, { withdrawFee: fee }))
        .catch((e: Error) => e) }
}

test('HF14 rejects a Path 2 trade profitable before the 0.5 SUI withdrawal fee and approves one still above minEdge', async t => {
    const thin = priced(t, 0.0095)
    const before = await thin.plan('0')
    assert.ok(!(before instanceof Error) && before.edge >= defaults.minEdgeBps, String(before instanceof Error ? before.message : before.edge))
    const after = await thin.plan('0.5')
    assert.ok(after instanceof Error && /edge_or_slippage edgeBps=-/.test(after.message), String(after))
    Object.assign(thin.api, withSuiReplenishMarket(thin.api, { withdrawFee: '0.5' }))
    await assert.rejects(executePath2(request, thin.deps), /edge_or_slippage/)
    assert.deepEqual(thin.events, [])

    const good = priced(t, 0.0099)
    const zero = await good.plan('0'), half = await good.plan('0.5')
    assert.ok(!(zero instanceof Error) && !(half instanceof Error))
    if (zero instanceof Error || half instanceof Error) return
    assert.ok(half.edge >= defaults.minEdgeBps)
    assert.equal(half.scanEdge, half.edge)
    // 0.5 SUI of the 10 SUI spent is exactly 500 bps of edge.
    assert.ok(Math.abs(zero.edge - half.edge - 500) < 1e-6, zero.edge + ' ' + half.edge)
    assert.equal(half.replenish?.withdrawFeeMist, 500_000_000n)
})

test('HF14 Path 2 closes SUI -> TOKEN -> USDT -> SUI buy-back -> withdrawal to sui-test-01 with exact SUI profit', async t => {
    const f = priced(t, 0.0099)
    Object.assign(f.api, withSuiReplenishMarket(f.api, { withdrawFee: '0.5' }))
    const withdrawals: Parameters<KucoinPrivateClient['submitWithdrawal']>[0][] = []
    const submit = f.kucoin.submitWithdrawal
    f.kucoin.submitWithdrawal = async x => { withdrawals.push(x); return submit(x) }
    const transfers: Parameters<KucoinPrivateClient['innerTransfer']>[0][] = []
    const move = f.kucoin.innerTransfer
    f.kucoin.innerTransfer = async x => { transfers.push(x); return move(x) }
    const placed: Placed[] = []
    const place = f.kucoin.placeOrder
    f.kucoin.placeOrder = async x => { placed.push(x); return place(x) }
    const result = await executePath2(request, f.deps)
    assert.equal(result.state, 'settled', result.detail ?? result.reason)
    assert.deepEqual(placed.map(x => [x.symbol, x.side, x.type]), [
        [request.symbol + '-USDT', 'sell', 'market'], ['SUI-USDT', 'buy', 'market']
    ])
    assert.ok(transfers.some(x => x.currency === 'SUI' && x.from === 'trade' && x.to === 'main'))
    assert.equal(withdrawals.length, 1)
    assert.deepEqual([withdrawals[0].currency, withdrawals[0].chain, withdrawals[0].address],
        ['SUI', 'sui', defaults.whitelistedSuiAddress])
    const rows = loadRecords(f.ledgerPath)
    const states = rows.map(r => r.state)
    assert.deepEqual(states.slice(states.indexOf('kucoin_sui_buy_submitted')), ['kucoin_sui_buy_submitted', 'kucoin_order_placed',
        'kucoin_sui_bought', 'kucoin_sui_transfer_pending', 'withdrawal_submitted', 'withdrawal_confirmed_onchain', 'settled'])
    assert.equal(states.at(-1), 'settled')
    const submitted = rows.find(r => r.state === 'withdrawal_submitted')!
    assert.ok(submitted.reference?.includes('withdraw'))
    assert.ok(rows.indexOf(submitted) < rows.findIndex(r => r.state === 'withdrawal_confirmed_onchain'))
    // The shared engine fixture credits the withdrawn SUI without deducting the fee, so the SUI -> SUI delta is
    // withdrawn SUI minus the 10 SUI spent and the 1 mist swap gas and 1 mist transfer gas; the 0.5 SUI fee is priced by the entry gate above.
    const withdrawnMist = BigInt(Math.round(Number(withdrawals[0].amount) * 1e9))
    assert.equal(withdrawnMist, 10_880_000_000n)
    assert.equal(result.suiDeltaRaw, String(withdrawnMist - 10_000_000_000n - 2n))
    assert.ok(Math.abs(result.realizedUsd! - Number(withdrawnMist - 10_000_000_000n - 2n) * 2 / 1e9) < 1e-12)
})

test('HF14 withdrawal failure after the SUI buy-back fails closed to manual reconciliation', async t => {
    const f = priced(t, 0.0099)
    Object.assign(f.api, withSuiReplenishMarket(f.api, { withdrawFee: '0.5' }))
    const submit = f.kucoin.submitWithdrawal
    f.kucoin.submitWithdrawal = async x => { if (x.currency === 'SUI') throw Error('withdrawal_failed'); return submit(x) }
    const result = await executePath2(request, f.deps)
    assert.equal(result.state, 'manual_reconcile_required')
    assert.equal(result.detail, 'withdrawal_failed')
    assert.ok(!loadRecords(f.ledgerPath).some(r => r.state === 'settled'))
})

test('HF14 SUI buy-back failure fails closed without any SUI withdrawal', async t => {
    const f = priced(t, 0.0099)
    Object.assign(f.api, withSuiReplenishMarket(f.api, { withdrawFee: '0.5' }))
    const place = f.kucoin.placeOrder
    f.kucoin.placeOrder = async x => { if (x.symbol === 'SUI-USDT' && x.side === 'buy') throw Error('buy_sui_failed'); return place(x) }
    const result = await executePath2(request, f.deps)
    assert.equal(result.state, 'manual_reconcile_required')
    assert.ok(!f.events.includes('withdraw-sui'))
})
