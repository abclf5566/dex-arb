import test from 'node:test'
import assert from 'node:assert/strict'
import { makeBitget, makeBitgetDefaults, ok } from './bitgetFixture.ts'

const { depositAddr } = makeBitgetDefaults()

test('Bitget private orders load market precision without a prior loadMarkets or a temporary precision patch', async () => {
    const bodies: Record<string, unknown>[] = []
    const ex = makeBitget('DEEP', async (_method: string, path: string, _h: Record<string, string>, body: string) => {
        if (path.includes('/api/v3/account/fee-rate')) return ok({ makerFeeRate: '0.001', takerFeeRate: '0.001' })
        if (path.includes('/api/v3/trade/place-order')) {
            const placed = JSON.parse(body || '{}')
            bodies.push(placed)
            return ok({ orderId: 'ord-' + bodies.length, clientOid: placed.clientOid })
        }
        if (path.includes('/api/v3/trade/order-info')) {
            const placed = bodies.at(-1) ?? {}
            return ok({
                orderId: 'ord-' + bodies.length, clientOid: String(placed.clientOid), symbol: 'DEEPUSDT',
                side: placed.side, orderType: placed.orderType, orderStatus: 'filled',
                qty: placed.qty, cumExecQty: placed.qty, cumExecValue: '1', feeDetail: [],
            })
        }
        throw Error('unexpected:' + path)
    })
    await ex.placeOrder({ clientOid: 'mb', symbol: 'DEEP-USDT', side: 'buy', type: 'market', funds: '10.1234' })
    await ex.placeOrder({ clientOid: 'ms', symbol: 'DEEP-USDT', side: 'sell', type: 'market', size: '12.34' })
    await ex.placeOrder({
        clientOid: 'lm', symbol: 'DEEP-USDT', side: 'sell', type: 'limit', size: '12.34', price: '0.12345',
    })
    assert.equal(bodies.length, 3)
    for (const [case0, case1] of [[0, '10.1234'], [1, '12.34'], [2, '12.34']] as const) assert.equal(bodies[case0].qty, case1, 'case: ' + [case0, case1].map(String).join(', '))
    assert.equal(bodies[2].price, '0.12345')
})

test('Bitget pending deposit is credited only with its own funding ledger row and available balance', async () => {
    const created = String(Date.now())
    let funding = '0', trade = '171.97854015', ledgerAmount: string | null = '171.97854015'
    const transfers: string[] = []
    const ex = makeBitget('AIA', async (method: string, path: string) => {
        if (path.includes('/api/v3/account/funding-assets'))
            return ok([{ coin: 'AIA', available: funding, frozen: '0', balance: funding }])
        if (path.includes('/api/v3/account/assets'))
            return ok({ assets: [{ coin: 'AIA', available: trade, locked: '0', balance: trade, equity: trade }] })
        if (path.includes('/api/v3/account/deposit-records')) return ok([{
            orderId: '1521950391806386176', recordId: 'DCjsVYSBJin1YRQAz49x5c1e2f26DeF1Wui8VMfB5ukG',
            coin: 'AIA', chain: 'SUI', dest: 'on_chain', size: '171.97854015', status: 'pending',
            toAddress: depositAddr, createdTime: created,
        }])
        if (path.includes('/api/v3/account/funding-financial-records')) return ok({
            list: ledgerAmount === null ? null : [{
                id: '1', coin: 'AIA', groupType: 'deposit', type: 'deposit', amount: ledgerAmount, balance: '0', ts: created,
            }],
            cursor: null,
        })
        if (path.includes('/api/v3/account/transfer') && method === 'POST') {
            transfers.push(path)
            return ok({ transferId: 'tr-1' })
        }
        throw Error('unexpected:' + method + ' ' + path)
    })
    const credited = (await ex.listDeposits('AIA')).items
    assert.equal(credited[0].status, 'SUCCESS')
    assert.equal(credited[0].amount, '171.97854015')
    assert.equal(credited[0].walletTxId, 'DCjsVYSBJin1YRQAz49x5c1e2f26DeF1Wui8VMfB5ukG')
    ledgerAmount = null
    assert.equal((await ex.listDeposits('AIA')).items[0].status, 'PENDING')
    ledgerAmount = '1'
    assert.equal((await ex.listDeposits('AIA')).items[0].status, 'PENDING')
    const moved = await ex.innerTransfer({
        clientOid: 'p2-in-tok', currency: 'AIA', from: 'main', to: 'trade', amount: '171.97854015',
    })
    assert.equal(moved.orderId, 'bitget-transfer-noop')
    assert.equal(transfers.length, 0)
    funding = '171.97854015'
    trade = '0'
    const sent = await ex.innerTransfer({
        clientOid: 'p2-in-tok', currency: 'AIA', from: 'main', to: 'trade', amount: '171.97854015',
    })
    assert.equal(sent.orderId, 'tr-1')
    assert.equal(transfers.length, 1)
})
