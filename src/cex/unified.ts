import { serialize } from '../core/concurrency.ts'
import { policyFor, type Venue } from './registry.ts'
import type { OrderRequest } from '../core/ports.ts'
import type { L2Orderbook, MarketRules } from './baseExchange.ts'
import { raw } from '../core/amounts.ts'

type Spot = InstanceType<typeof import('ccxt')[Venue]>
export type Steps = Pick<MarketRules, 'baseIncrement' | 'quoteIncrement' | 'priceIncrement'>

function spotBase(api: Spot, id: string) {
    const sep = policyFor(api.id).separator
    const base = sep ? id?.split(sep)[0] : id?.endsWith('USDT') ? id.slice(0, -4) : ''
    if (!/^[A-Z0-9]+$/.test(base) || id !== base + sep + 'USDT') throw Error('invalid_spot_pair')
    return base
}

// Reuse the native pair and the execution plan's precision.
function register(api: Spot, id: string, steps?: Steps) {
    const base = spotBase(api, id)
    const symbol = base + '/USDT'
    const existing = api.markets?.[symbol]
    const { baseIncrement: amount, quoteIncrement: cost, priceIncrement: price } = steps ?? {}
    if (existing && (!steps || existing.precision.amount === amount && existing.precision.price === price &&
        existing.info.quoteIncrement === cost)) return symbol
    const market = { id, symbol, base, baseId:base, quote:'USDT', quoteId:'USDT', type:'spot', spot:true, contract:false,
        precision:{ amount, price, cost }, info:{ quoteIncrement:cost } }
    api.setMarkets([...Object.values(api.markets ?? {}).filter(m => m?.symbol !== symbol), market])
    return symbol
}

export const pairFor = (venue: Venue) => (symbol: string) => {
    if (!/^[A-Z0-9]+-USDT$/.test(symbol)) throw Error('invalid_' + venue + '_pair')
    return symbol.replace('-', policyFor(venue).separator)
}

export const spotSymbol = (api: Spot, id: string) => register(api, id)

// Use the same spot requests and parsers as CCXT without registering a market
// (setMarkets rebuilds the client's entire symbol and currency indexes).
async function spotBook(api: Spot, id: string, limit: number): ReturnType<Spot['fetchOrderBook']> {
    const symbol = spotBase(api, id) + '/USDT'
    if ('publicGetMarketOrderbookLevelLevelLimit' in api) {
        const response = await api.publicGetMarketOrderbookLevelLevelLimit({ symbol: id, level: 2, limit })
        return api.parseKucoinOrderBook(response, symbol, 2)
    }
    if ('publicSpotGetOrderBook' in api) {
        const response = await api.publicSpotGetOrderBook({ currency_pair: id, limit, with_id: true })
        const timestamp = api.safeInteger(response, 'current')
        if (timestamp === undefined) throw Error('missing_orderbook_timestamp')
        return api.parseOrderBook(response, symbol, timestamp)
    }
    if ('publicGetV5MarketOrderbook' in api) {
        const response = await api.publicGetV5MarketOrderbook({ symbol: id, category: 'spot', limit })
        return api.parseOrderBook(response.result, symbol, undefined, 'b', 'a')
    }
    if ('spotPublicGetDepth' in api) return api.parseOrderBook(await api.spotPublicGetDepth({ symbol: id, limit }), symbol)
    const response = await api.publicSpotGetV2SpotMarketOrderbook({ symbol: id, limit })
    return api.parseOrderBookResponse(response, symbol, 'bids', 'asks')
}

export async function depth(api: Spot, id: string, limit: number): Promise<L2Orderbook> {
    const { bids, asks } = await spotBook(api, id, limit)
    const rows = (levels: typeof bids) => levels.map(([p, q]) => [Number(p), Number(q)])
    return { bids: rows(bids), asks: rows(asks) }
}

export const usdtPair = (quote: string, base: string) => quote === 'USDT' ? [base + '-USDT'] : []

export function midpoint({ bids, asks }: L2Orderbook) {
    const bid = Number(bids?.[0]?.[0]), ask = Number(asks?.[0]?.[0])
    if (!(bid > 0 && ask >= bid && Number.isFinite(ask))) throw Error('invalid_midpoint')
    return (bid + ask) / 2
}

export async function tradingFee(api: Spot, id: string) {
    return (await api.fetchTradingFee(spotSymbol(api, id))).info
}

// CCXT can await account settings between validation and formatting. Pin the pair's steps through createOrder.
export function submitSpot(api: Spot, order: OrderRequest, steps: Steps) {
    return serialize('spot:' + api.id + ':' + order.symbol, () => send(api, order, steps))
}

async function send(api: Spot, order: OrderRequest, steps: Steps) {
    const { type, side, price, size, funds, clientOid } = order
    const { separator, orderParams } = policyFor(api.id)
    const byCost = type === 'market' && side === 'buy'
    if (!/^[A-Z0-9]+-USDT$/.test(order.symbol) || !steps.baseIncrement || !steps.priceIncrement || !steps.quoteIncrement || !clientOid ||
        (type === 'limit' && order.timeInForce !== 'IOC') || !orderParams) throw Error('invalid_spot_order')
    const id = order.symbol.replace('-', separator)
    const symbol = register(api, id, steps)
    const amount = Number(byCost ? funds : size)
    const formatted = byCost ? api.costToPrecision(symbol, amount) : api.amountToPrecision(symbol, amount)
    if (!(amount > 0) || raw(formatted!, 18) !== raw((byCost ? funds : size)!, 18) ||
        type === 'limit' && raw(api.priceToPrecision(symbol, Number(price))!, 18) !== raw(price!, 18)) throw Error('spot_precision_changed')
    const params = {
        ...orderParams(order),
        ...(type === 'limit' ? { timeInForce:'IOC' } : {}),
        ...(byCost ? { cost:amount } : {})
    }
    return (await api.createOrder(symbol, type, side, amount, price === undefined ? undefined : Number(price), params)).info
}
