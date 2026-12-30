import { maxSells, nextSell, validBids, type SellMarket } from '../core/exitPlanner.ts'
import { decimal, floorToLot, isDecimal, raw, toRawUnits } from '../core/amounts.ts'
import { clientOid } from '../core/ledger.ts'
import { pollOrder } from './baseExchange.ts'
import type { ExchangePort, Order, OrderRequest } from '../core/ports.ts'

export interface OrderContext {
    k: ExchangePort
    id: string
    usd: number
    poll: <T>(read: () => Promise<T | undefined>) => Promise<T>
    assertCanCommit: (newBuy: boolean) => void
    beforeBuy?: () => Promise<void>
    markPending: () => void
    record: (state: 'kucoin_order_placed' | 'kucoin_sell_submitted' | 'sell_slice_filled',
        extra: { reference: string; sellSize?: string; netUsdt?: string; remainingSize?: string }) => void
}

type IocOrder = {
    currency: string
    symbol: string
    decimals: number
    limitPrice: number
    tick: bigint
    lot: bigint
    takerFeeBps: number
}

type Intent =
    | { type: 'limit'; side: 'buy'; order: IocOrder }
    | { type: 'market'; side: 'buy'; symbol: string; funds: string; step: string }
    | { type: 'market'; side: 'sell'; market: SellMarket; remaining: bigint; slots: number; step: string }

function entrySize(usd: number, { decimals, limitPrice, tick, lot, takerFeeBps }: IocOrder) {
    const cap = BigInt(Math.round(limitPrice * 1e10)) / tick * tick
    const budget = toRawUnits(usd, 10 + decimals) * 10000n / BigInt(10000 + takerFeeBps)
    if (cap <= 0n || budget < cap * lot) throw Error('invalid_order_size')
    const size = decimal(budget / cap / lot * lot, decimals)
    return { timeInForce: 'IOC', size, price: decimal(cap, 10) }
}

// Lookup precedes sizing. Once we have an order ID, reconcile it without submitting again.
async function executeOrder(context: OrderContext, intent: Intent) {
    const { k, id, usd, poll, assertCanCommit, markPending, record } = context
    const { type, side } = intent
    const symbol = type === 'limit' ? intent.order.symbol : side === 'sell' ? intent.market.symbol : intent.symbol
    const oid = clientOid(id, type === 'limit' ? 'buy' : intent.step)
    const mismatch = type === 'limit' ? 'ioc_metadata_mismatch' : 'market_metadata_mismatch'
    function validate(snap: Order, orderId?: string) {
        const invalidId = orderId === undefined ? !validOrderId(snap.id) : 'id' in snap && snap.id !== orderId
        if (invalidId || ('type' in snap && snap.type !== type) || ('clientOid' in snap && snap.clientOid !== oid) ||
            (type === 'limit' && 'timeInForce' in snap && snap.timeInForce !== 'IOC') ||
            ('symbol' in snap && snap.symbol !== symbol) || ('side' in snap && snap.side !== side)) throw Error(mismatch)
    }
    const prior = await k.getOrderByClientOid(oid, symbol)
    if (prior !== null) {
        markPending()
        validate(prior)
    }
    const request: OrderRequest = { clientOid: oid, side, symbol, type }
    if (type === 'limit') {
        Object.assign(request, entrySize(usd, intent.order))
        if (prior === null) await context.beforeBuy?.()
        assertCanCommit(prior === null)
        markPending()
    } else {
        if (side === 'sell') {
            const { market, remaining, slots } = intent
            const amount = prior === null ? nextSell(validBids((await k.orderbook(symbol))?.bids), remaining, market, slots) : remaining
            request.size = decimal(amount, market.decimals)
        } else request.funds = intent.funds
        if (prior === null) {
            markPending()
            assertCanCommit(false)
        }
    }
    if (side === 'sell') record('kucoin_sell_submitted', { reference: oid, sellSize: request.size })
    else record('kucoin_order_placed', { reference: oid })
    const orderId = prior?.id ?? (await k.placeOrder(request)).orderId
    if (!validOrderId(orderId)) throw Error(mismatch)
    const decimals = type === 'limit' ? intent.order.decimals : side === 'sell' ? intent.market.decimals : undefined
    const progress = decimals === undefined ? undefined : trackOrderFills(prior, request.size!, decimals, side === 'buy')
    const fill = await pollOrder(k, poll, orderId, symbol, snap => validate(snap, orderId), progress)
    if (fill.id !== orderId || fill.symbol !== symbol || fill.side !== side) throw Error(mismatch)
    const filled = progress?.finish(fill)
    if (!progress && (!isDecimal(fill.dealSize) || !isDecimal(fill.dealFunds) || !isDecimal(fill.fee))) throw Error('invalid_order_amount')
    return { orderId, fill, size: request.size, filled }
}

