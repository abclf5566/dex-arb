import { maxSells, nextSell, validBids, type SellMarket } from '../core/exitPlanner.ts'
import { decimal, isDecimal, raw } from '../execution/kucoin-sui/amounts.ts'
import { clientOid } from '../core/ledger.ts'
import { pollOrder } from './baseExchange.ts'
import { trackOrderFills, validOrderId, type OrderContext } from './iocOrder.ts'
import type { Order } from '../core/ports.ts'

type MarketOrder = { step: string } & (
    { side: 'buy'; symbol: string; funds: string } |
    { side: 'sell'; market: SellMarket; remaining: bigint; slots: number }
)

function assertMarketMetadata(snap: Order, oid: string, symbol: string, side: string, orderId?: string) {
    const invalidId = orderId === undefined ? !validOrderId(snap.id) : 'id' in snap && snap.id !== orderId
    if (('type' in snap && snap.type !== 'market') || ('clientOid' in snap && snap.clientOid !== oid) || invalidId ||
        ('symbol' in snap && snap.symbol !== symbol) || ('side' in snap && snap.side !== side)) throw Error('market_metadata_mismatch')
}

// Market orders are never resent: an existing clientOid is adopted, and any incomplete fill fails closed.
async function executeMarketOrder(context: OrderContext, order: MarketOrder) {
    const { k, id, poll, assertCanCommit, markPending, record } = context
    const { side, step } = order
    const symbol = side === 'sell' ? order.market.symbol : order.symbol
    const oid = clientOid(id, step)
    const prior = await k.getOrderByClientOid(oid, symbol)
    // Only new post-credit sells need a bid. Always reconcile an existing order, even if the book has emptied.
    let size: string | undefined
    if (side === 'sell') {
        const { market, remaining, slots } = order
        const amount = prior === null ? nextSell(validBids((await k.orderbook(symbol))?.bids), remaining, market, slots) : remaining
        size = decimal(amount, market.decimals)
    }
    markPending()
    if (prior !== null) assertMarketMetadata(prior, oid, symbol, side)
    else assertCanCommit(false)
    record(side === 'buy' ? 'kucoin_order_placed' : 'kucoin_sell_submitted', { reference: oid, sellSize: size })
    const orderId = prior?.id ?? (await k.placeOrder({ clientOid: oid, side, symbol, type: 'market',
        ...(side === 'sell' ? { size } : { funds: order.funds }) })).orderId
    if (!validOrderId(orderId)) throw Error('market_metadata_mismatch')
    // Prior, active and terminal snapshots must agree with the requested sell size.
    const progress = side === 'sell' ? trackOrderFills(prior, size!, order.market.decimals, false) : undefined
    const fill = await pollOrder(k, poll, orderId, symbol, snap => assertMarketMetadata(snap, oid, symbol, side, orderId), progress)
    progress?.finish(fill)
    if (fill.id !== orderId || fill.symbol !== symbol || fill.side !== side) throw Error('market_metadata_mismatch')
    if (!isDecimal(fill.dealSize) || !isDecimal(fill.dealFunds) || !isDecimal(fill.fee)) throw Error('invalid_order_amount')
    return { orderId, fill, size }
}

export async function buyWithFunds(context: OrderContext, symbol: string, step: string, funds: string) {
    return (await executeMarketOrder(context, {side:'buy', symbol, step, funds})).fill
}

// Net USDT proceeds of a fully filled market sell.
function marketSellProceeds(fill: Order) {
    if (fill.feeCurrency !== 'USDT') throw Error('sell_fill_mismatch')
    const net = raw(fill.dealFunds, 18) - raw(fill.fee, 18)
    if (net <= 0n) throw Error('sell_fill_mismatch')
    return net
}

export async function sellCredited(context: OrderContext, market: SellMarket, remaining: bigint) {
    const { decimals } = market
    const seen = new Set<string>()
    let total = 0n
    for (let n = 1; n <= maxSells && remaining > 0n; n++) {
        const step = n === 1 ? 'sell' : 'sell' + n
        const { orderId, fill, size } = await executeMarketOrder(context,
            { side: 'sell', step, market, remaining, slots: maxSells - n + 1 })
        if (!size || seen.has(orderId)) throw Error('sell_fill_mismatch')
        seen.add(orderId)
        const net = marketSellProceeds(fill)
        remaining -= raw(size, decimals)
        total += net
        if (remaining || n > 1) context.record('sell_slice_filled', { reference: clientOid(context.id, step),
            sellSize: size, netUsdt: decimal(net, 18), remainingSize: decimal(remaining, decimals) })
    }
    if (remaining !== 0n) throw Error('sell_fill_mismatch')
    return total
}
