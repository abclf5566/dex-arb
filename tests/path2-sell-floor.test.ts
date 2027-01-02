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
const planned = 0.0001946, depressed = 0.000159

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
    const sales = new Map<string, Order>()
    api.fetchKucoinOrderbook = async symbol => {
        if (symbol !== target.kucoinSymbol) return fetchKucoinOrderbook(symbol)
        const history = rows()
        if (!history.some(r => r.state === 'kucoin_deposit_credited') || history.at(-1)?.state === 'manual_reconcile_required')
            return { bids: [[planned, 1e7]], asks: [[planned + 0.000001, 1e7]] }
        const bids = [[depressed, 100000], [0.0001, 1e7]]
        if (partial && !sales.size) bids.unshift([planned, partial])
        return { bids, asks: [[planned + 0.000001, 1e7]] }
    }
    const { cexLimitPrice } = await verify(2, trade, DEFAULT_KUCOIN_SUI_EXEC_CONFIG, [], api)
    const placed: OrderRequest[] = []
    kucoin.getOrderByClientOid = async oid => sales.get(oid) ?? null
    kucoin.getOrder = async (id, symbol) => sales.get(id) ?? getOrder(id, symbol)
    kucoin.placeOrder = async x => {
        placed.push(x)
        const ack = await placeOrder(x)
        if (x.side === 'sell') {
            const crosses = x.type === 'market' || Number(x.price) <= depressed
            const size = crosses ? Number(x.size) : Number(x.price) <= planned ? partial : 0
            sales.set(ack.orderId, { ...x, id: ack.orderId, isActive: false, dealSize: String(size),
                dealFunds: (size * (crosses ? depressed : planned)).toFixed(8), fee: size ? '0.01' : '0', feeCurrency: 'USDT' })
        }
        return ack
    }
    const run = (resumeDeposit = false) => executePath2(trade, {
        ...deps, resumeDeposit, readTx: async digest => chain.get(digest) ?? deps.readTx(digest),
        balance: async (owner, coin) => await deps.balance(owner, coin) + (coin === sui ? 100_000_000_000n : 0n)
    })
    return { ledgerPath, rows, events, run, placed, cexLimitPrice, kucoin }
}

for (const partial of [0, 100000]) {
    test('ALKIMI 3cc47444 clears the remainder in the same run after IOC fill of ' + partial, async t => {
        const f = await setup(t, partial)
        const result = await f.run()
        assert.equal(result.state, 'settled', result.detail ?? result.reason)
        assert.ok(!f.rows().some(r => r.state === 'manual_reconcile_required'))
        const [ioc, ...rest] = f.placed
        assert.ok(f.cexLimitPrice > depressed && f.cexLimitPrice <= planned)
        assert.deepEqual([ioc.side, ioc.type, ioc.timeInForce, ioc.size, ioc.price],
            ['sell', 'limit', 'IOC', '280113', String(f.cexLimitPrice)])
        const buy = rest.pop()!
        const batches = partial ? ['100000', '80113'] : ['100000', '100000', '80113']
        assert.deepEqual(rest.map(x => [x.clientOid, x.side, x.type, x.size]),
            batches.map((size, i) => ['3cc47444-sell' + (i + 2), 'sell', 'market', size]))
        assert.deepEqual([buy.symbol, buy.side, buy.funds], ['SUI-USDT', 'buy', partial ? '48.0679' : '44.5079'])

        const slices = f.rows().filter(r => r.state === 'sell_slice_filled')
        assert.equal(slices.pop()?.remainingSize, '0.632498161')
        assert.deepEqual(slices.map(r => r.reference), [ioc, ...rest].map(x => x.clientOid))
        assert.deepEqual(slices.map(r => [r.reason, r.sellSize, r.netUsdt, r.remainingSize]), [
            ['path2_sell_floor_ioc_partial', String(partial), partial ? '19.45' : '0', String(280113 - partial)],
            ...(partial ? [] : [[undefined, '100000', '15.89', '180113']]),
            [undefined, '100000', '15.89', '80113'],
            [undefined, '80113', '12.727967', '0']
        ])
        for (const event of ['p2', 'transfer', 'move-ALKIMI', 'buy-sui', 'withdraw-sui'])
            assert.equal(f.events.filter(x => x === event).length, 1, event)
        assert.equal(f.rows().filter(r => r.state === 'kucoin_sell_transfer_pending').length, 1)
    })
}

test('an interrupted order lookup resumes the remaining market batches without repeating the transfer or IOC', async t => {
    const f = await setup(t, 100000)
    const lookup = f.kucoin.getOrderByClientOid
    f.kucoin.getOrderByClientOid = async (oid, symbol) => {
        if (oid === '3cc47444-sell2') throw Error('lookup_unavailable')
        return lookup(oid, symbol)
    }
    assert.equal((await f.run()).reason, 'lookup_unavailable')
    assert.equal(f.placed.length, 1)
    f.kucoin.getOrderByClientOid = lookup
    const result = await f.run(true)
    assert.equal(result.state, 'settled', result.detail ?? result.reason)
    assert.deepEqual(f.placed.filter(x => x.side === 'sell').map(x => [x.type, x.size]),
        [['limit', '280113'], ['market', '100000'], ['market', '80113']])
    assert.equal(f.events.filter(x => x === 'move-ALKIMI').length, 1)
    assert.equal(f.rows().filter(r => r.reason === 'path2_sell_floor_ioc_partial').length, 1)
})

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
            record: (state, extra) => {
                assert.equal(extra.reason, undefined)
                slices.push(state)
            }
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
