import { filterTiersByDepth, generateCandidateTiers, passesDepthSafety, selectOptimalTier, validateSizingConfig } from '../../core/dynamicSizing.ts'
import { single, summary, type Choice, type Curve } from '../../core/routing.ts'
import { fetchSuiMarket, marketRules, planMarketQuote } from './marketPlan.ts'
import { fetchSuiReplenishMarket } from './suiReplenishPlan.ts'
import * as clients from '../../strategies/kucoin-sui-arb/clients.ts'
import { validateTokenGate, prepareQuote } from '../../strategies/kucoin-sui-arb/calculator.ts'
import { verifyTokenIdentity } from '../../rules/validation.ts'
import { SUI_GAS_SUI, SUI_TOKEN } from '../../strategies/kucoin-sui-arb/tokens.ts'
import type {ResolvedSuiTarget as Target} from './types.ts'
type Path=1|2
type MetadataCache=Map<string,Awaited<ReturnType<typeof clients.fetchKucoinSymbol>>>
type Candidate={target:Target;path:Path;edge:number;usd:number;profit:number}
export type Route = Curve & {target:Target}
export type ScanOptions={venue?:string;cash?:number;nativeMist?:bigint;compare?:boolean;
    depthSafetyMultiplier?:number;depthBandBps?:number;tierFractions?:readonly number[]}
