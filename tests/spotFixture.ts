import assert from 'node:assert/strict'
import type { SpotExchange } from '../src/cex/baseExchange.ts'

export function makeSpotCase(venue: 'bybit' | 'bitget') {
    const [base, quote, fee, balance, status, code] = {
        bitget: ['0.01', '0.0000001', '15.22', '51.25', 400, '25204'],
        bybit: ['0.1', '0.0001', '2.5', '50.25', 200, '0'],
    }[venue]
    const misses: [number, string][] = []
    const options = { sleep: async () => {}, onLookupMiss: (s: number, c: string) => misses.push([s, c]) }
    async function checkMarket(ex: SpotExchange) {
        const rules = await ex.market('CETUS-USDT')
        assert.equal(rules.takerFeeBps, 10)
        assert.equal(rules.baseIncrement, base)
        assert.equal(rules.quoteIncrement, quote)
        const net = await ex.network('CETUS')
        assert.equal(net?.withdrawalMinFee, fee)
        assert.deepEqual(await ex.getAccounts('USDT'), [
            { currency: 'USDT', type: 'main', available: '12.5', balance: '12.5' },
            { currency: 'USDT', type: 'trade', available: '50.25', balance },
        ])
        return { rules, net }
    }
    async function checkLookup(ex: SpotExchange, owner: string, address: string) {
        assert.equal(await ex.depositAddress('CETUS', owner), address)
        assert.equal(await ex.getOrderByClientOid('missing-oid', 'CETUS-USDT'), null)
        assert.deepEqual(misses, [[status, code]])
    }
    async function checkBuy(ex: SpotExchange) {
        const { orderId } = await ex.placeOrder({ clientOid: 'o1', symbol: 'CETUS-USDT', side: 'buy', type: 'market', funds: '10.1234' })
        assert.equal(orderId, 'ord-1')
        const filled = await ex.getOrder('ord-1', 'CETUS-USDT')
        assert.equal(filled.isActive, false)
        assert.equal(filled.fee, '0.1')
        assert.equal(filled.feeCurrency, 'CETUS')
        return filled
    }
    return { options, checkMarket, checkLookup, checkBuy }
}
