import { serialize } from '../core/concurrency.ts'
import type { bybit, gate, kucoin } from 'ccxt'
import type { OrderRequest } from '../core/ports.ts'
import type { L2Orderbook, MarketRules } from './baseExchange.ts'
import { raw } from '../execution/kucoin-sui/amounts.ts'

type Spot = bybit | gate | kucoin
export type Steps = Pick<MarketRules, 'baseIncrement' | 'quoteIncrement' | 'priceIncrement'>

// Reuse the native pair and the execution plan's precision. Avoid a second, account-wide loadMarkets snapshot.
function register(api: Spot, id: string, steps?: Steps) {
    const sep = api.id === 'gate' ? '_' : api.id === 'bybit' ? '' : '-'
    const base = sep ? id?.split(sep)[0] : id?.endsWith('USDT') ? id.slice(0, -4) : ''
    if (!/^[A-Z0-9]+$/.test(base) || id !== base + sep + 'USDT') throw Error('invalid_spot_pair')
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

export const spotSymbol = (api: Spot, id: string) => register(api, id)

export async function depth(api: Spot, id: string, limit: number): Promise<L2Orderbook> {
    const { bids, asks } = await api.fetchOrderBook(spotSymbol(api, id), limit)
    const rows = (levels: typeof bids) => levels.map(([p, q]) => [Number(p), Number(q)])
    return { bids: rows(bids), asks: rows(asks) }
}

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
    const gate = api.id === 'gate'
    const byCost = type === 'market' && side === 'buy'
    if (!/^[A-Z0-9]+-USDT$/.test(order.symbol) || !steps.baseIncrement || !steps.priceIncrement || !steps.quoteIncrement || !clientOid ||
        (type === 'limit' && order.timeInForce !== 'IOC') || (gate && !/^t-[a-f0-9]{28}$/.test(clientOid))) throw Error('invalid_spot_order')
    const id = gate ? order.symbol.replace('-', '_') : order.symbol
    const symbol = register(api, id, steps)
    const amount = Number(byCost ? funds : size)
    const formatted = byCost ? api.costToPrecision(symbol, amount) : api.amountToPrecision(symbol, amount)
    if (!(amount > 0) || raw(formatted!, 18) !== raw((byCost ? funds : size)!, 18) ||
        type === 'limit' && raw(api.priceToPrecision(symbol, Number(price))!, 18) !== raw(price!, 18)) throw Error('spot_precision_changed')
    const params = {
        ...(gate ? { clientOrderId:clientOid.slice(2), account:'spot' } : { clientOrderId:clientOid, hf:true }),
        ...(gate || type === 'limit' ? { timeInForce:'IOC' } : {}),
        ...(byCost ? { cost:amount } : {})
    }
    return (await api.createOrder(symbol, type, side, amount, price === undefined ? undefined : Number(price), params)).info
}
