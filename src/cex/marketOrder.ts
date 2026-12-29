import { maxSells, nextSell, validBids, type SellMarket } from '../core/exitPlanner.ts'
import { decimal, floorToLot, isDecimal, raw } from '../execution/kucoin-sui/amounts.ts'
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
    const filled = progress?.finish(fill)
    if (fill.id !== orderId || fill.symbol !== symbol || fill.side !== side) throw Error('market_metadata_mismatch')
    if (!isDecimal(fill.dealSize) || !isDecimal(fill.dealFunds) || !isDecimal(fill.fee)) throw Error('invalid_order_amount')
    return { orderId, fill, size, filled }
}

export async function buyWithFunds(context: OrderContext, symbol: string, step: string, funds: string) {
    return (await executeMarketOrder(context, {side:'buy', symbol, step, funds})).fill
}

// Bounded total market sell orders per credited lot: planned batches plus fresh-clientOid resells of partial fills.
export const MAX_SELL_ORDERS = 6

// Raised when sellable inventory remains after the bounded sell loop; carries the real proceeds and remainder.
export class SellIncompleteError extends Error {
    remainingRaw: bigint
    proceedsRaw: bigint
    decimals: number
    constructor(remainingRaw: bigint, proceedsRaw: bigint, decimals: number) {
        super('sell_incomplete remainingRaw=' + remainingRaw + ' remaining=' + decimal(remainingRaw, decimals) +
            ' proceedsRaw=' + proceedsRaw + ' netUsdt=' + decimal(proceedsRaw, 18))
        this.remainingRaw = remainingRaw
        this.proceedsRaw = proceedsRaw
        this.decimals = decimals
    }
}

// Net USDT proceeds of a filled market sell.
function marketSellProceeds(fill: Order) {
    if (fill.feeCurrency !== 'USDT') throw Error('sell_fill_mismatch')
    const net = raw(fill.dealFunds, 18) - raw(fill.fee, 18)
    if (net < 0n || (net === 0n && raw(fill.dealSize, 18) > 0n)) throw Error('sell_fill_mismatch')
    return net
}

function belowSellMinimum(amount: bigint, market: SellMarket & { limitPrice?: number }) {
    if (amount < market.lot || amount < market.minSize) return true
    const price = market.limitPrice
    return typeof price === 'number' && Number.isFinite(market.minFunds) && market.minFunds > 0 &&
        Number(amount) / 10 ** market.decimals * price < market.minFunds
}

// Sells the credited lot in planned batches. A partially filled market sell keeps its actual dealSize/dealFunds/fee,
// and the unsold remainder is resold with a fresh deterministic clientOid (never resending the partial order),
// bounded by MAX_SELL_ORDERS. Unsellable dust below lot/min size/min funds stops the loop; a sellable remainder
// left after the bound raises SellIncompleteError with the exact remainder and proceeds.
export async function sellCredited(context: OrderContext, market: SellMarket, credited: bigint) {
    const { decimals, lot } = market
    const seen = new Set<string>()
    let remaining = credited, total = 0n, batches = 0
    for (let n = 1; n <= MAX_SELL_ORDERS; n++) {
        const sellable = floorToLot(remaining, lot)
        if (belowSellMinimum(sellable, market)) break
        const step = n === 1 ? 'sell' : 'sell' + n
        const slots = Math.max(1, maxSells - batches)
        const { orderId, fill, size, filled } = await executeMarketOrder(context,
            { side: 'sell', step, market, remaining: sellable, slots })
        if (!size || seen.has(orderId)) throw Error('sell_fill_mismatch')
        seen.add(orderId)
        const dealt = filled ?? raw(fill.dealSize, decimals)
        if (dealt > raw(size, decimals)) throw Error('sell_fill_mismatch')
        const net = dealt > 0n ? marketSellProceeds(fill) : 0n
        remaining -= dealt
        total += net
        if (dealt === raw(size, decimals)) batches++
        if (remaining > 0n || n > 1) context.record('sell_slice_filled', { reference: clientOid(context.id, step),
            sellSize: decimal(dealt, decimals), netUsdt: decimal(net, 18), remainingSize: decimal(remaining, decimals) })
    }
    if (!belowSellMinimum(floorToLot(remaining, lot), market) || total <= 0n)
        throw new SellIncompleteError(remaining, total, decimals)
    return total
}
