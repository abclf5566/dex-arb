import assert from 'node:assert/strict'
import test, { type TestContext } from 'node:test'
import { fixture, sui } from './closedLoopFixture.ts'
import { appendTransition, DEFAULT_KUCOIN_SUI_EXEC_CONFIG, executePath2, loadRecords, verify, type Effects } from '../src/execution/corridor/index.ts'
import { decimal } from '../src/execution/corridor/amounts.ts'
import type { TxReceipt } from '../src/execution/corridor/suiChecks.ts'
import { sellCreditedDetailed, SellIncompleteError, type OrderContext } from '../src/cex/orders.ts'
import type { ExchangePort, Order, OrderRequest } from '../src/core/ports.ts'

const target = {
    symbol: 'ALKIMI', kucoinCurrency: 'ALKIMI', kucoinSymbol: 'ALKIMI-USDT', decimals: 9,
    coinType: '0x1a8f4bc33f8ef7fbc851f156857aa65d397a6a6fd27a7ac2ca717b51f2fd9489::alkimi::ALKIMI'
}
const trade = { tradeId: '3cc47444', symbol: target.symbol, target, usd: 50, dryRun: false }
const receivedRaw = 280113632498161n
const credit = decimal(receivedRaw, 9)
const planned = 0.0001946, depressed = 0.000159, recovered = 0.00022

async function setup(t: TestContext, partial = 0) {
    const { deps, kucoin, adapter, ledgerPath, events } = fixture(t)
    const rows = () => loadRecords(ledgerPath)
    const chain = new Map<string, TxReceipt>()
    const { build, simulateTransaction, signAndExecute } = adapter
    adapter.build = async intent => ({ ...await build(intent), digest: intent.kind === 'transfer' ? 'transfer' : 'p2' })
    function actualOutput(e: Effects) {
        if (e.digest === 'p2') e.balanceChanges.find(c => c.coinType === target.coinType)!.amount = receivedRaw
        return e
    }
    adapter.simulateTransaction = async bytes => actualOutput(await simulateTransaction(bytes))
    adapter.signAndExecute = async bytes => {
        const e = actualOutput(await signAndExecute(bytes))
        chain.set(e.digest!, { status: 'SUCCESS', balanceChanges: e.balanceChanges, gasMist: e.gasEffects.netRaw })
        return e
    }
    const { getAccounts, listDeposits, getOrder, placeOrder } = kucoin
    kucoin.listDeposits = async currency => ({ items: (await listDeposits(currency)).items.map(x => ({ ...x, amount: credit })) })
    kucoin.getAccounts = async (currency, type) => currency === target.symbol
        ? [{ currency, type: 'trade', available: events.includes('move-ALKIMI') ? credit : '0' }] : getAccounts(currency, type)

    const api = deps.publicClients
    const { fetchKucoinCurrencySui, fetchKucoinSymbol, fetchKucoinOrderbook } = api
    api.fetchKucoinCurrencySui = async symbol => symbol === target.symbol
        ? { ...await fetchKucoinCurrencySui(symbol), contractAddress: target.coinType } : fetchKucoinCurrencySui(symbol)
    api.fetchKucoinSymbol = async symbol => symbol === target.kucoinSymbol
        ? { enableTrading: true, feeCategory: 1, baseIncrement: '1', priceIncrement: '0.0000001' } : fetchKucoinSymbol(symbol)
    api.fetchAftermathQuote = async () => ({ coinOutRaw: receivedRaw, protocols: ['Cetus'] })
    let bid = depressed
    api.fetchKucoinOrderbook = async symbol => {
        if (symbol !== target.kucoinSymbol) return fetchKucoinOrderbook(symbol)
        const price = rows().some(r => r.state === 'kucoin_deposit_credited') ? bid : planned
        const bids = price === depressed && partial ? [[planned, partial], [price, 1e7]] : [[price, 1e7]]
        return { bids, asks: [[price + 0.000001, 1e7]] }
    }
    const { cexLimitPrice } = await verify(2, trade, DEFAULT_KUCOIN_SUI_EXEC_CONFIG, [], api)
    const placed: OrderRequest[] = []
    const sales = new Map<string, Order>()
    kucoin.getOrderByClientOid = async oid => sales.get(oid) ?? null
    kucoin.getOrder = async (id, symbol) => sales.get(id) ?? getOrder(id, symbol)
    kucoin.placeOrder = async x => {
        placed.push(x)
        const ack = await placeOrder(x)
        if (x.side === 'sell') {
            const crosses = x.type === 'market' || Number(x.price) <= bid
            const size = crosses ? Number(x.size) : Number(x.price) <= planned ? partial : 0
            sales.set(ack.orderId, { ...x, id: ack.orderId, isActive: false, dealSize: String(size),
                dealFunds: (size * (crosses ? bid : planned)).toFixed(8), fee: size ? '0.01' : '0', feeCurrency: 'USDT' })
        }
        return ack
    }
    const run = (resumeDeposit = false) => executePath2(trade, {
        ...deps, resumeDeposit, readTx: async digest => chain.get(digest) ?? null,
        balance: async (owner, coin) => await deps.balance(owner, coin) + (coin === sui ? 100_000_000_000n : 0n)
    })
    return { ledgerPath, rows, events, run, placed, cexLimitPrice, recover() { bid = recovered } }
}

