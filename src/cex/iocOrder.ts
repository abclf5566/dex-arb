import type { ExchangePort } from '../core/ports.ts'
import { toRawUnits } from '../strategies/kucoin-sui-arb/tokens.ts'
import { decimal, isDecimal, raw } from '../execution/kucoin-sui/amounts.ts'
import { pollOrder } from './baseExchange.ts'
import { clientOid } from '../core/ledger.ts'
import type { Order } from '../core/ports.ts'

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

export async function executeIocBuy(context: OrderContext, order: IocOrder) {
    const { k, id, usd, poll, assertCanCommit, markPending, record } = context
    const { symbol, currency, decimals, limitPrice, tick, lot, takerFeeBps } = order
    const side = 'buy'
    const oid = clientOid(id, side)
    const prior = await k.getOrderByClientOid(oid, symbol)
    if (prior !== null) {
        markPending()
        assertIocMetadata(prior, oid, symbol, side)
    }
    const cap = BigInt(Math.round(limitPrice * 1e10)) / tick * tick
    const budget = toRawUnits(usd, 10 + decimals) * 10000n / BigInt(10000 + takerFeeBps)
    if (cap <= 0n || budget < cap * lot) throw Error('invalid_order_size')
    const size = decimal(budget / cap / lot * lot, decimals)
    if (!prior) await context.beforeBuy?.()
    assertCanCommit(prior === null)
    markPending()
    record('kucoin_order_placed', { reference: oid })
    const orderId = prior?.id ?? (await k.placeOrder({
        clientOid: oid, side, symbol, type: 'limit', timeInForce: 'IOC', size, price: decimal(cap, 10)
    })).orderId
    if (!validOrderId(orderId)) throw Error('ioc_metadata_mismatch')
    const progress = trackOrderFills(prior, size, decimals, true)
    const fill = await pollOrder(k, poll, orderId, symbol, snap => assertIocMetadata(snap, oid, symbol, side, orderId), progress)
    if (fill.id !== orderId || fill.symbol !== symbol || fill.side !== side) throw Error('ioc_metadata_mismatch')
    const dealSize = progress.finish(fill)
    if (dealSize === 0n) return { orderId, fill: null }
    const funds = Number(fill.dealFunds)
    if (!Number.isFinite(funds) || funds <= 0 || !Number.isFinite(Number(fill.fee))) throw Error('invalid_order_amount')
    if (![currency, 'USDT'].includes(fill.feeCurrency)) throw Error('invalid_order_fee')
    const spent = raw(fill.dealFunds, 18) + (fill.feeCurrency === 'USDT' ? raw(fill.fee, 18) : 0n)
    if (spent > toRawUnits(usd, 18)) throw Error('buy_budget_exceeded')
    return { orderId, fill }
}

export const validOrderId = (id: unknown) => typeof id === 'string' && id.trim() !== '';

function assertIocMetadata(snap: Order, oid: string, symbol: string, side: string, orderId?: string) {
    // A reused order's lookup supplies the ID that all subsequent polls must match.
    const invalidId = orderId === undefined ? !validOrderId(snap.id) : 'id' in snap && snap.id !== orderId;
    if (('timeInForce' in snap && snap.timeInForce !== 'IOC') || ('type' in snap && snap.type !== 'limit') ||
        ('clientOid' in snap && snap.clientOid !== oid) || invalidId ||
        ('symbol' in snap && snap.symbol !== symbol) || ('side' in snap && snap.side !== side)) throw Error('ioc_metadata_mismatch');
}

const isZeroDecimal = (value: unknown) => typeof value === 'string' && /^0+(?:\.0+)?$/.test(value);

export function trackOrderFills(prior: Order | null, size: string, d: number, buy: boolean) {
    const expected = raw(size, d);
    // Active polls can corroborate a reused order's size, but cannot establish it alone.
    const needsTerminalSize = prior !== null && prior.size === undefined;
    let reportedSize = prior === null ? expected : undefined;
    let filled = 0n, sawFundsOrFee = false;

    function observe(snap: Order) {
        if (snap.size !== undefined) {
            const value = raw(snap.size, d);
            if (reportedSize !== undefined && value !== reportedSize) throw Error('order_size_mismatch');
            if (value <= 0n) throw Error('order_size_invalid');
            reportedSize = value;
            if (filled > value) throw Error('order_size_exceeded');
        }
        if ('dealSize' in snap) {
            const value = raw(snap.dealSize, d);
            if (reportedSize !== undefined && value > reportedSize) throw Error('order_size_exceeded');
            if (value < filled) throw Error('ioc_fill_mismatch');
            filled = value;
        }
        sawFundsOrFee ||= ('dealFunds' in snap && !isZeroDecimal(snap.dealFunds)) || ('fee' in snap && !isZeroDecimal(snap.fee));
    }

    function finish(fill: Order) {
        if (needsTerminalSize && fill.size === undefined) throw Error('order_size_missing');
        if (!('dealSize' in fill)) throw Error('ioc_fill_mismatch');
        observe(fill);
        // A sell may fill partially (market order remainder cancelled); the caller accounts the actual dealSize.
        if (!buy && (reportedSize !== expected || filled > expected)) throw Error('sell_fill_mismatch');
        if (!isDecimal(fill.fee)) throw Error('invalid_order_fee');
        if (!isDecimal(fill.dealFunds)) throw Error('invalid_order_funds');
        if (filled === 0n && sawFundsOrFee) throw Error('ioc_fill_mismatch');
        return filled;
    }
    if (prior !== null) observe(prior);
    return { observe, finish };
}
