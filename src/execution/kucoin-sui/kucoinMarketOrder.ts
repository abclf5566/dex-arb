import { isDecimal, raw } from './amounts.ts'
import { isKucoinOrderNotFoundError } from './kucoinPrivateClient.ts'
import { clientOid } from './ledger.ts'
import { trackOrderFills, validOrderId, type OrderContext } from './kucoinOrder.ts'
import type { Order } from './types.ts'

const MAX_GET_ORDER_NOT_FOUND_RETRIES = 5

export interface MarketOrder {
    side: 'buy' | 'sell'
    symbol: string
    step: string
    size?: string
    funds?: string
    decimals?: number
}

function assertMarketMetadata(snap: Order, oid: string, symbol: string, side: string, orderId?: string) {
    const invalidId = orderId === undefined ? !validOrderId(snap.id) : 'id' in snap && snap.id !== orderId
    if (('type' in snap && snap.type !== 'market') || ('clientOid' in snap && snap.clientOid !== oid) || invalidId ||
        ('symbol' in snap && snap.symbol !== symbol) || ('side' in snap && snap.side !== side)) throw Error('market_metadata_mismatch')
}

// Market orders are never resent: an existing clientOid is adopted, and any incomplete fill fails closed.
export async function executeMarketOrder(context: OrderContext, order: MarketOrder) {
    const { k, id, poll, assertCanCommit, markPending, record } = context
    const { side, symbol, step, size, funds } = order
    if ((side === 'sell') !== (size !== undefined && funds === undefined) || (side === 'buy') !== (funds !== undefined && size === undefined))
        throw Error('invalid_market_order')
    const oid = clientOid(id, step)
    const prior = await k.getOrderByClientOid(oid)
    markPending()
    if (prior !== null) assertMarketMetadata(prior, oid, symbol, side)
    else assertCanCommit(false)
    record(side === 'buy' ? 'kucoin_order_placed' : 'kucoin_sell_submitted', { reference: oid })
    const orderId = prior?.id ?? (await k.placeOrder({ clientOid: oid, side, symbol, type: 'market',
        ...(side === 'sell' ? { size } : { funds }) })).orderId
    if (!validOrderId(orderId)) throw Error('market_metadata_mismatch')
    // Market sells keep the IOC sell size audit: prior, active and terminal snapshots must agree with the requested size.
    const progress = side === 'sell' ? trackOrderFills(prior, size!, order.decimals ?? 18, false) : undefined
    let notFoundCount = 0
    const fill = await poll(async () => {
        let snapshot: Order
        try {
            snapshot = await k.getOrder(orderId)
        } catch (error) {
            if (!isKucoinOrderNotFoundError(error) || ++notFoundCount > MAX_GET_ORDER_NOT_FOUND_RETRIES) throw error
            return undefined
        }
        notFoundCount = 0
        assertMarketMetadata(snapshot, oid, symbol, side, orderId)
        if (snapshot.isActive === false) return snapshot
        progress?.observe(snapshot)
    })
    progress?.finish(fill)
    if (fill.id !== orderId || fill.symbol !== symbol || fill.side !== side) throw Error('market_metadata_mismatch')
    if (!isDecimal(fill.dealSize) || !isDecimal(fill.dealFunds) || !isDecimal(fill.fee)) throw Error('invalid_order_amount')
    return { orderId, fill }
}

// Net USDT proceeds of a fully filled market sell.
export function marketSellProceeds(fill: Order, size: string, decimals: number) {
    const expected = raw(size, decimals)
    if (expected <= 0n || raw(fill.dealSize, decimals) !== expected || fill.size !== undefined && raw(fill.size, decimals) !== expected)
        throw Error('sell_fill_mismatch')
    if (fill.feeCurrency !== 'USDT') throw Error('sell_fill_mismatch')
    const net = raw(fill.dealFunds, 18) - raw(fill.fee, 18)
    if (net <= 0n) throw Error('sell_fill_mismatch')
    return net
}

// Net SUI received from a market buy spending funds; the fee is deducted only when charged in SUI.
export function marketBuyReceived(fill: Order, funds: string) {
    if (fill.funds !== undefined && raw(fill.funds, 18) !== raw(funds, 18)) throw Error('buy_fill_mismatch')
    if (raw(fill.dealFunds, 18) > raw(funds, 18)) throw Error('buy_budget_exceeded')
    const dealt = raw(fill.dealSize, 9)
    if (dealt <= 0n || raw(fill.dealFunds, 18) <= 0n) throw Error('buy_fill_mismatch')
    if (!['SUI', 'USDT'].includes(fill.feeCurrency)) throw Error('invalid_order_fee')
    const net = dealt - (fill.feeCurrency === 'SUI' ? raw(fill.fee, 9) : 0n)
    if (net <= 0n) throw Error('buy_fill_mismatch')
    return net
}
