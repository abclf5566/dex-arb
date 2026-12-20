import * as clients from '../../strategies/kucoin-sui-arb/clients.ts'
import { SUI_TOKEN, toRawUnits } from '../../strategies/kucoin-sui-arb/tokens.ts'
import { evaluatePath1, evaluatePath2, prepareBuy, validateTokenGate } from '../../strategies/kucoin-sui-arb/calculator.ts'
import { verifyTokenIdentity } from '../../rules/ironRules.ts'
import type {ResolvedSuiTarget as Target} from './types.ts'
type Path=1|2
type MetadataCache=Map<string,[Awaited<ReturnType<typeof clients.fetchKucoinCurrencySui>>,Awaited<ReturnType<typeof clients.fetchKucoinSymbol>>]>
type Candidate={target:Target;path:Path;edge:number}
export async function scan(targets:Target[],paths:Path[],usd:number,threshold:number,api:typeof clients,
            signal:AbortSignal,cache:MetadataCache,concurrency:number){
    const suiPriceUsd=await api.fetchKucoinMidPrice('SUI-USDT')
    let best:Candidate|undefined, cacheHits=0,cacheMisses=0, skippedNoRoute=0
    const bestByPath:Partial<Record<Path,Candidate>>={},winnerByPath:typeof bestByPath={}
    let index=0
    async function worker(){
      while(index<targets.length){
        const target=targets[index++]
        if(signal.aborted) break
        const {symbol,coinType,decimals,kucoinSymbol}=target
        const cached=cache.get(symbol)
        if(cached) cacheHits++
        else cacheMisses++
        const [[chain,info],book]=await Promise.all([
            cached??Promise.all([api.fetchKucoinCurrencySui(symbol),api.fetchKucoinSymbol(kucoinSymbol)]),
            api.fetchKucoinOrderbook(kucoinSymbol)])
        if(signal.aborted)return
        cache.set(symbol,[chain,info])
        const gate=validateTokenGate(target,chain,info)
        if(!chain||!gate.ok||!verifyTokenIdentity('sui',target,{...target,coinType:chain.contractAddress}).ok) continue
        const input={gate,token:symbol,tradeSizeUsd:usd,suiPriceUsd,...book,
            withdrawalMinFeeTokens:Number(chain.withdrawalMinFee),withdrawalMinSize:Number(chain.withdrawalMinSize)}
        for(const path of paths){
            if(signal.aborted) break
            let edge:number, executable=true
            if(path===1){
                const buy=prepareBuy(input)
                if(buy.status!=='ok'||buy.netTokenToDex<input.withdrawalMinSize) continue
                const quote=await api.fetchAftermathQuote(coinType,SUI_TOKEN.coinType,toRawUnits(buy.netTokenToDex,decimals)).catch(()=>null)
                if(!quote||quote.coinOutRaw<=0n||!quote.protocols.length){ skippedNoRoute++; continue }
                const result=evaluatePath1({...input,dexSuiOut:Number(quote.coinOutRaw)/1e9})
                if(result.status!=='ok') continue
                edge=result.netProfitBpsRoundTripUsdt
                executable=result.executable
            } else {
                const quote=await api.fetchAftermathQuote(SUI_TOKEN.coinType,coinType,toRawUnits(usd/suiPriceUsd,9)).catch(()=>null)
                if(!quote||quote.coinOutRaw<=0n||!quote.protocols.length){ skippedNoRoute++; continue }
                const result=evaluatePath2({...input,tokenOutDex:Number(quote.coinOutRaw)/10**decimals})
                if(result.status!=='ok') continue
                edge=result.netProfitBpsRaw
            }
            if(!Number.isFinite(edge)) continue
            if(!best||edge>best.edge) best={target,path,edge}
            if(edge>(bestByPath[path]?.edge??-Infinity)) bestByPath[path]={target,path,edge}
            const winner=winnerByPath[path]
            if(executable&&edge>=threshold&&(!winner||edge>winner.edge)) winnerByPath[path]={target,path,edge}
        }
      }
      }
    await Promise.all(Array.from({length:Math.min(targets.length,concurrency)},worker))
    return {bestByPath,winnerByPath,best,skippedNoRoute,suiPriceUsd,cacheHits,cacheMisses}
}
