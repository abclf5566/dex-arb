import type { ExchangePort } from '../../core/ports.ts'
import { toRawUnits } from '../../strategies/kucoin-sui-arb/tokens.ts'
import { decimal, floorToLot, isDecimal, raw } from './amounts.ts'
import { isKucoinOrderNotFoundError } from './kucoinPrivateClient.ts'
import { clientOid } from './ledger.ts'
import type { Order } from './types.ts'

const MAX_GET_ORDER_NOT_FOUND_RETRIES = 5

export interface OrderContext {
    k: ExchangePort
    id: string
    usd: number
    poll: <T>(read: () => Promise<T | undefined>) => Promise<T>
    assertCanCommit: (newBuy: boolean) => void
    beforeBuy?: () => Promise<void>
    markPending: () => void
    record: (state: 'kucoin_order_placed' | 'kucoin_sell_submitted', extra: { reference: string }) => void
}

type IocOrder = {
    currency: string
    symbol: string
    decimals: number
    limitPrice: number
    tick: bigint
    lot: bigint
    takerFeeBps: number
} & ({ side: 'buy'; tokens?: never } | { side: 'sell'; tokens: string })

export async function executeIocOrder(context: OrderContext, order: IocOrder) {
    const { k, id, usd, poll, assertCanCommit, markPending, record } = context
    const { side, symbol, currency, decimals, limitPrice, tick, lot, takerFeeBps, tokens } = order
    const buy = side === 'buy'
    const oid = clientOid(id, side)
    const prior = await k.getOrderByClientOid(oid, symbol)
    if (prior !== null) {
        markPending()
        assertIocMetadata(prior, oid, symbol, side)
    }
    const { cap, size } = orderBounds(limitPrice, buy, 0, tick, lot, usd, decimals, takerFeeBps, tokens)
    if (buy && !prior) await context.beforeBuy?.()
    assertCanCommit(buy && prior === null)
    markPending()
    record(buy ? 'kucoin_order_placed' : 'kucoin_sell_submitted', { reference: oid })
    const orderId = prior?.id ?? (await k.placeOrder({
        clientOid: oid, side, symbol, type: 'limit', timeInForce: 'IOC', size, price: decimal(cap, 10)
    })).orderId
    if (!validOrderId(orderId)) throw Error('ioc_metadata_mismatch')
    const progress = trackOrderFills(prior, size, decimals, buy)
    const fill = await pollOrder(k, poll, orderId, symbol, snap => assertIocMetadata(snap, oid, symbol, side, orderId), progress)
    if (fill.id !== orderId || fill.symbol !== symbol || fill.side !== side) throw Error('ioc_metadata_mismatch')
    const dealSize = progress.finish(fill)
    if (buy && dealSize === 0n) return { orderId, fill: null }
    const funds = Number(fill.dealFunds)
    if (!Number.isFinite(funds) || funds <= 0 || !Number.isFinite(Number(fill.fee))) throw Error('invalid_order_amount')
    if (buy) {
        if (![currency, 'USDT'].includes(fill.feeCurrency)) throw Error('invalid_order_fee')
        const spent = raw(fill.dealFunds, 18) + (fill.feeCurrency === 'USDT' ? raw(fill.fee, 18) : 0n)
        if (spent > toRawUnits(usd, 18)) throw Error('buy_budget_exceeded')
    } else if (fill.feeCurrency !== 'USDT') throw Error('sell_fill_mismatch')
    return { orderId, fill }
}

export const validOrderId = (id: unknown) => typeof id === 'string' && id.trim() !== '';

export function assertIocMetadata(snap: Order, oid: string, symbol: string, side: string, orderId?: string) {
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
        if (!buy && (reportedSize !== expected || filled !== expected)) throw Error('sell_fill_mismatch');
        if (!isDecimal(fill.fee)) throw Error('invalid_order_fee');
        if (!isDecimal(fill.dealFunds)) throw Error('invalid_order_funds');
        if (filled === 0n && sawFundsOrFee) throw Error('ioc_fill_mismatch');
        return filled;
    }
    if (prior !== null) observe(prior);
    return { observe, finish };
}

export function orderBounds(price:number, buy:boolean, slippage:number, tick:bigint, lot:bigint,
    usd:number, d:number, takerFeeBps:number, tokens?:string) {
    const limit = price * (1 + (buy ? 1 : -1) * slippage / 10000);
    // Zero slippage receives a snapped price. Recover its raw integer before directional tick rounding.
    const bound = BigInt((slippage === 0 ? Math.round : buy ? Math.floor : Math.ceil)(limit * 1e10));
    const cap = (buy ? bound : bound + tick - 1n) / tick * tick;
    const effectiveBudgetRaw = toRawUnits(usd, 10 + d) * 10000n / BigInt(10000 + takerFeeBps);
    if (cap <= 0n) throw Error();
    const sizeRaw = tokens !== undefined ? floorToLot(raw(tokens, d), lot) : effectiveBudgetRaw / cap / lot * lot;
    const size = decimal(sizeRaw, d);
    if (sizeRaw <= 0n)
        throw Error();
    return { cap, size }
}

export function pollOrder(k: ExchangePort, poll: OrderContext['poll'], orderId: string, symbol:string,
    validate: (snap: Order) => void, progress?: ReturnType<typeof trackOrderFills>) {
    let notFoundCount = 0
    return poll(async () => {
        let snapshot
        try {
            snapshot = await k.getOrder(orderId,symbol)
        } catch (error) {
            if (!isKucoinOrderNotFoundError(error) || ++notFoundCount > MAX_GET_ORDER_NOT_FOUND_RETRIES) throw error
            return undefined
        }
        notFoundCount = 0
        validate(snapshot)
        if (snapshot.isActive === false) return snapshot
        progress?.observe(snapshot)
    })
}
