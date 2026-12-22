import * as clients from '../../strategies/kucoin-sui-arb/clients.ts'
import { validateTokenGate, prepareQuote, evaluateQuote } from '../../strategies/kucoin-sui-arb/evaluator.ts'
import { verifyTokenIdentity } from '../../rules/validation.ts'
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
        const {symbol,kucoinSymbol}=target
        const cached=cache.get(symbol)
        if(cached) cacheHits++
        else cacheMisses++
        const [[chain,info],book]=await Promise.all([
            cached??Promise.all([api.fetchKucoinCurrencySui(symbol),api.fetchKucoinSymbol(kucoinSymbol)]),
            api.fetchKucoinOrderbook(kucoinSymbol)])
        if(signal.aborted)return
        if(chain&&info)cache.set(symbol,[chain,info])
        const gate=validateTokenGate(target,chain,info)
        if(!chain||!gate.ok||!verifyTokenIdentity('sui',target,{...target,coinType:chain.contractAddress}).ok) continue
        const input={gate,token:symbol,tradeSizeUsd:usd,suiPriceUsd,asks:book.asks,bids:book.bids,
            withdrawalMinFeeTokens:Number(chain.withdrawalMinFee),withdrawalMinSize:Number(chain.withdrawalMinSize)}
        for(const path of paths){
            if(signal.aborted) break
            const request = prepareQuote(input, target, path)
            if (!request) continue
            const quote = await api.fetchAftermathQuote(request.coinIn, request.coinOut, request.amount).catch(()=>null)
            if (!quote || quote.coinOutRaw <= 0n || !quote.protocols.length) { skippedNoRoute++; continue }
            const result = evaluateQuote(input, target, path, quote.coinOutRaw)
            if (!result) continue
            const { scanEdge: edge, executable } = result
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
