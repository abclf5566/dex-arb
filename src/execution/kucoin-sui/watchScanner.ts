import { fetchSuiMarket, marketRules, planMarketQuote } from './marketPlan.ts'
import { fetchSuiReplenishMarket } from './suiReplenishPlan.ts'
import * as clients from '../../strategies/kucoin-sui-arb/clients.ts'
import { validateTokenGate, prepareQuote } from '../../strategies/kucoin-sui-arb/evaluator.ts'
import { verifyTokenIdentity } from '../../rules/validation.ts'
import type {ResolvedSuiTarget as Target} from './types.ts'
type Path=1|2
type MetadataCache=Map<string,[Awaited<ReturnType<typeof clients.fetchKucoinCurrencySui>>,Awaited<ReturnType<typeof clients.fetchKucoinSymbol>>]>
type Candidate={target:Target;path:Path;edge:number}
export async function scan(targets:Target[],paths:Path[],usd:number,threshold:number,api:typeof clients,
            signal:AbortSignal,cache:MetadataCache,concurrency:number,atomicDepositPtb=false){
    // Bound simultaneous KuCoin GETs per tick to `concurrency`, including metadata pairs fetched together.
    let active=0
    const waiting:(()=>void)[]=[]
    async function kucoin<T>(read:()=>Promise<T>):Promise<T>{
        if(active>=concurrency) await new Promise<void>(resolve=>waiting.push(resolve))
        else active++
        try { return await read() }
        finally {
            const next=waiting.shift()
            if(next) next()
            else active--
        }
    }
    // Coalesce the two native-market reads for this tick only, including their failures.
    function once<T>(read: (symbol: string) => Promise<T>) {
        let result: Promise<T> | undefined
        return (symbol: string) => result ??= kucoin(() => read(symbol))
    }
    const native = { ...api, fetchKucoinCurrencySui: once(api.fetchKucoinCurrencySui),
        fetchKucoinSymbol: once(api.fetchKucoinSymbol), fetchKucoinOrderbook: once(api.fetchKucoinOrderbook) }
    const [suiPriceUsd, sui, replenish] = await Promise.all([
        kucoin(()=>api.fetchKucoinMidPrice('SUI-USDT')),
        atomicDepositPtb && paths.includes(1) ? fetchSuiMarket(native).catch(() => undefined) : undefined,
        // Path 2 closes SUI -> SUI, so its edge needs the SUI buy-back book and KuCoin SUI withdrawal settings.
        paths.includes(2) ? fetchSuiReplenishMarket(native).catch(() => undefined) : undefined
    ])
    let best:Candidate|undefined, failedAssets=0, cacheHits=0,cacheMisses=0, skippedNoRoute=0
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
        const data=await Promise.all([
            cached??Promise.all([kucoin(()=>api.fetchKucoinCurrencySui(symbol)),kucoin(()=>api.fetchKucoinSymbol(kucoinSymbol))]),
            kucoin(()=>api.fetchKucoinOrderbook(kucoinSymbol))]).catch(() => undefined)
        if (!data) { failedAssets++; continue }
        const [[chain,info],book] = data
        if(signal.aborted)return
        const gate=validateTokenGate(target,chain,info)
        if(!chain||!gate.ok||!verifyTokenIdentity('sui',target,{...target,coinType:chain.contractAddress}).ok) continue
        const input={gate,token:symbol,tradeSizeUsd:usd,suiPriceUsd,asks:book.asks,bids:book.bids,
            withdrawalMinFeeTokens:Number(chain.withdrawalMinFee),withdrawalMinSize:Number(chain.withdrawalMinSize)}
        for(const path of paths){
            if(signal.aborted) break
            if (path === 1 && atomicDepositPtb && !sui) continue
            if (path === 2 && !replenish) continue
            let rules
            try { rules = marketRules(info, target.decimals, path === 2) }
            catch { continue }
            if (!cached) cache.set(symbol, [chain, info])
            const request = prepareQuote(input, target, path)
            if (!request) continue
            const quote = await api.fetchAftermathQuote(request.coinIn, request.coinOut, request.amount).catch(()=>null)
            if (!quote || quote.coinOutRaw <= 0n || !quote.protocols.length) { skippedNoRoute++; continue }
            let result
            try {
                result = planMarketQuote({ path, input, target, outputRaw: quote.coinOutRaw, rules, chain, sui, replenish })
            } catch { continue }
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
    return {bestByPath,winnerByPath,best,failedAssets,skippedNoRoute,suiPriceUsd,cacheHits,cacheMisses}
}
