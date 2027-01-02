import type { PriorityLimiter } from '../../core/priorityLimiter.ts'
import { observation } from '../../core/latencyLog.ts'
import { feeTTL } from '../../cex/feeManager.ts'
import { primary } from '../../adapters/index.ts'
import { betterProfit, validateSizingConfig, type SizingConfig } from '../../core/dynamicSizing.ts'
import { summary, type Choice, type Curve } from '../../core/routing.ts'
import { fetchSuiMarket } from './marketPlan.ts'
import { createPathEvaluator } from './watchScannerPath.ts'
import { fetchSuiReplenishMarket } from './suiReplenishPlan.ts'
import * as clients from '../../strategies/kucoin-sui-arb/clients.ts'
import { validateTokenGate } from '../../strategies/kucoin-sui-arb/calculator.ts'
import { verifyTokenIdentity } from '../../rules/validation.ts'
import { SUI_TOKEN } from '../../strategies/kucoin-sui-arb/tokens.ts'
import type {ResolvedSuiTarget as Target} from './types.ts'
type Path=1|2
type NetworkRead = typeof clients.fetchKucoinCurrencySui
type MetadataCache = Map<string, {
    info?: Awaited<ReturnType<typeof clients.fetchKucoinSymbol>>
    network?: { chain: NonNullable<Awaited<ReturnType<NetworkRead>>>; until: number; source: NetworkRead }
}>
type Candidate={target:Target;path:Path;edge:number;usd:number;profit:number}
export type Route = Curve & {target:Target}
type ScanOptions = Partial<SizingConfig> & {
    venue?:string; cash?:number; nativeMist?:bigint; compare?:boolean; limiter?:PriorityLimiter; now?:()=>number
    roundQuotes?: ScanQuotes
    parallelPaths?:boolean; scanQuoteTimeoutMs?:number
}
export type ScanAssetEvent = {
    target:Target; asset:string; symbol:string; quotedAt:number; routes:Route[]; trials:Choice[]; winners:Candidate[]; suiPriceUsd:number
}
export type ScanReport = Awaited<ReturnType<typeof scan>>

export async function scan(targets:Target[],paths:Path[],usd:number,threshold:number,api:typeof clients,
            signal:AbortSignal,cache:MetadataCache,concurrency:number,returnSuiToCex=false,options:ScanOptions={}){
    return evaluate(targets,paths,usd,threshold,api,signal,cache,concurrency,returnSuiToCex,options)
}

export async function* scanStream(targets:Target[],paths:Path[],usd:number,threshold:number,api:typeof clients,
    signal:AbortSignal,cache:MetadataCache,concurrency:number,returnSuiToCex=false,options:ScanOptions={}):AsyncGenerator<ScanAssetEvent,ScanReport>{
    const queue:ScanAssetEvent[]=[]
    let wake:(()=>void)|undefined, done=false
    const finish=()=>{done=true;wake?.()}
    const report=evaluate(targets,paths,usd,threshold,api,signal,cache,concurrency,returnSuiToCex,options,event=>{
        queue.push(event)
        wake?.()
    })
    report.then(finish,finish)
    while(!done || queue.length){
        if(queue.length) yield queue.shift()!
        else await new Promise<void>(resolve=>{wake=resolve})
    }
    return report
}

// Some market clients ignore cancellation. Stop waiting as soon as execution pauses this asset.
function interruptible<T>(signal:AbortSignal,read:()=>Promise<T>){
    signal.throwIfAborted()
    return new Promise<T>((resolve,reject)=>{
        const cancel=()=>reject(signal.reason)
        signal.addEventListener('abort',cancel,{once:true})
        read().then(resolve,reject).finally(()=>signal.removeEventListener('abort',cancel))
    })
}

export type ScanQuotes = Map<string, { pending: Promise<bigint>; controller: AbortController; readers: number }>

