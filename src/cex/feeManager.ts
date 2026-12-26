import { tradingFee } from './unified.ts'
import type {SpotExchange} from './baseExchange.ts'
import {privateApi,type ClientOptions} from './ccxtFactory.ts'
import {runRequest} from './rateLimiter.ts'
import type {GateCall} from './gateApi.ts'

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
    return typeof fixed==='string' && /^\d+(?:\.\d+)?$/.test(fixed) && Number.isFinite(+fixed) && +fixed>0 ? fixed : ''
}
export function tradeRate(maker:unknown,taker:unknown) {
    if(typeof taker!=='string'|| !/^0\.\d{1,30}$/.test(taker))throw Error('invalid_taker_fee')
    const digits=taker.slice(2)
    const takerFeeBps=Number(digits.padEnd(4,'0').slice(0,4))+Number(/[1-9]/.test(digits.slice(4)))
    if(takerFeeBps<1 || takerFeeBps>1000)throw Error('unsupported_taker_fee')
    const makerFeeRate=typeof maker==='string' && /^-?\d+(?:\.\d+)?$/.test(maker) ? maker : undefined
    return {makerFeeRate,takerFeeRate:taker,takerFeeBps,tradeSource:'account' as const}
}
export type TradeRate=ReturnType<typeof tradeRate>
export function kucoinFees(options:ClientOptions) {
    let client:ReturnType<typeof privateApi<'kucoin'>>|undefined
    return async(symbol:string)=>{
        if(!/^[A-Z0-9]+-USDT$/.test(symbol))throw Error('invalid_fee_pair')
        const api=await (client??=privateApi('kucoin',options.proxyUrl,process.env,options).catch(e=>{client=undefined;throw e}))
        const response=await runRequest('read',()=>tradingFee(api,symbol),options)
        const rows=response.data
        if(response.code!=='200000'||!Array.isArray(rows)||rows.length!==1||rows[0].symbol!==symbol)throw Error('kucoin_fee_missing')
        return tradeRate(rows[0].makerFeeRate,rows[0].takerFeeRate)
    }
}
export async function gateFees(call:GateCall,symbol:string) {
    if(!/^[A-Z0-9]+-USDT$/.test(symbol))throw Error('invalid_fee_pair')
    const row=await call<{maker_fee:string;taker_fee:string}>('/wallet/fee',{currency_pair:symbol.replace('-','_')},true)
    return tradeRate(row.maker_fee,row.taker_fee)
}
export type GateTerms={currency:string;withdraw_fix?:string;withdraw_percent?:string;withdraw_amount_mini?:string
    withdraw_fix_on_chains?:Record<string,string>;withdraw_percent_on_chains?:Record<string,string>}
export function gateTerms(row:GateTerms,single:boolean) {
    const fixed=row.withdraw_fix_on_chains?.SUI ?? (single ? row.withdraw_fix : undefined)
    const rate=row.withdraw_percent_on_chains?.SUI ?? (single ? row.withdraw_percent : undefined)
    return {fee:fixedFee(fixed,rate),min:row.withdraw_amount_mini}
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