export async function scan(targets:Target[],paths:Path[],usd:number,threshold:number,api:typeof clients,
            signal:AbortSignal,cache:MetadataCache,concurrency:number,atomicDepositPtb=false,options:ScanOptions={}){
    const sizing=validateSizingConfig(options)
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
    const suspended:string[]=[], reopened:string[]=[], missingFees:string[]=[], routes:Route[]=[], trials:Choice[]=[]
    const quotes=new Map<string,Promise<bigint>>()
    const nativeBlocked = [...(atomicDepositPtb && paths.includes(1) && !sui ? ['SUI:deposit']:[]),
        ...(paths.includes(2) && !replenish ? ['SUI:withdraw']:[])]
    let best:Candidate|undefined, failedAssets=0, cacheHits=0,cacheMisses=0, skippedNoRoute=0, depthBlocked=0
    const bestByPath:Partial<Record<Path,Candidate>>={},winnerByPath:typeof bestByPath={}
    let index=0
    async function worker(){
      while(index<targets.length){
        const target=targets[index++]
        if(signal.aborted) break
        const {symbol,kucoinSymbol}=target
        const entry=cache.get(target.coinType + ':' + symbol)
        const cached=entry?.tradeExpiresAt!==undefined && entry.tradeExpiresAt<=Date.now() ? undefined : entry
        if(cached) cacheHits++
        else cacheMisses++
        const data=await Promise.all([
            kucoin(()=>api.fetchKucoinCurrencySui(symbol)),cached??kucoin(()=>api.fetchKucoinSymbol(kucoinSymbol))]).catch(() => undefined)
        if (!data) { failedAssets++; continue }
        const [chain,info] = data
        if(signal.aborted)return
        if (!chain || chain.isDepositEnabled !== true || chain.isWithdrawEnabled !== true) suspended.push(symbol)
        const gate=validateTokenGate(target,chain,info)
        if(!chain||!gate.ok||!verifyTokenIdentity('sui',target,{...target,coinType:chain.contractAddress}).ok) continue
        reopened.push(symbol)
        if (String(chain.withdrawalMinFee ?? '').trim()==='') missingFees.push(symbol)
        const book=await kucoin(()=>api.fetchKucoinOrderbook(kucoinSymbol)).catch(()=>null)
        if(!book){failedAssets++;continue}
        const withdrawFeeTokens=Number(chain.withdrawalMinFee)||0
        const withdrawMinSize=Number(chain.withdrawalMinSize)||0
        const bestAsk=Number(book.asks[0]?.[0]??0)
        const minFunds=Math.max(Number(info.minFunds??0)||0,Number(info.quoteMinSize??0)||0)
        const input={gate,token:symbol,tradeSizeUsd:usd,suiPriceUsd,asks:book.asks,bids:book.bids,
            withdrawalMinFeeTokens:Number(chain.withdrawalMinFee),withdrawalMinSize:Number(chain.withdrawalMinSize)}
        for(const path of paths){
            if(signal.aborted) break
            if (path === 1 && String(chain.withdrawalMinFee ?? '').trim()==='') continue
            if (path === 1 && atomicDepositPtb && !sui) continue
            if (path === 2 && !replenish) continue
            let rules
            try { rules = marketRules(info, target.decimals, path === 2) }
            catch { continue }
            if (!cached) cache.set(target.coinType + ':' + symbol, info)
            const available = path===1 ? options.cash ?? Infinity :
                options.nativeMist===undefined ? Infinity : Number(options.nativeMist)*suiPriceUsd/1e9
            const maxUsd = Math.min(usd, available)
            const pathFloorUsd = path === 1
                ? (withdrawMinSize > 0 && bestAsk > 0 ? (withdrawMinSize + withdrawFeeTokens) * bestAsk * (1 + gate.takerFeeBps / 10000) : 0)
                : (replenish ? Math.max(replenish.minFunds, Number(replenish.withdrawMinMist) / 1e9 * replenish.entryAsk) : 0)
            const minFloorUsd = Math.max(Math.min(5, maxUsd), minFunds, pathFloorUsd)
            const candidateTiers = generateCandidateTiers(maxUsd, minFloorUsd, sizing.tierFractions)
            const depth = filterTiersByDepth(candidateTiers, path === 1 ? book.asks : book.bids, path, sizing)
            if (!depth.passingTiers.length) {
                if (depth.blockReason === 'insufficient_depth_safety') depthBlocked++
                continue
            }
            let lastNoRoute=false
            const route:Route = {
                asset:target.coinType,decimals:target.decimals,venue:options.venue??'kucoin',target,path,
                available:Math.min(available,depth.maxSafeUsd),nativeCapacity:options.nativeMist,
                swap: async amount => {
                    if (signal.aborted) throw Error('no_route')
                    const [from,to]=path===1 ? [target.coinType,SUI_TOKEN.coinType] : [SUI_TOKEN.coinType,target.coinType]
                    const key=[from,to,amount].join('/')
                    let read=quotes.get(key)
                    if (!read) {
                        read=api.fetchAftermathQuote(from,to,amount).then(q=>{
                            if (!q || q.coinOutRaw<=0n || !q.protocols.length) throw Error('no_route')
                            return q.coinOutRaw
                        })
                        quotes.set(key,read)
                    }
                    return read
                },
                price:async (amount,override)=>{
                    if (path===1 && amount<minFunds) return
                    const context={...input,tradeSizeUsd:amount}
                    const request=prepareQuote(context,target,path)
                    if (!request || signal.aborted) return
                    const output=override ?? await route.swap(request.amount).catch(()=>0n)
                    if(output<=0n){lastNoRoute=true;skippedNoRoute++;return}
                    try {
                        const result=planMarketQuote({scanOnly:true,path,input:context,target,outputRaw:output,rules,chain,sui,replenish})
                        const edge=result.scanEdge
                        if (Number.isFinite(edge)) return {usd:amount,profit:edge*amount/10000,edge,input:request.amount,output}
                    } catch { return }
                }
            }
            routes.push(route)
            const fixedCostUsd = (path === 1
                ? (withdrawFeeTokens > 0 && bestAsk > 0 ? withdrawFeeTokens * bestAsk * 1.1 : 0)
                : (replenish ? Number(replenish.withdrawFeeMist) / 1e9 * replenish.entryAsk : 0)) + SUI_GAS_SUI * suiPriceUsd
            const selection = await selectOptimalTier({
                passingTiers: depth.passingTiers, minEdgeBps: threshold, fixedCostUsd,
                evaluate: async amount => {
                    lastNoRoute = false
                    const choice = await single(route, amount)
                    return { choice, stop: lastNoRoute || signal.aborted }
                },
            })
            trials.push(...selection.evaluated)
            if (options.compare && selection.winner?.usd === 100) {
                let prev = selection.winner
                for (const extra of [300, 500]) {
                    if (signal.aborted || available < extra || !passesDepthSafety(depth.availableDepthUsd, extra, sizing.depthSafetyMultiplier)) break
                    const next = await single(route, extra)
                    if (!next || !Number.isFinite(next.profit)) break
                    trials.push(next)
                    if (next.profit <= 0 || next.usd < extra || next.profit < prev.profit) break
                    prev = next
                }
            }
            const display = selection.winner ?? selection.best
            if (display) {
                const candidate = { target, path, edge: display.edge, profit: display.profit, usd: display.usd }
                if (!best || display.profit > best.profit) best = candidate
                if (display.profit > (bestByPath[path]?.profit ?? -Infinity)) bestByPath[path] = candidate
            }
            if (selection.winner) {
                const w = selection.winner
                const prev = winnerByPath[path]
                if (!prev || w.profit > prev.profit || (w.profit === prev.profit && w.usd < prev.usd)) {
                    winnerByPath[path] = { target, path, edge: w.edge, profit: w.profit, usd: w.usd }
                }
            }
        }
      }
      }
    await Promise.all(Array.from({length:Math.min(targets.length,concurrency)},worker))
    return {routes,trials,suspended,reopened,missingFees,nativeBlocked,bestByPath,winnerByPath,best,
        failedAssets,skippedNoRoute,depthBlocked,suiPriceUsd,cacheHits,cacheMisses}
}

export function reportStatus(report:Awaited<ReturnType<typeof scan>>, suspended:Set<string>, log:(name:string,data:object)=>void, usd:number) {
    for (const symbol of report.suspended) {
        if (!suspended.has(symbol)) log('transfer_paused',{symbol})
        suspended.add(symbol)
    }
    for (const symbol of report.reopened) if (suspended.delete(symbol)) log('transfer_resumed',{symbol})
    if (report.nativeBlocked.length) log('native_route_unavailable',{checks:report.nativeBlocked})
    if (report.missingFees.length) log('withdrawal_fee_unavailable',{symbols:report.missingFees})
    if (usd===100 && report.trials.some(x=>x.usd>100)) {
        const trials=report.trials.map(summary)
        log('size_comparison',{trials,best:trials.reduce((a,b)=>a.netUsd>=b.netUsd?a:b)})
    }
}