// Each corridor can time out independently. Cancel the shared limiter job only
// when its last reader leaves, and never serve a settled quote to a new peer.
async function sharedQuote(pool: ScanQuotes, key: string, signal: AbortSignal, load: (signal: AbortSignal) => Promise<bigint>) {
    let entry = pool.get(key)
    if (!entry) {
        const controller = new AbortController()
        const pending = load(controller.signal).finally(() => {
            if (pool.get(key)?.pending === pending) pool.delete(key)
        })
        entry = { pending, controller, readers: 0 }
        pool.set(key, entry)
    }
    entry.readers++
    try {
        return await interruptible(signal, () => entry.pending)
    } finally {
        if (--entry.readers === 0 && pool.get(key) === entry) {
            pool.delete(key)
            entry.controller.abort(signal.reason)
        }
    }
}

async function evaluate(targets:Target[],paths:Path[],usd:number,threshold:number,api:typeof clients,
    signal:AbortSignal,cache:MetadataCache,concurrency:number,returnSuiToCex:boolean,options:ScanOptions,emit?:(event:ScanAssetEvent)=>void){
    const latency=observation()
    const venue=options.venue??primary.exchange
    const pausedForExecution=(error:unknown)=>options.limiter && !signal.aborted &&
        error instanceof Error && error.message==='scan_paused_for_execution'
    function unavailable(error:unknown){
        if(pausedForExecution(error)) throw error
        return undefined
    }
    function request<T>(kind:string,asset:string,read:(sig:AbortSignal)=>Promise<T>,parent=signal){
        const service=kind==='scan_aftermath'?'aftermath':venue
        if (!options.limiter) return read(parent)
        return options.limiter.run({tier:'scan',kind,asset,service,signal:parent},sig=>interruptible(sig,()=>read(sig)))
    }
    const sizing=validateSizingConfig(options)
    // Bound simultaneous CEX reads per tick to `concurrency`, including metadata pairs fetched together.
    let active=0
    const waiting:(()=>void)[]=[]
    async function limited<T>(read:()=>Promise<T>,asset=SUI_TOKEN.coinType,kind='scan_native'):Promise<T>{
        if(active>=concurrency) await new Promise<void>(resolve=>waiting.push(resolve))
        else active++
        try { return await request(kind,asset,read) }
        finally {
            const next=waiting.shift()
            if(next) next()
            else active--
        }
    }
    // Keep the network TTL independent of pair refreshes, including during long ticks.
    const now = options.now ?? Date.now
    function currency(key: string, symbol: string, asset: string) {
        const saved = cache.get(key)?.network
        const start = now()
        if (saved && saved.source === api.fetchKucoinCurrencySui && start < saved.until && saved.until - start <= feeTTL.status)
            return Promise.resolve(saved.chain)
        return limited(() => api.fetchKucoinCurrencySui(symbol), asset, 'scan_currency').then(chain => {
            if (chain && !signal.aborted && typeof chain.chainId === 'string' && chain.chainId.toLowerCase() === 'sui' &&
                typeof chain.isDepositEnabled === 'boolean' && typeof chain.isWithdrawEnabled === 'boolean') {
                cache.set(key, { ...cache.get(key), network: { chain, until: start + feeTTL.status, source: api.fetchKucoinCurrencySui } })
            }
            return chain
        })
    }
    // Coalesce the two native-market reads for this tick only, including their failures.
    function once<T>(read: (symbol: string) => Promise<T>) {
        let result: Promise<T> | undefined
        return (symbol: string) => result ??= read(symbol)
    }
    const native = { ...api, fetchKucoinCurrencySui: once(s => currency(venue + ':' + SUI_TOKEN.coinType, s, SUI_TOKEN.coinType)),
        fetchKucoinSymbol: once(s => limited(() => api.fetchKucoinSymbol(s))),
        fetchKucoinOrderbook: once(s => limited(() => api.fetchKucoinOrderbook(s))) }
    const [suiPriceUsd, sui, replenish] = await Promise.all([
        limited(()=>api.fetchKucoinMidPrice('SUI-USDT')).catch(error=>{
            if(options.limiter && signal.aborted) return 0
            throw error
        }),
        returnSuiToCex && paths.includes(1) ? fetchSuiMarket(native).catch(() => undefined) : undefined,
        // Path 2 closes SUI -> SUI, so its edge needs the SUI buy-back book and CEX SUI withdrawal settings.
        paths.includes(2) ? fetchSuiReplenishMarket(native).catch(() => undefined) : undefined
    ])
    const suspended:string[]=[], reopened:string[]=[], missingFees:string[]=[], routes:Route[]=[], trials:Choice[]=[]
    const transferBlocks: string[] = []
    const quotes=new Map<string,Promise<bigint>>()
    async function swap(asset:string,path:Path,amount:bigint){
        if (signal.aborted) throw Error('no_route')
        const [from,to]=path===1 ? [asset,SUI_TOKEN.coinType] : [SUI_TOKEN.coinType,asset]
        const key=[from,to,amount].join('/')
        let read=quotes.get(key)
        if (!read) {
            const requestQuote=(parent:AbortSignal)=>request('scan_aftermath',asset,sig=>{
                const pending = !options.limiter && options.scanQuoteTimeoutMs === undefined
                    ? api.fetchAftermathQuote(from,to,amount) : api.fetchAftermathQuote(from,to,amount,{
                    timeoutMs: options.scanQuoteTimeoutMs, signal: sig,
                    onStatus: status => options.limiter?.reportServiceStatus('aftermath',status)
                })
                if (latency) pending.catch(error => {
                    try {
                        if (sig.aborted || !(error instanceof Error) || /tick_timeout|scan_paused_for_execution/.test(error.message)) return
                        const service='aggregator(aftermath.finance)'
                        if (error.name==='TimeoutError' || error.message.startsWith(service+'_timeout') ||
                            /^(timeout|timed out|ETIMEDOUT)\b/i.test(error.message))
                            latency.emit('latency_scan_quote_timeout',{venue,asset,path,timeoutMs:options.scanQuoteTimeoutMs??10000,service})
                    } catch {}
                })
                return pending
            },parent)
            const load=async (parent:AbortSignal)=>{
                const q=await (latency?latency.run(()=>requestQuote(parent)):requestQuote(parent))
                if (!q || q.coinOutRaw<=0n || !q.protocols.length) throw Error('no_route')
                return q.coinOutRaw
            }
            read=options.roundQuotes ? sharedQuote(options.roundQuotes,key,signal,load) : load(signal)
            quotes.set(key,read)
        }
        return read
    }
    const nativeBlocked = options.limiter && signal.aborted ? [] : [...(returnSuiToCex && paths.includes(1) && !sui ? ['SUI:deposit']:[]),
        ...(paths.includes(2) && !replenish ? ['SUI:withdraw']:[])]
    let best:Candidate|undefined, failedAssets=0, cacheHits=0,cacheMisses=0, skippedNoRoute=0, depthBlocked=0
    const bestByPath:Partial<Record<Path,Candidate>>={},winnerByPath:typeof bestByPath={}
    let index=0
    async function worker(){
      while(index<targets.length){
        const target=targets[index++]
        if(signal.aborted) break
        const {symbol,kucoinSymbol,coinType:asset}=target
        const localRoutes:Route[]=[], localTrials:Choice[]=[], winners:Candidate[]=[]
        let completed=true
        const pending=latency && new Set(paths)
        try {
            const key=venue + ':' + asset + ':' + symbol
            const entry=cache.get(key)?.info
            const cached=entry?.tradeExpiresAt!==undefined && entry.tradeExpiresAt<=Date.now() ? undefined : entry
            if(cached) cacheHits++
            else cacheMisses++
            const data=await Promise.all([
                currency(key,symbol,asset),
                cached??limited(()=>api.fetchKucoinSymbol(kucoinSymbol),asset,'scan_symbol')]).catch(unavailable)
            if (options.limiter && signal.aborted) return
            if (!data) { failedAssets++; continue }
            const [chain,info] = data
            if (!info) cache.delete(key)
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
            const book=await limited(()=>api.fetchKucoinOrderbook(kucoinSymbol),asset,'scan_orderbook').catch(unavailable)
            if(options.limiter && signal.aborted) return
            if(!book){failedAssets++;continue}
            const input={gate,token:symbol,tradeSizeUsd:usd,suiPriceUsd,asks:book.asks,bids:book.bids,
                withdrawalMinFeeTokens:Number(chain.withdrawalMinFee),withdrawalMinSize:Number(chain.withdrawalMinSize)}
            const parallel = options.parallelPaths === true && paths.length > 1
            const publish = {
                route(route:Route) { routes.push(route); localRoutes.push(route) },
                trials(batch:Choice[]) { trials.push(...batch); localTrials.push(...batch) }
            }
            const evaluatePath = createPathEvaluator({
                chain, info, sui, replenish, input, target, venue, returnSuiToCex, threshold, sizing, signal, unavailable,
                cash: options.cash, nativeMist: options.nativeMist, compare: options.compare, limited: !!options.limiter,
                cacheInfo: () => { if (!cached) cache.set(key, {...cache.get(key), info}) },
                swap: (path, amount) => swap(asset, path, amount)
            }, parallel ? undefined : publish)
            function merge(path:Path, result?:Awaited<ReturnType<typeof evaluatePath>>) {
                if (result) {
                    if (parallel && result.route) {
                        publish.route(result.route)
                        publish.trials(result.trials)
                    }
                    depthBlocked += result.depthBlocked
                    skippedNoRoute += result.skippedNoRoute
                }
                const display = result?.display
                if (display) {
                    const {edge, profit, usd} = display
                    const candidate = {target, path, edge, profit, usd}
                    if (result?.winner) winners.push(candidate)
                    if (!best || display.profit > best.profit) best = candidate
                    if (display.profit > (bestByPath[path]?.profit ?? -Infinity)) bestByPath[path] = candidate
                    if (result?.winner && betterProfit(candidate, winnerByPath[path])) winnerByPath[path] = candidate
                }
                if (pending?.delete(path)) latency?.quote(asset,symbol,path,display?.edge??null,display?.usd??usd)
            }
            if (parallel) {
                const results = await Promise.allSettled(paths.map(evaluatePath))
                for (const result of results) {
                    if (result.status === 'rejected' && pausedForExecution(result.reason)) throw result.reason
                }
                results.forEach((result, i) => merge(paths[i], result.status === 'fulfilled' ? result.value : undefined))
            } else {
                for (const path of paths) {
                    if (signal.aborted) break
                    merge(path, await evaluatePath(path))
                }
            }
        } catch(error) {
            completed=false
            if(!pausedForExecution(error)) throw error
        } finally {
            pending?.forEach(path=>latency?.quote(target.coinType,symbol,path,null,usd))
            if(completed && !signal.aborted) emit?.({target,asset,symbol,quotedAt:(options.now??Date.now)(),
                routes:localRoutes,trials:localTrials,winners,suiPriceUsd})
        }
      }
    }
    await Promise.all(Array.from({length:Math.min(targets.length,concurrency)},worker))
    return {routes,trials,suspended,reopened,missingFees,nativeBlocked,transferBlocks,bestByPath,winnerByPath,best,
        failedAssets,skippedNoRoute,depthBlocked,suiPriceUsd,cacheHits,cacheMisses}
}

export function reportStatus(report:ScanReport, suspended:Set<string>, log:(name:string,data:object)=>void, usd:number) {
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
