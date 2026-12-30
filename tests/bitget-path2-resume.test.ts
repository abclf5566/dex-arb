import test from 'node:test'
import assert from 'node:assert/strict'
import { appendFileSync } from 'node:fs'
import { fixture, deep, address, owner, sui } from './closedLoopFixture.ts'
import { runClosedLoopTest } from '../src/cli/closedLoopTest.ts'
import { loadRecords } from '../src/core/ledger.ts'

const tradeId = 'cl2-5e292f18aefc6773181b'
const digest = 'DCjsVYSBJin1YRQAz49x5c1e2f26DeF1Wui8VMfB5ukG'

test('Path 2 resumes from sui_deposit_submitted without a chain send or a transfer when AIA is already in trade', async t => {
    const f = fixture(t, 171_978_540n, '171.978540')
    const base = {
        corridorId: 'kucoin-sui', tradeId, path: 2 as const, symbol: 'DEEP', usd: 2, dryRun: false,
        assetId: deep.coinType, at: Date.now() - 60_000,
    }
    for (const row of [
        { ...base, state: 'planned' as const },
        { ...base, state: 'sui_swap_submitted' as const },
        { ...base, state: 'sui_swap_confirmed' as const, reference: digest },
        { ...base, state: 'sui_deposit_submitted' as const, reference: digest },
    ]) appendFileSync(f.ledgerPath, JSON.stringify(row) + '\n')
    const transfers: string[] = []
    const accounts = f.kucoin.getAccounts
    f.kucoin.getAccounts = async (currency = '', type) => {
        if (currency === 'SUI' || currency === 'USDT') return accounts(currency, type)
        if (currency === 'USDT') return [{ currency, type: 'trade', available: '10' }]
        const rows: { currency: string; type: 'main' | 'trade'; available: string }[] = [
            { currency, type: 'main', available: '0' },
            { currency, type: 'trade', available: '171.978540' },
        ]
        return type ? rows.filter(row => row.type === type) : rows
    }
    const move = f.kucoin.innerTransfer
    f.kucoin.innerTransfer = async x => {
        if (x.from === 'main' && x.to === 'trade') return { orderId: 'bitget-transfer-noop' }
        transfers.push(x.clientOid)
        return move(x)
    }
    f.kucoin.listDeposits = async currency => ({ items: [{
        currency: currency!, address, status: 'SUCCESS', amount: '171.978540', walletTxId: digest,
    }] })
    f.deps.publicClients.fetchKucoinOrderbook = async (symbol?: string) => symbol === 'SUI-USDT'
        ? { asks: [[2.01, 1000]], bids: [[2, 1000]] } : { asks: [[2.1, 1000]], bids: [[2, 1000]] };
    (f.deps as { readTx?: unknown }).readTx = async () => ({
        status: 'SUCCESS', gasMist: 3_021_912n,
        balanceChanges: [{ owner, coinType: sui, amount: -10_895_279_332n }],
    })
    const result = await runClosedLoopTest([
        ...f.args, '--mode', 'path2', '--symbol', 'DEEP', '--usd', '2', '--atomic-deposit-ptb', '--execute',
        '--resume-trade-id', tradeId,
    ], f.deps)
    assert.equal(result.results[0].tradeId, tradeId)
    assert.equal(f.events.some(event => event === 'p2' || event.startsWith('build-')), false)
    assert.equal(transfers.some(id => id.endsWith("p2-in-tok")), false)
    const sells = [...f.orders.values()].filter(order => order.side === 'sell'); 
    assert.equal(sells.length, 1)
    assert.equal(sells[0].size, '171.97854')
    const states = loadRecords(f.ledgerPath).filter(row => row.tradeId === tradeId).map(row => row.state)
    assert.equal(states.filter(state => state === 'sui_deposit_submitted').length, 1)
    assert.equal(states.at(-1), 'settled')
})

