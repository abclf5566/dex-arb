import assert from 'node:assert/strict'
import test from 'node:test'
import { gate } from '../src/cex/gate.ts'
import { OrderNotFoundError, ExchangeError } from '../src/cex/errors.ts'
import { gateMarkets, type GateCall } from '../src/cex/gateApi.ts'
import { orderRules } from '../src/cex/baseExchange.ts'
import { corridorFor } from '../src/adapters/index.ts'
import { submitSuiReplenishment, marketBuyReceived, type ReplenishContext } from '../src/execution/kucoin-sui/path2Replenish.ts'
import { baseLot, raw } from '../src/execution/kucoin-sui/amounts.ts'
import type { ExchangePort, OrderRequest } from '../src/core/ports.ts'
import { owner } from './closedLoopFixture.ts'

// Gate SUI_USDT mainnet metadata: precision 4 (quote), amount_precision 1 (base).
const suiPair = (precision: number, amount_precision = 1) => ({ id: 'SUI_USDT', min_quote_amount: '3', min_base_amount: '0.1',
    precision, amount_precision, trade_status: 'tradable', fee: '0.2' })

function gateCall(precision: number, sent: OrderRequest[] = []) {
    let text = ''
    return (async (path: string, _q: unknown, _p: boolean, body?: OrderRequest) => {
        if (path === '/spot/currency_pairs/SUI_USDT') return suiPair(precision)
        if (path === '/wallet/fee') return { taker_fee: '0.0015' }
        if (path === '/spot/orders' && body) { sent.push(body); text = body.clientOid; return { id: '1188771277465' } }
        if (path.startsWith('/spot/orders/t-') && !sent.length)
            throw new OrderNotFoundError(new ExchangeError('gate', 404, 'ORDER_NOT_FOUND', ''))
        if (path === '/spot/orders/1188771277465' || path.startsWith('/spot/orders/t-')) return { id: '1188771277465', text, currency_pair: 'SUI_USDT', status: 'closed',
            type: 'market', side: 'buy', amount: sent[0]!.funds, time_in_force: 'ioc', filled_amount: '7.8',
            filled_total: '4.45692', fee: '0.0078', fee_currency: 'SUI' }
        throw Error('unexpected ' + path)
    }) as GateCall
}

test('gateMarkets derives quoteIncrement from pair precision (10^-precision)', async () => {
    for (const [precision, expected] of [[4, '0.0001'], [2, '0.01'], [0, '1'], [6, '0.000001']] as const) {
        const market = await gateMarkets(gateCall(precision), false).market('SUI-USDT')
        assert.equal(market.quoteIncrement, expected)
        assert.equal(market.priceIncrement, expected)
        assert.equal(market.baseIncrement, '0.1')
    }
})

test('Gate prepare snaps market-buy funds 4.49713836 down to 4.4971 on a precision 4 market', async () => {
    const api = gateMarkets(gateCall(4), false)
    const { prepare } = orderRules(api.market, false)
    const { snapped } = await prepare({ clientOid: 'x', symbol: 'SUI-USDT', side: 'buy', type: 'market', funds: '4.49713836' })
    assert.equal(snapped.funds, '4.4971')
})

test('Gate placeOrder sends pre-snapped 4.4971 and fails closed on unsnapped 4.49713836', async () => {
    const sent: OrderRequest[] = []
    const k = gate(corridorFor('gate'), { live: false, owner, proxyUrl: 'direct' }, gateCall(4, sent))
    await k.market('SUI-USDT')
    await k.placeOrder({ clientOid: 'buy', symbol: 'SUI-USDT', side: 'buy', type: 'market', funds: '4.4971' })
    assert.equal(sent.length, 1)
    assert.equal(sent[0]!.funds, '4.4971')
    await assert.rejects(k.placeOrder({ clientOid: 'buy2', symbol: 'SUI-USDT', side: 'buy', type: 'market',
        funds: '4.49713836' }), /gate_rules_changed/)
    assert.equal(sent.length, 1)
})

test('Path 2 submitSuiReplenishment snaps net 4.49713836 USDT to Gate precision and passes strict fill check', async () => {
    const sent: OrderRequest[] = []
    const call = gateCall(4, sent)
    const k = gate(corridorFor('gate'), { live: false, owner, proxyUrl: 'direct' }, call)
    const rules = await k.market('SUI-USDT')
    const withdrawals: string[] = []
    const port = { ...k, singleAccount: true,
        innerTransfer: async () => ({ orderId: 'x' }),
        listWithdrawals: async () => ({ items: [] }),
        submitWithdrawal: async (x: { amount: string }) => { withdrawals.push(x.amount); return { withdrawalId: 'w1' } },
    } as unknown as ExchangePort
    const native = { chainId: 'sui', isWithdrawEnabled: true, withdrawalMinFee: '0.02', withdrawalMinSize: '1' }
    const ctx = {
        orders: { k: port, id: 'cl2-5306ef09326734d62a45', usd: 4.5, poll: async (read: () => Promise<unknown>) => read(),
            assertCanCommit: () => {}, markPending: () => {}, record: () => {} },
        k: port,
        market: { asks: [['0.57', '1000']], entryAsk: 0.57, takerFeeBps: 20, minFunds: 3, lot: 100_000_000n,
            quoteIncrement: baseLot(rules.quoteIncrement, 18), withdrawFeeMist: 20_000_000n, withdrawMinMist: 1_000_000_000n,
            withdrawUnit: 10_000_000n },
        owner, overlap: () => false, unwindBps: 200,
        publicClients: { fetchKucoinCurrencySui: async () => native,
            fetchKucoinOrderbook: async () => ({ asks: [['0.57', '1000']], bids: [['0.569', '1000']] }) },
        move: async () => undefined,
        balance: async () => 0n,
        start: Date.now(), assertLock: () => {}, poll: async (read: () => Promise<unknown>) => read(), record: () => {},
    } as unknown as ReplenishContext
    const result = await submitSuiReplenishment(ctx, raw('4.49713836', 18))
    assert.equal(sent.length, 1)
    assert.equal(sent[0]!.funds, '4.4971')
    assert.equal(result.withdrawalId, 'w1')
    assert.equal(withdrawals.length, 1)
    // Gate echoes the truncated quote amount; the strict comparison must accept it without relaxing path2Replenish.
    const fill = { funds: '4.4971', dealFunds: '4.45692', dealSize: '7.8', fee: '0.0078', feeCurrency: 'SUI' }
    assert.equal(marketBuyReceived(fill as never, sent[0]!.funds!), 7_792_200_000n)
    assert.throws(() => marketBuyReceived(fill as never, '4.49713836'), /buy_fill_mismatch/)
})
