import { isDecimal } from '../core/amounts.ts'
import type {NetworkStatus, SpotExchange} from './baseExchange.ts'

export const feeTTL={market:30*60_000,withdraw:5*60_000,status:30_000}
export function cachedRead<T>(ttl:number,read:(key:string)=>Promise<T>,clock=Date.now) {
    const cache=new Map<string,{until:number,value:Promise<T>}>()
    return (key:string)=>{
        const now=clock(), old=cache.get(key)
        if(old && now<old.until && old.until-now<=ttl)return old.value
        const value=Promise.resolve().then(()=>read(key)).then(result=>{
            if(clock()>=now+ttl)throw Error('fee_expired')
            return result
        })
        cache.set(key,{until:now+ttl,value})
        value.catch(()=>{if(cache.get(key)?.value===value)cache.delete(key)})
        return value
    }
}
export function fixedFee(fixed:unknown,percent:unknown) {
    if(typeof percent!=='string' || !/^0(?:\.0+)?%?$/.test(percent))return ''
    return isDecimal(fixed) && Number.isFinite(+fixed) && +fixed>0 ? fixed : ''
}
export function tradeRate(maker:unknown,taker:unknown) {
    if(typeof taker!=='string'|| !/^0\.\d{1,30}$/.test(taker))throw Error('invalid_taker_fee')
    const digits=taker.slice(2)
    const takerFeeBps=Number(digits.padEnd(4,'0').slice(0,4))+Number(/[1-9]/.test(digits.slice(4)))
    if(takerFeeBps<1 || takerFeeBps>1000)throw Error('unsupported_taker_fee')
    const makerFeeRate=typeof maker==='string' && /^-?\d+(?:\.\d+)?$/.test(maker) ? maker : undefined
    return {makerFeeRate,takerFeeRate:taker,takerFeeBps,tradeSource:'account' as const}
}
type TradeRate=ReturnType<typeof tradeRate>
export type CurrencyNetwork = { currency: string; chains?: Pick<NetworkStatus, 'chainId' | 'contractAddress' | 'isDepositEnabled' | 'isWithdrawEnabled'>[] }
export function currencyNetworks<I, C extends { coin: string }>(coins: (invoke: I) => Promise<C[]>, chains: (coin: C) => CurrencyNetwork['chains']) {
    return async (invoke: I) => (await coins(invoke)).map(c => ({ currency: c.coin, chains: chains(c) }))
}
export interface FeeSource {
    currencies?(): Promise<CurrencyNetwork[]>
    network?(symbol:string): Promise<NetworkStatus | null>
    trade(symbol:string): Promise<TradeRate>
    withdraw?(symbol:string, single:boolean): Promise<{fee:string; min?:string}>
}

// Report successful reads independently of the configured source. Never log raw exchange responses.
export function observeFees(api:Pick<SpotExchange,'network'|'market'>,log:(event:string,data:object)=>void) {
    const seen=new Map<string,string>()
    function emit(key:string,data:object) {
        const value=JSON.stringify(data)
        if(seen.get(key)===value)return
        seen.set(key,value)
        log('fee_observed',data)
    }
    return {
        async fetchKucoinSymbol(symbol:string) {
            const info=await api.market(symbol)
            if(info.tradeSource)emit('t:'+symbol,{symbol,kind:'trade',source:info.tradeSource,
                takerFeeBps:info.takerFeeBps,feeCategory:info.feeCategory,makerFeeRate:info.makerFeeRate,takerFeeRate:info.takerFeeRate})
            return info
        },
        async fetchKucoinCurrencySui(symbol:string) {
            const chain=await api.network(symbol)
            if(chain?.withdrawalSource)emit('w:'+symbol,{symbol,kind:'withdraw',source:chain.withdrawalSource,
                network:chain.chainId,fixed:chain.withdrawalMinFee,minimum:chain.withdrawalMinSize,enabled:chain.isWithdrawEnabled})
            return chain
        }
    }
}
