import { isOrderNotFound } from './errors.ts'
import type { ExchangePort, OrderRequest, Order } from '../core/ports.ts'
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
export type Levels = readonly (readonly (number | string)[])[]
export interface L2Orderbook { asks: Levels; bids: Levels }

export interface SpotExchange extends ExchangePort {
    market(symbol:string):Promise<MarketRules>
    network(currency:string):Promise<NetworkStatus|null>
    mid(symbol:string):Promise<number>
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
