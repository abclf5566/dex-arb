import test from 'node:test'
import assert from 'node:assert/strict'
import { makeBitget, ok } from './bitgetFixture.ts'

test('Bitget maps a UTA market buy from amount when qty is 0, and keeps sell and limit sizes on qty', async () => {
    const orders: Record<string, Record<string, string>> = {
        buy: {
            orderId: '1521959539144933382', clientOid: 'buy', symbol: 'SUIUSDT', side: 'buy', orderType: 'market',
            orderStatus: 'filled', qty: '0', amount: '6.063611', cumExecQty: '11.00898', cumExecValue: '6.063611',
        },
        sell: {
            orderId: '1521959536808706048', clientOid: 'sell', symbol: 'SUIUSDT', side: 'sell', orderType: 'market',
            orderStatus: 'filled', qty: '171.97', amount: '0', cumExecQty: '171.97', cumExecValue: '6.1',
        },
        limit: {
            orderId: '3', clientOid: 'limit', symbol: 'SUIUSDT', side: 'buy', orderType: 'limit',
            orderStatus: 'filled', qty: '11.02', amount: '0', cumExecQty: '11.02', cumExecValue: '6.06',
        },
    }
    const ex = makeBitget('SUI', async (_m: string, path: string) => {
        if (path.includes('/api/v3/trade/order-info')) {
            const oid = ['buy', 'sell', 'limit'].find(key => path.includes(key)) ?? 'buy'
            return ok(orders[oid])
        }
        throw Error('unexpected:' + path)
    }, 'SUI')
    const buy = await ex.getOrderByClientOid('buy', 'SUI-USDT')
    assert.equal(buy?.funds, '6.063611')
    assert.equal(buy?.dealSize, '11.00898')
    const sell = await ex.getOrderByClientOid('sell', 'SUI-USDT')
    assert.equal(sell?.size, '171.97')
    const limit = await ex.getOrderByClientOid('limit', 'SUI-USDT')
    assert.equal(limit?.size, '11.02')
    assert.equal(limit?.funds, undefined)
})