for (const state of [
    'kucoin_deposit_credited', 'kucoin_sell_transfer_pending', 'kucoin_sell_submitted',
    'kucoin_sui_bought', 'kucoin_sui_transfer_pending',
] as const) {
    test('Path 2 resume continues from ' + state + ' without resubmitting chain or filled orders', async t => {
        const f = fixture(t, 171_978_540n, '171.978540')
        const base = {
            corridorId: 'kucoin-sui', tradeId, path: 2 as const, symbol: 'DEEP', usd: 2, dryRun: false,
            assetId: deep.coinType, at: Date.now() - 60_000,
        }
        const chain = [
            { ...base, state: 'planned' as const },
            { ...base, state: 'sui_swap_submitted' as const },
            { ...base, state: 'sui_swap_confirmed' as const, reference: digest },
            { ...base, state: 'sui_deposit_submitted' as const, reference: digest },
        ]
        const later = ['kucoin_deposit_credited', 'kucoin_sell_transfer_pending', 'kucoin_sell_submitted',
            'kucoin_sui_bought', 'kucoin_sui_transfer_pending']
        const stop = later.indexOf(state)
        for (const row of [...chain, ...later.slice(0, stop + 1).map(s => ({ ...base, state: s }))])
            appendFileSync(f.ledgerPath, JSON.stringify(row) + '\n')
        const accounts = f.kucoin.getAccounts
        f.kucoin.getAccounts = async (currency = '', type) => {
            if (currency === 'SUI' || currency === 'USDT') return accounts(currency, type)
            const rows: { currency: string; type: 'main' | 'trade'; available: string }[] = [
                { currency, type: 'main', available: '0' },
                { currency, type: 'trade', available: '171.978540' },
            ]
            return type ? rows.filter(row => row.type === type) : rows
        }
        const move = f.kucoin.innerTransfer
        const transfers: string[] = []
        f.kucoin.innerTransfer = async x => {
            if (x.from === 'main' && x.to === 'trade') return { orderId: 'bitget-transfer-noop' }
            transfers.push(x.clientOid)
            return move(x)
        }
        f.kucoin.listDeposits = async currency => ({ items: [{
            currency: currency!, address, status: 'SUCCESS', amount: '171.978540', walletTxId: digest,
        }] })
        f.deps.publicClients.fetchKucoinOrderbook = async (symbol?: string) => symbol === 'SUI-USDT'
            ? { asks: [[2.01, 1000]], bids: [[2, 1000]] } : { asks: [[2.1, 1000]], bids: [[2, 1000]] };
        (f.deps as { readTx?: unknown }).readTx = async () => ({
            status: 'SUCCESS', gasMist: 3_021_912n,
            balanceChanges: [{ owner, coinType: sui, amount: -10_895_279_332n }],
        })
        const sold = later.indexOf(state) >= later.indexOf('kucoin_sell_submitted')
        const bought = later.indexOf(state) >= later.indexOf('kucoin_sui_bought')
        const readOrder = f.kucoin.getOrder
        f.kucoin.getOrder = async id => {
            if (id === 'sell-1') return {
                id, clientOid: tradeId + '-sell', symbol: 'DEEP-USDT', side: 'sell', type: 'market',
                isActive: false, size: '171.97854', dealSize: '171.97854', dealFunds: '343.95708', fee: '0', feeCurrency: 'USDT',
            }
            if (id === 'buy-1') return {
                id, clientOid: tradeId + '-buy-sui', symbol: 'SUI-USDT', side: 'buy', type: 'market',
                isActive: false, dealSize: '11.00898', dealFunds: '6.063611', fee: '0', feeCurrency: 'USDT',
            }
            return readOrder(id)
        }
        f.kucoin.getOrderByClientOid = async (oid, symbol) => {
            if (sold && oid === tradeId + '-sell') return {
                id: 'sell-1', clientOid: oid, symbol: symbol ?? 'DEEP-USDT', side: 'sell', type: 'market',
                isActive: false, size: '171.97854', dealSize: '171.97854', dealFunds: '343.95708', fee: '0', feeCurrency: 'USDT',
            }
            if (bought && oid === tradeId + '-buy-sui') return {
                id: 'buy-1', clientOid: oid, symbol: 'SUI-USDT', side: 'buy', type: 'market',
                isActive: false, dealSize: '11.00898', dealFunds: '6.063611', fee: '0', feeCurrency: 'USDT',
            }
            return null
        }
        const result = await runClosedLoopTest([
            ...f.args, '--mode', 'path2', '--symbol', 'DEEP', '--usd', '2', '--atomic-deposit-ptb', '--execute',
            '--resume-trade-id', tradeId,
        ], f.deps)
        assert.equal(f.events.some(event => event === 'p2' || event.startsWith('build-')), false)
        const sells = [...f.orders.values()].filter(order => order.side === 'sell')
        const buys = [...f.orders.values()].filter(order => order.side === 'buy' && order.symbol === 'SUI-USDT')
        if (sold) assert.equal(sells.length, 0)
        else assert.equal(sells.length, 1)
        if (bought) assert.equal(buys.length, 0)
        assert.equal(result.results[0].state, 'settled', JSON.stringify(result.results[0]))
    })
}
