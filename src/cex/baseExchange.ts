import { isOrderNotFound } from './errors.ts'
import type { Levels, ExchangePort, OrderRequest, Order } from '../core/ports.ts'
import type { Venue } from './registry.ts'
import { raw } from '../core/amounts.ts'
import { quantize } from './precision.ts'

export interface NetworkStatus {
  precision?: number
  withdrawPrecision?: number
  depositMinSize?: string | number | null
  chainId: string
  contractAddress: string
  isDepositEnabled: boolean
  isWithdrawEnabled: boolean
  withdrawalSource?: 'account'|'public'|'estimated'|'missing'
  withdrawFeeRate?: string
  withdrawalMinFee: string | number
  withdrawalMinSize: string | number
}
export interface MarketRules {
  enableTrading: boolean
  feeCategory: number
  tradeExpiresAt?: number
  tradeSource?: 'account'|'public'|'category'
  makerFeeRate?: string
  takerFeeRate?: string
  takerFeeBps?: number
  priceIncrement?: string
  baseIncrement?: string
  baseMinSize?: string
  quoteMinSize?: string
  quoteIncrement?: string
  minFunds?: string
}
export type { Levels }
export interface L2Orderbook { asks: Levels; bids: Levels }

export interface SpotExchange extends ExchangePort {
    market(symbol:string):Promise<MarketRules>
    network(currency:string):Promise<NetworkStatus|null>
    mid(symbol:string):Promise<number>
    // Read-only lookup of a past order by exchange ID, still bound to its client ID.
    findOrder?(symbol:string, oid:string, id:string):Promise<Order|null>
}

export async function accountTotal(k: Pick<ExchangePort, 'getAccounts'>, currency: string) {
    return totalBalance(await k.getAccounts(currency), currency)
}
export function totalBalance(accounts: Awaited<ReturnType<ExchangePort['getAccounts']>>, currency: string) {
    return accounts.filter(a => a.currency === currency && ['main', 'trade'].includes(a.type))
        .reduce((sum, a) => sum + raw(a.balance ?? a.available, 18), 0n)
}

// A plan and its order must use the same precision snapshot. The engine creates a new adapter per execution.
export function orderRules(read:SpotExchange['market'], live:boolean) {
    const rules=new Map<string,MarketRules>()
    async function market(symbol:string) {
        const info=await read(symbol)
        if (live && (!info.baseIncrement || !info.priceIncrement || !info.quoteIncrement)) throw Error('invalid_increment')
        rules.set(symbol,info)
        return info
    }
    async function prepare(order:OrderRequest) {
        const info=rules.get(order.symbol) ?? await market(order.symbol)
        if (!info.enableTrading) throw Error('market_closed')
        const snapped=quantize(order,info)
        return {snapped,info}
    }
    return {market,prepare}
}

// Venues that must send an already aligned plan and need the original client ID to validate later snapshots.
export function contextualOrders(venue: Venue, live: boolean, read: SpotExchange['market'],
    lookup: (symbol: string, oid: string, id?: string) => Promise<Order | null>,
    submit: (order: OrderRequest, info: MarketRules) => Promise<string | undefined>,
    onMiss?: (status: number, code: string) => void) {
    const { market, prepare } = orderRules(read, live)
    const byId = new Map<string, { symbol: string; oid: string }>()
    return {
        market,
        findOrder: (symbol: string, oid: string, id: string) => lookup(symbol, oid, id),
        async getOrderByClientOid(oid, symbol) {
            if (!symbol) throw Error('missing_pair')
            try {
                const found = await lookup(symbol, oid)
                if (found) byId.set(found.id, { symbol, oid })
                return found
            } catch (error) {
                if (!isOrderNotFound(error)) throw error
                onMiss?.(error.status, error.code)
                return null
            }
        },
        async getOrder(id) {
            const ctx = byId.get(id)
            if (!ctx) throw Error(venue + '_order_context')
            const found = await lookup(ctx.symbol, ctx.oid, id)
            if (!found) throw Error(venue + '_order_not_found')
            return found
        },
        async placeOrder(order) {
            const { info, snapped } = await prepare(order)
            const amount = snapped.size ?? snapped.funds!
            const value = snapped.funds ? Number(snapped.funds) : snapped.price ? Number(amount) * Number(snapped.price) : undefined
            if ((snapped.size && Number(amount) < Number(info.baseMinSize)) ||
                (value !== undefined && (!Number.isFinite(value) || value < Number(info.minFunds)))) throw Error(venue + '_below_minimum')
            if (raw(amount, 18) !== raw((order.size ?? order.funds)!, 18) ||
                order.price && raw(order.price, 18) !== raw(snapped.price!, 18)) throw Error(venue + '_rules_changed')
            const orderId = await submit(snapped, info)
            if (!orderId) throw Error(venue + '_missing_order_id')
            byId.set(orderId, { symbol: order.symbol, oid: order.clientOid })
            return { orderId }
        }
    } satisfies Pick<SpotExchange, 'market' | 'findOrder' | 'getOrderByClientOid' | 'getOrder' | 'placeOrder'>
}

const MAX_GET_ORDER_NOT_FOUND_RETRIES = 5
type Poll = <T>(read:()=>Promise<T|undefined>)=>Promise<T>
export function pollOrder(k: ExchangePort, poll: Poll, orderId: string, symbol:string,
    validate: (snap: Order) => void, progress?: {observe:(order:Order)=>void}) {
    let notFoundCount = 0
    return poll(async () => {
        let snapshot
        try {
            snapshot = await k.getOrder(orderId,symbol)
        } catch (error) {
            if (!isOrderNotFound(error) || ++notFoundCount > MAX_GET_ORDER_NOT_FOUND_RETRIES) throw error
            return undefined
        }
        notFoundCount = 0
        validate(snapshot)
        if (snapshot.isActive === false) return snapshot
        progress?.observe(snapshot)
    })
}