function checkHold(f: Awaited<ReturnType<typeof setup>>, remaining: string, bestBid: number) {
    const last = f.rows().at(-1)!
    assert.equal(last.state, 'manual_reconcile_required', last.detail ?? last.reason)
    assert.equal(last.reason, 'path2_sell_floor_unfilled', last.detail)
    assert.equal(last.outcome, 'partial')
    assert.equal(last.remainingSize, remaining)
    assert.equal(last.knownMovements?.sellFloorPrice, String(f.cexLimitPrice))
    assert.equal(last.knownMovements?.bestBid, String(bestBid))
    assert.ok(last.detail?.includes('remaining=' + remaining + ' floorPrice=' + f.cexLimitPrice + ' bestBid=' + bestBid))
    const order = f.placed.at(-1)!
    assert.deepEqual([order.side, order.type, order.timeInForce, order.size, order.price],
        ['sell', 'limit', 'IOC', '280113', String(f.cexLimitPrice)])
    assert.ok(f.cexLimitPrice > depressed && f.cexLimitPrice <= planned)
    assert.ok(!f.events.includes('buy-sui') && !f.events.includes('withdraw-sui'))
}

for (const partial of [0, 100000]) {
    test('ALKIMI 3cc47444 protects the planned sell floor and resumes after IOC fill of ' + partial, async t => {
        const f = await setup(t, partial)
        const left = String(280113 - partial)
        const result = await f.run()
        assert.equal(result.state, 'manual_reconcile_required', result.detail ?? result.reason)
        checkHold(f, left, partial ? planned : depressed)
        assert.equal(f.placed.length, 1)
        assert.equal(result.netUsdt, partial ? '19.45' : '0')
        const slices = f.rows().filter(r => r.state === 'sell_slice_filled')
        assert.equal(slices.length, partial ? 1 : 0)
        if (partial) {
            assert.deepEqual([slices[0].sellSize, slices[0].netUsdt, slices[0].remainingSize], ['100000', '19.45', left])
        } else {
            await f.run(true)
            checkHold(f, left, depressed)
            assert.equal(f.placed.length, 2)
            assert.equal(f.placed[1].clientOid, '3cc47444-sell2')
        }
        f.recover()
        const settled = await f.run(true)
        assert.equal(settled.state, 'settled', settled.detail ?? settled.reason)
        const sale = f.placed.at(-2)!, buy = f.placed.at(-1)!
        assert.deepEqual([sale.side, sale.type, sale.size], ['sell', 'market', left])
        assert.equal(sale.clientOid, partial ? '3cc47444-sell2' : '3cc47444-sell3')
        // Combined net proceeds are 59.06486 or 61.61486, rounded down to the USDT quote increment.
        assert.deepEqual([buy.symbol, buy.side, buy.funds], ['SUI-USDT', 'buy', partial ? '59.0648' : '61.6148'])
        assert.equal(f.placed.length, partial ? 3 : 4)
        for (const event of ['p2', 'transfer', 'move-ALKIMI', 'buy-sui', 'withdraw-sui'])
            assert.equal(f.events.filter(x => x === event).length, 1, event)
        assert.equal(f.rows().filter(r => r.state === 'kucoin_sell_transfer_pending').length, 1)
        assert.equal(f.rows().filter(r => r.sellSize === '100000' && r.state === 'sell_slice_filled').length, partial ? 1 : 0)
    })
}

test('Path 2 rejects legacy deposit history before any sale or transfer', async t => {
    const f = await setup(t)
    appendTransition({ tradeId: trade.tradeId, symbol: trade.symbol, path: 2, usd: trade.usd, dryRun: false,
        at: Date.now(), state: 'sui_deposit_submitted', reference: 'atomic' }, f.ledgerPath)
    const result = await f.run(true)
    assert.equal(result.reason, 'resume_state_mismatch')
    assert.deepEqual(f.placed, [])
    assert.deepEqual(f.events, [])
})

test('a thin book above the floor uses a plain decimal IOC and accepts a complete fill', async () => {
    for (const [tick, price] of [[undefined, '0.0000000123'], [10n, '0.000000013']] as const) {
        const placed: OrderRequest[] = []
        const k: Partial<ExchangePort> = {
            getOrderByClientOid: async () => null,
            orderbook: async () => ({ bids: [[0.00000002, 1]], asks: [] }),
            placeOrder: async (order: OrderRequest) => {
                placed.push(order)
                return { orderId: 'ioc' }
            },
            getOrder: async () => ({ ...placed[0], id: 'ioc', isActive: false, dealSize: '280113',
                dealFunds: '0.00560226', fee: '0', feeCurrency: 'USDT' })
        }
        const slices: string[] = []
        const ctx: OrderContext = {
            k: k as ExchangePort, id: trade.tradeId, usd: trade.usd, poll: async read => (await read())!,
            markPending() {}, assertCanCommit: buy => assert.equal(buy, false),
            record: state => slices.push(state)
        }
        const result = await sellCreditedDetailed(ctx, { symbol: target.kucoinSymbol, decimals: 9, lot: 1000000000n,
            minSize: 1n, minFunds: 0, floorPrice: 1.23e-8, tick }, 280113000000000n)
        assert.deepEqual(placed, [{ clientOid: '3cc47444-sell', symbol: target.kucoinSymbol, side: 'sell',
            type: 'limit', price, size: '280113', timeInForce: 'IOC' }])
        assert.deepEqual(slices, ['kucoin_sell_submitted', 'sell_slice_filled'])
        assert.equal(result.remainingRaw, 0n)
    }
})

test('ordinary incomplete sales retain the original error format', () => {
    assert.equal(new SellIncompleteError(12n, 0n, 1).message, 'sell_incomplete remainingRaw=12 remaining=1.2 proceedsRaw=0 netUsdt=0')
})