export async function executeIocBuy(context: OrderContext, order: IocOrder) {
    const { orderId, fill, filled: dealSize } = await executeOrder(context, { type: 'limit', side: 'buy', order })
    if (dealSize === 0n) return { orderId, fill: null }
    const funds = Number(fill.dealFunds)
    if (!Number.isFinite(funds) || funds <= 0 || !Number.isFinite(Number(fill.fee))) throw Error('invalid_order_amount')
    if (![order.currency, 'USDT'].includes(fill.feeCurrency)) throw Error('invalid_order_fee')
    const spent = raw(fill.dealFunds, 18) + (fill.feeCurrency === 'USDT' ? raw(fill.fee, 18) : 0n)
    if (spent > toRawUnits(context.usd, 18)) throw Error('buy_budget_exceeded')
    return { orderId, fill }
}

const validOrderId = (id: unknown) => typeof id === 'string' && id.trim() !== ''

const isZeroDecimal = (value: unknown) => typeof value === 'string' && /^0+(?:\.0+)?$/.test(value)

function trackOrderFills(prior: Order | null, size: string, d: number, buy: boolean) {
    const expected = raw(size, d)
    // Active polls can corroborate a reused order's size, but cannot establish it alone.
    const needsTerminalSize = prior !== null && prior.size === undefined
    let reportedSize = prior === null ? expected : undefined
    let filled = 0n, sawFundsOrFee = false

    function observe(snap: Order) {
        if (snap.size !== undefined) {
            const value = raw(snap.size, d)
            if (reportedSize !== undefined && value !== reportedSize) throw Error('order_size_mismatch')
            if (value <= 0n) throw Error('order_size_invalid')
            reportedSize = value
            if (filled > value) throw Error('order_size_exceeded')
        }
        if ('dealSize' in snap) {
            const value = raw(snap.dealSize, d)
            if (reportedSize !== undefined && value > reportedSize) throw Error('order_size_exceeded')
            if (value < filled) throw Error('ioc_fill_mismatch')
            filled = value
        }
        sawFundsOrFee ||= ('dealFunds' in snap && !isZeroDecimal(snap.dealFunds)) || ('fee' in snap && !isZeroDecimal(snap.fee))
    }

    function finish(fill: Order) {
        if (needsTerminalSize && fill.size === undefined) throw Error('order_size_missing')
        if (!('dealSize' in fill)) throw Error('ioc_fill_mismatch')
        observe(fill)
        // A sell may fill partially (market order remainder cancelled); the caller accounts the actual dealSize.
        if (!buy && (reportedSize !== expected || filled > expected)) throw Error('sell_fill_mismatch')
        if (!isDecimal(fill.fee)) throw Error('invalid_order_fee')
        if (!isDecimal(fill.dealFunds)) throw Error('invalid_order_funds')
        if (filled === 0n && sawFundsOrFee) throw Error('ioc_fill_mismatch')
        return filled
    }
    if (prior !== null) observe(prior)
    return { observe, finish }
}

export async function buyWithFunds(context: OrderContext, symbol: string, step: string, funds: string) {
    return (await executeOrder(context, {type:'market', side:'buy', symbol, step, funds})).fill
}

// Includes partial-fill follow-ups, each with its own clientOid.
export const MAX_SELL_ORDERS = 6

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

// Account for actual fills. Stop at dust, or report exact proceeds and unsold inventory at the limit.
export async function sellCredited(context: OrderContext, market: SellMarket, credited: bigint) {
    return (await sellCreditedDetailed(context, market, credited)).netUsdtRaw
}

export async function sellCreditedDetailed(context: OrderContext, market: SellMarket, credited: bigint) {
    const { decimals, lot } = market
    const seen = new Set<string>()
    let remaining = credited, total = 0n, batches = 0
    for (let n = 1; n <= MAX_SELL_ORDERS; n++) {
        const sellable = floorToLot(remaining, lot)
        if (belowSellMinimum(sellable, market)) break
        const step = n === 1 ? 'sell' : 'sell' + n
        const slots = Math.max(1, maxSells - batches)
        const { orderId, fill, size, filled: dealt } = await executeOrder(context,
            { type: 'market', side: 'sell', step, market, remaining: sellable, slots })
        if (dealt === undefined || !size || seen.has(orderId)) throw Error('sell_fill_mismatch')
        seen.add(orderId)
        const requested = raw(size, decimals)
        if (dealt > requested) throw Error('sell_fill_mismatch')
        const net = dealt > 0n ? marketSellProceeds(fill) : 0n
        remaining -= dealt
        total += net
        if (dealt === requested) batches++
        if (remaining > 0n || n > 1) context.record('sell_slice_filled', { reference: clientOid(context.id, step),
            sellSize: decimal(dealt, decimals), netUsdt: decimal(net, 18), remainingSize: decimal(remaining, decimals) })
    }
    if (!belowSellMinimum(floorToLot(remaining, lot), market) || total <= 0n)
        throw new SellIncompleteError(remaining, total, decimals)
    return { netUsdtRaw: total, remainingRaw: remaining }
}
