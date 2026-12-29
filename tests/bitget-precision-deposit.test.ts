import test from 'node:test'
import assert from 'node:assert/strict'
import { bitgetApi } from '../src/cex/bitgetApi.ts'
import { bitget } from '../src/cex/bitget.ts'
import { corridorFor } from '../src/adapters/index.ts'

const fake = { apiKey: 'bitget-test-key', apiSecret: 'bitget-test-secret', passphrase: 'bitget-test-pass' }
const owner = '0x' + '2b'.repeat(32)
const depositAddr = '0x' + '3c'.repeat(32)
const noDelay = { sleep: async () => {}, random: () => 0 }
const ok = (data: unknown) => ({ status: 200, headers: {}, body: JSON.stringify({ code: '00000', msg: 'success', data }) })
const settings = { accountMode: 'unified', assetMode: 'multi_assets', holdMode: 'hedge_mode', accountLevel: 'basic' }
const instrument = {
    symbol: 'DEEPUSDT', category: 'SPOT', baseCoin: 'DEEP', quoteCoin: 'USDT', status: 'online',
    pricePrecision: '5', quantityPrecision: '2', quotePrecision: '4', minOrderAmount: '1',
}

test('Bitget private orders load market precision without a prior loadMarkets or a temporary precision patch', async () => {
    const bodies: Record<string, unknown>[] = []
    const transport = async (_method: string, path: string, _h: Record<string, string>, body: string) => {
        if (path.includes('/api/v3/account/settings')) return ok(settings)
        if (path.includes('/api/v2/spot/public/symbols') || path.includes('/api/v3/market/instruments')) return ok([instrument])
        if (path.includes('/margin/currencies')) return ok([])
        if (path.includes('/api/v2/spot/public/coins')) return ok([{ coin: 'DEEP', chains: [] }, { coin: 'USDT', chains: [] }])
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
    }
    const pub = (async () => new Response(JSON.stringify({ code: '00000', data: [instrument] }))) as typeof fetch
    const invoke = bitgetApi(true, pub, { ...noDelay, credentials: fake, transport })
    const ex = bitget(corridorFor('bitget'), { owner, proxyUrl: 'direct', live: true, sleep: async () => {} }, invoke)
    await ex.placeOrder({ clientOid: 'mb', symbol: 'DEEP-USDT', side: 'buy', type: 'market', funds: '10.1234' })
    await ex.placeOrder({ clientOid: 'ms', symbol: 'DEEP-USDT', side: 'sell', type: 'market', size: '12.34' })
    await ex.placeOrder({
        clientOid: 'lm', symbol: 'DEEP-USDT', side: 'sell', type: 'limit', size: '12.34', price: '0.12345',
    })
    assert.equal(bodies.length, 3)
    assert.equal(bodies[0].qty, '10.1234')
    assert.equal(bodies[1].qty, '12.34')
    assert.equal(bodies[2].qty, '12.34')
    assert.equal(bodies[2].price, '0.12345')
})

test('Bitget pending deposit is credited only with its own funding ledger row and available balance', async () => {
    const created = String(Date.now())
    let funding = '0', trade = '171.97854015', ledgerAmount: string | null = '171.97854015'
    const transfers: string[] = []
    const transport = async (method: string, path: string) => {
        if (path.includes('/api/v3/account/settings')) return ok(settings)
        if (path.includes('/api/v2/spot/public/symbols') || path.includes('/api/v3/market/instruments')) return ok([instrument])
        if (path.includes('/margin/currencies')) return ok([])
        if (path.includes('/api/v2/spot/public/coins')) return ok([{ coin: 'AIA', chains: [] }, { coin: 'USDT', chains: [] }])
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
    }
    const pub = (async () => new Response(JSON.stringify({ code: '00000', data: [instrument] }))) as typeof fetch
    const invoke = bitgetApi(true, pub, { ...noDelay, credentials: fake, transport })
    const ex = bitget(corridorFor('bitget'), { owner, proxyUrl: 'direct', live: true, sleep: async () => {} }, invoke)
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
