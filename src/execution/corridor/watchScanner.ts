import { observation } from '../../core/latencyLog.ts'
import { primary } from '../../adapters/index.ts'
import { betterProfit, filterTiersByDepth, generateCandidateTiers, passesDepthSafety,
    selectOptimalTier, validateSizingConfig, type SizingConfig } from '../../core/dynamicSizing.ts'
import { ladder, single, summary, type Choice, type Curve, type Estimate } from '../../core/routing.ts'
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
type ScanOptions = Partial<SizingConfig> & {venue?:string;cash?:number;nativeMist?:bigint;compare?:boolean}
export async function scan(targets:Target[],paths:Path[],usd:number,threshold:number,api:typeof clients,
            signal:AbortSignal,cache:MetadataCache,concurrency:number,returnSuiToCex=false,options:ScanOptions={}){
    const latency=observation()
    const sizing=validateSizingConfig(options)
    // Bound simultaneous CEX reads per tick to `concurrency`, including metadata pairs fetched together.
    let active=0
    const waiting:(()=>void)[]=[]
    async function limited<T>(read:()=>Promise<T>):Promise<T>{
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
        return (symbol: string) => result ??= limited(() => read(symbol))
    }
    const native = { ...api, fetchKucoinCurrencySui: once(api.fetchKucoinCurrencySui),
        fetchKucoinSymbol: once(api.fetchKucoinSymbol), fetchKucoinOrderbook: once(api.fetchKucoinOrderbook) }
    const [suiPriceUsd, sui, replenish] = await Promise.all([
        limited(()=>api.fetchKucoinMidPrice('SUI-USDT')),
        returnSuiToCex && paths.includes(1) ? fetchSuiMarket(native).catch(() => undefined) : undefined,
        // Path 2 closes SUI -> SUI, so its edge needs the SUI buy-back book and CEX SUI withdrawal settings.
        paths.includes(2) ? fetchSuiReplenishMarket(native).catch(() => undefined) : undefined
    ])
    const suspended:string[]=[], reopened:string[]=[], missingFees:string[]=[], routes:Route[]=[], trials:Choice[]=[]
    const transferBlocks: string[] = []
    const quotes=new Map<string,Promise<bigint>>()
    const nativeBlocked = [...(returnSuiToCex && paths.includes(1) && !sui ? ['SUI:deposit']:[]),
        ...(paths.includes(2) && !replenish ? ['SUI:withdraw']:[])]
    let best:Candidate|undefined, failedAssets=0, cacheHits=0,cacheMisses=0, skippedNoRoute=0, depthBlocked=0
    const bestByPath:Partial<Record<Path,Candidate>>={},winnerByPath:typeof bestByPath={}
    let index=0
    async function worker(){
      while(index<targets.length){
        const target=targets[index++]
        if(signal.aborted) break
        const {symbol,kucoinSymbol}=target
        const pending=latency && new Set(paths)
        try {
            const entry=cache.get(target.coinType + ':' + symbol)
            const cached=entry?.tradeExpiresAt!==undefined && entry.tradeExpiresAt<=Date.now() ? undefined : entry
            if(cached) cacheHits++
            else cacheMisses++
            const data=await Promise.all([
                limited(()=>api.fetchKucoinCurrencySui(symbol)),cached??limited(()=>api.fetchKucoinSymbol(kucoinSymbol))]).catch(() => undefined)
            if (!data) { failedAssets++; continue }
            const [chain,info] = data
            if(signal.aborted)return
            if (!chain || chain.isDepositEnabled !== true || chain.isWithdrawEnabled !== true) {
                suspended.push(symbol)
                if (chain?.isDepositEnabled !== true) transferBlocks.push(symbol + ':deposit')
                if (chain?.isWithdrawEnabled !== true) transferBlocks.push(symbol + ':withdraw')
            }
            const gate=validateTokenGate(target,chain,info)
            if(!chain||!gate.ok||!verifyTokenIdentity('sui',target,{...target,coinType:chain.contractAddress}).ok) continue
            reopened.push(symbol)
            if (String(chain.withdrawalMinFee ?? '').trim()==='') missingFees.push(symbol)
            const book=await limited(()=>api.fetchKucoinOrderbook(kucoinSymbol)).catch(()=>null)
            if(!book){failedAssets++;continue}
            const withdrawFeeTokens=Number(chain.withdrawalMinFee)||0
            const withdrawMinSize=Number(chain.withdrawalMinSize)||0
            const bestAsk=Number(book.asks[0]?.[0]??0)
            const minFunds=Math.max(Number(info.minFunds??0)||0,Number(info.quoteMinSize??0)||0)
            const input={gate,token:symbol,tradeSizeUsd:usd,suiPriceUsd,asks:book.asks,bids:book.bids,
                withdrawalMinFeeTokens:Number(chain.withdrawalMinFee),withdrawalMinSize:Number(chain.withdrawalMinSize)}
            for(const path of paths){
                if(signal.aborted) break
                let evaluated:Choice|undefined
                try {
                    if (path === 1 && String(chain.withdrawalMinFee ?? '').trim()==='') continue
                    if (path === 1 && returnSuiToCex && !sui) continue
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
                    // Reuse only unadjusted estimates for this route and this scan, never an execution quote.
                    const estimates = new Map<number, Promise<Estimate | undefined>>()
                    const route:Route = {
                        asset:target.coinType,decimals:target.decimals,venue:options.venue??primary.exchange,target,path,
                        available:Math.min(available,depth.maxSafeUsd),nativeCapacity:options.nativeMist,
                        swap: async amount => {
                            if (signal.aborted) throw Error('no_route')
                            const [from,to]=path===1 ? [target.coinType,SUI_TOKEN.coinType] : [SUI_TOKEN.coinType,target.coinType]
                            const key=[from,to,amount].join('/')
                            let read=quotes.get(key)
                            if (!read) {
                                const requestQuote=()=>api.fetchAftermathQuote(from,to,amount)
                                read=(latency?latency.run(requestQuote):requestQuote()).then(q=>{
                                    if (!q || q.coinOutRaw<=0n || !q.protocols.length) throw Error('no_route')
                                    return q.coinOutRaw
                                })
                                quotes.set(key,read)
                            }
                            return read
                        },
                        price(amount, override) {
                            if (override !== undefined || signal.aborted) return estimate(amount, override)
                            if (!estimates.has(amount)) estimates.set(amount, estimate(amount))
                            return estimates.get(amount)!
                        }
                    }
                    const estimate = async (amount: number, override?: bigint) => {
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
                        const comparison = await ladder(100, async amount => {
                            if (signal.aborted || available < amount ||
                                !passesDepthSafety(depth.availableDepthUsd, amount, sizing.depthSafetyMultiplier)) return
                            return single(route, amount)
                        }, selection.winner)
                        trials.push(...comparison.slice(1))
                    }
                    const display = selection.winner ?? selection.best
                    evaluated=display
                    if (display) {
                        const {edge, profit, usd} = display
                        const candidate = {target, path, edge, profit, usd}
                        if (!best || display.profit > best.profit) best = candidate
                        if (display.profit > (bestByPath[path]?.profit ?? -Infinity)) bestByPath[path] = candidate
                        if (selection.winner && betterProfit(candidate, winnerByPath[path])) winnerByPath[path] = candidate
                    }
                } finally {
                    if (pending?.delete(path)) latency?.quote(target.coinType,symbol,path,evaluated?.edge??null,evaluated?.usd??usd)
                }
            }
        } finally {
            pending?.forEach(path=>latency?.quote(target.coinType,symbol,path,null,usd))
        }
      }
    }
    await Promise.all(Array.from({length:Math.min(targets.length,concurrency)},worker))
    return {routes,trials,suspended,reopened,missingFees,nativeBlocked,transferBlocks,bestByPath,winnerByPath,best,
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
