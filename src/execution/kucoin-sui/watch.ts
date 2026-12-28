import {feeTTL,observeFees} from '../../cex/feeManager.ts'
import { bind, discoveries, primary, validateAdapters } from '../../adapters/index.ts'
import { cents, exposure, inventory, ledgerFor, type Corridor } from '../../core/corridors.ts'
import type { coordinator } from './coordinator.ts'
import { liveLimits } from './liveLimits.ts'
import { reservedSui } from './concurrencyGuards.ts'
import {parseExecutionDiagnostics} from "../../core/dynamicSlippage.ts"
import {validateSizingConfig} from '../../core/dynamicSizing.ts'
import {valid,validate,discoverKucoinSuiTargets} from './discovery.ts'
export {discoverKucoinSuiTargets}
import { acquire, signals } from '../../core/watchLock.ts'
import { setTimeout as delay } from 'node:timers/promises'
import * as clients from '../../strategies/kucoin-sui-arb/clients.ts'
import { SUI_TOKEN, toRawUnits } from '../../strategies/kucoin-sui-arb/tokens.ts'
import { executePath1, executePath2 } from './engine.ts'
import type { createSuiAdapter } from './suiSwapAdapter.ts'
import { proxyFor } from '../../cex/ccxtFactory.ts'
import { availableSuiSwapMist, DEFAULT_KUCOIN_SUI_EXEC_CONFIG as defaults, loadPolicy } from './riskGuard.ts'
import {scan, reportStatus} from './watchScanner.ts'
import { tradeId, loadRecords, riskStats } from '../../core/ledger.ts'
import { redactErrorMessage, withRedactedErrors } from '../../cex/errors.ts'
import type { ResolvedSuiTarget as Target } from './types.ts'

type Symbols = 'ALL' | string[]
type Path = 1 | 2
export interface WatchOptions {
    preflight?: boolean
    proxyUrl?: string
    concurrency?:number
    tickTimeoutMs?:number
    atomicDepositPtb?: boolean
    intervalSec?: number
    cooldownSec?: number
    refreshTokensMin?: number
    maxTicks?: number
    paths?: Path[]
    symbols?: Symbols
    usd: number
    minEdgeBps: number
    maxSlippageBps: number
    depthSafetyMultiplier?: number
    depthBandBps?: number
    live: boolean
    confirmOverLimit: boolean
    disableCircuitBreaker: boolean
    ledgerPath: string
}
export interface WatchDeps {
    router?: ReturnType<typeof coordinator>
    corridor?: Corridor
    lockPath?:string
    getPoolAvailableUsd?:(path:Path,price:number)=>Promise<number>
    discoverTargets?: (symbols: Symbols) => Promise<Target[]>
    publicClients?: Partial<typeof clients>
    loadPolicy?: typeof loadPolicy
    executePath1?: typeof executePath1
    executePath2?: typeof executePath2
    createSuiAdapter?: typeof createSuiAdapter
    sleep?: (ms:number, signal:AbortSignal) => Promise<void>
    log?: (line:string) => void
    now?: () => number
    registerSignals?: (stop:()=>void) => void | (()=>void)
}
export const runWatchLoop=withRedactedErrors(async function watch(o:WatchOptions,d:WatchDeps={}){
    const {intervalSec=10,cooldownSec=30,refreshTokensMin=20,paths=[1,2],symbols='ALL',
        usd,minEdgeBps,maxSlippageBps,live,ledgerPath,maxTicks,disableCircuitBreaker}=o
    if(!Number.isFinite(intervalSec)||intervalSec<5) throw Error('invalid_interval')
    if(!Number.isFinite(cooldownSec)||cooldownSec<0) throw Error('invalid_cooldown')
    if(!Number.isFinite(refreshTokensMin)||refreshTokensMin<=0) throw Error('invalid_refresh_interval')
    if(!Array.isArray(paths)||!paths.length||!paths.every(x=>x===1||x===2)) throw Error('invalid_paths')
    validate(symbols)
    if(!Number.isFinite(usd)||usd<=0||usd>100||maxTicks!==undefined&&(!Number.isSafeInteger(maxTicks)||maxTicks<1)) throw Error('invalid_arguments')
    const profile = d.corridor ?? primary
    validateAdapters(profile)
    if(live&&ledgerPath!==ledgerFor(profile)) throw Error('live_ledger_override_forbidden')
    const funding = live ? (d.loadPolicy ?? loadPolicy)() : undefined
    const limits = funding && liveLimits(profile, funding, usd)
    const limit = limits?.limit ?? Infinity
    const proxyUrl = proxyFor(profile.exchange,o.proxyUrl)
    const sizing=validateSizingConfig({depthSafetyMultiplier:o.depthSafetyMultiplier,depthBandBps:o.depthBandBps})
    const config={...defaults,watchUsd:usd,proxyUrl,atomicDepositPtb:o.atomicDepositPtb===true,liveTradingEnabled:live,
        minEdgeBps,maxSlippageBps,...sizing,ledgerPath,disableCircuitBreaker}
    const now=d.now??Date.now
    const log=(event:string,data:object)=>(d.log??console.log)(JSON.stringify({timestamp:now(),corridor:profile.id,event,...data}))
    const controller=new AbortController()
    const {signal}=controller
    const stop=()=>controller.abort()
    async function sleep(seconds:number){
        if(signal.aborted) return
        try {
            if(!d.sleep) return await delay(seconds*1000,undefined,{signal})
            let wake!:()=>void
            const interrupted=new Promise<void>(resolve=>{wake=resolve})
            signal.addEventListener('abort',wake,{once:true})
            try { await Promise.race([interrupted,d.sleep(seconds*1000,signal)]) }
            finally { signal.removeEventListener('abort',wake) }
        } catch(e){ if(!signal.aborted) throw e }
    }
    const decimalsCache=new Map<string,number>()
    const discover=d.discoverTargets??(()=>discoveries.get(profile.exchange)!({symbols,decimalsCache,includeSuspended:true}))
    let targets:Target[]|undefined,lastRefresh=0,ticks=0,trades=0,errors=0
    const {concurrency=6,tickTimeoutMs=30000}=o
    if(!Number.isInteger(concurrency)||concurrency<1||concurrency>12)throw Error('invalid_concurrency')
    if(!Number.isFinite(tickTimeoutMs)||tickTimeoutMs<=0)throw Error('invalid_tick_timeout')
    let marketRefresh=0
    const cache=new Map() as Parameters<typeof scan>[6]
    const { exchange, chain } = bind(profile, { proxyUrl, owner: funding?.owner ?? config.whitelistedSuiAddress, live })
    const publicApi = { ...clients, fetchKucoinOrderbook: exchange.orderbook, ...observeFees(exchange,log),
        fetchAftermathQuote: chain.quote, fetchKucoinMidPrice: exchange.mid, ...d.publicClients }
    async function levels() {
        if (!funding || d.getPoolAvailableUsd) return
        const [balance, accounts] = await Promise.all([chain.balance(funding.owner, SUI_TOKEN.coinType), exchange.getAccounts('USDT')])
        const native = inventory(profile, balance, funding.reserve, reservedSui(funding.owner))
        const cash = accounts.filter(a=>a.currency==='USDT'&&['main','trade'].includes(a.type))
            .reduce((n,a)=>n+Number(a.available),0)
        if (cash <= 0 || native.retain) log('low_inventory', {cashLow:cash <= 0, nativeLow:native.low, retainNative:native.retain})
        return {cash, native, swap: availableSuiSwapMist(native.free,native.floor,config.atomicDepositPtb)}
    }
    type Slot={active?:Promise<void>;tradeId?:string;symbol?:string;reservedUsd:number;cooldownUntil:number}
    const slots:Slot[]=[1,2].map(()=>({reservedUsd:0,cooldownUntil:0}))
    let haltReason:string|undefined,lastResult:Awaited<ReturnType<typeof executePath1>>|Awaited<ReturnType<typeof executePath2>>|undefined
    function halt(reason:string){haltReason??=reason;stop()}
    const suspended = new Set<string>()
    let blocked = new Set<string>(), remaining = limit
    function check(){
        const rows = loadRecords(ledgerPath)
        const active = new Set(slots.flatMap(s => s.tradeId ? [s.tradeId] : []))
        const state = exposure(rows, profile.id, active)
        if (state.paused) return halt('manual_reconcile_required')
        for (const assetId of state.blocked) if (!blocked.has(assetId)) log('asset_paused', {assetId})
        blocked = state.blocked
        const unposted = slots.filter(s => s.tradeId && !rows.some(r => r.tradeId === s.tradeId))
        remaining = limit - state.used - unposted.reduce((sum, s) => sum + cents(s.reservedUsd), 0)
        if(!disableCircuitBreaker){
            const stats=riskStats(state.riskRows,now(),{ignoreActiveInFlight:true})
            if(stats.dailyPnl<=-defaults.maxDailyLossUsd||stats.failures>=defaults.maxConsecutiveFailures)halt('breaker')
        }
    }
    const startup = { mode:live?'live':'dry-run', limitCents:limits?.limit, source:limits?.source, rollout:limits?.rollout,
        privateEgress:proxyUrl==='direct'?'direct':'socks5' }
    if (o.preflight) {
        check()
        if (haltReason) throw Error(haltReason)
        return { ...startup, state: 'preflight_ok' as const, ticks: 0, trades: 0, exitCode: 0,
            remainingCents: live ? Math.max(0, remaining) : undefined, pausedAssets: blocked.size }
    }
    const lock=acquire(d.lockPath??ledgerPath+'.watch.lock')
    let unregister:void|(()=>void)=undefined
    const timer=setInterval(()=>{try{lock.pulse()}catch{halt('lock_lost')}},10000)
    try {
        unregister=(d.registerSignals??signals)(()=>{d.router?.stop();stop()})
        if (live) log('watch_start', startup)
        while(!signal.aborted&&ticks<(maxTicks??Infinity)){
            const tickStart=now()
            try{lock.pulse();check()}catch(e){halt(redactErrorMessage(e))}
            if(signal.aborted)break
            ticks++
            const timeout=new AbortController()
            const abort=AbortSignal.any([signal,timeout.signal])
            const deadline=setTimeout(()=>timeout.abort(Error('tick_timeout')),tickTimeoutMs)
            const expired=new Promise<never>((_,reject)=>abort.addEventListener('abort',()=>reject(abort.reason),{once:true}))
            expired.catch(() => {})
            const bounded=<T>(p:Promise<T>)=>Promise.race([p,expired])
            let report:Awaited<ReturnType<typeof scan>>|undefined
            let period=intervalSec, funds: Awaited<ReturnType<typeof levels>>, scanned = 0
            try {
                // While a live trade is in flight and no slot can dispatch, skip KuCoin scanning to leave rate-limit headroom.
                const activeSlots=slots.filter(s=>s.active).length
                const dispatchable=paths.some(p=>!slots[p-1].active&&slots[p-1].cooldownUntil<=now())
                if(d.router?.busy(profile.exchange) || targets&&activeSlots>0&&!dispatchable) log('scan_deferred_active_trade',{tick:ticks,activeSlots})
                else {
                    if(!targets||now()-lastRefresh>=refreshTokensMin*60000){
                        const next=(await bounded(discover(symbols))).filter(t=>valid(t.symbol)&&(symbols==='ALL'||symbols.includes(t.symbol)))
                        const previous=(targets??[]).map(t=>t.symbol), current=next.map(t=>t.symbol)
                        targets=next
                        cache.clear()
                        lastRefresh=now()
                        log('tokens_refreshed',{count:current.length,added:current.filter(s=>!previous.includes(s)),
                            removed:previous.filter(s=>!current.includes(s))})
                    }
                    if(tickStart>=marketRefresh){ cache.clear();marketRefresh=tickStart+feeTTL.status }
                    const workers=activeSlots>0?Math.min(concurrency,2):concurrency
                    funds = await bounded(levels())
                    const candidates = targets.filter(t => !blocked.has(t.coinType))
                    scanned = candidates.length
                    const size = Math.min(usd, remaining / 100)
                    if (size >= Math.min(5, usd) && scanned) report=await bounded(scan(candidates,paths,size,minEdgeBps,
                        publicApi,abort,cache,workers,config.atomicDepositPtb && !funds?.native.retain,
                        {venue:profile.exchange,cash:funds?.cash,nativeMist:funds?.swap,compare:size===100,...sizing}))
                }
                if (report) reportStatus(report,suspended,log,usd)
                errors=0
                if (d.router && report) {
                    const tick=report
                    await bounded(d.router.submit({
                        venue:profile.exchange, report, signal:abort, usd, threshold:minEdgeBps, remaining:remaining/100, log,
                        eligible:(path,total)=>slots[path-1].cooldownUntil<=now() && (!funding || total<=funding.cap || o.confirmOverLimit),
                        execute:async(choice,leg)=>{
                            check()
                            const path=choice.path
                            const target=tick.routes.find(r=>r.asset===choice.asset && r.path===path)?.target
                            if(!target || signal.aborted || blocked.has(choice.asset) || cents(leg.usd)>remaining)return false
                            lock.pulse()
                            const execute=path===1?d.executePath1??executePath1:d.executePath2??executePath2
                            const request={symbol:target.symbol,target,usd:leg.usd,dryRun:!live,confirmed:o.confirmOverLimit,
                                atomicDepositPtb:config.atomicDepositPtb && (path===2 || !funds?.native.retain),
                                tradeId:tradeId(path,profile.id+':'+choice.asset,leg.usd,Date.now())}
                            const result=await execute(request,{config,corridor:profile,sharedWallet:true,publicClients:d.publicClients})
                                .catch(error=>{log('execution_error',{reason:redactErrorMessage(error)});return undefined})
                            if(!result)return false
                            trades++
                            slots[path-1].cooldownUntil=now()+cooldownSec*1000
                            log('watch_trade',{state:result.state,reason:result.reason,symbol:target.symbol,path,usd:leg.usd})
                            return live ? result.state==='settled' : result.state==='planned'
                        }
                    }))
                }
                const used=new Set<string>()
                for(const {target,path,usd:quotedUsd} of Object.values(d.router?{}:report?.winnerByPath??{}).sort((a,b)=>b.profit-a.profit)){
                    const slot=slots[path-1],symbol=target.symbol
                    if(abort.aborted||slot.active||slot.cooldownUntil>now()||used.has(symbol)||slots.some(s=>s.symbol===symbol))continue
                    const available = funds ? (path === 1 ? funds.cash : Number(funds.swap) * report!.suiPriceUsd / 1e9) : usd
                    const pool=d.getPoolAvailableUsd ? await bounded(d.getPoolAvailableUsd(path,report!.suiPriceUsd)) : available
                    check()
                    if (blocked.has(target.coinType)) continue
                    const size=Number(toRawUnits(Math.min(quotedUsd,pool-slot.reservedUsd,remaining/100),2))/100
                    if(!Number.isFinite(pool)||size<Math.min(5,usd)){log('watch_skip_balance',{path,symbol});continue}
                    if(abort.aborted)break
                    lock.pulse()
                    const id=tradeId(path,profile.id + ':' + target.coinType,size,Date.now())
                    used.add(symbol)
                    Object.assign(slot,{tradeId:id,symbol,reservedUsd:size})
                    const execute=path===1?d.executePath1??executePath1:d.executePath2??executePath2
                    slot.active=(async()=>{
                        const atomicDepositPtb = config.atomicDepositPtb && (path === 2 || !funds?.native.retain)
                        const request={tradeId:id,atomicDepositPtb,symbol,target,usd:size,confirmed:o.confirmOverLimit,dryRun:!live}
                        const result=await execute(request,{config,corridor:profile,
                            sui:d.createSuiAdapter?.(live),publicClients:d.publicClients})
                        trades++
                        const {state}=result
                        const reason=result.reason===undefined?state:redactErrorMessage(Error(result.reason))
                        const failed=state==='failed'||state==='manual_reconcile_required'
                        if (state === 'manual_reconcile_required' && result.assetId === target.coinType && result.corridorId === profile.id) {
                            blocked.add(target.coinType)
                            log('asset_paused', {assetId:target.coinType})
                        } else if(state==='manual_reconcile_required'||/manual_reconcile_required|duplicate_or_inflight/.test(reason)
                            ||!disableCircuitBreaker&&(failed||/breaker/.test(reason))){
                            lastResult=result.reason===undefined?result:{...result,reason}
                            halt(state==='manual_reconcile_required'?state:reason)
                        }
                        slot.cooldownUntil=now()+cooldownSec*1000
                        log(failed?'watch_warning':'watch_trade',{state,reason,path,symbol,...(result.detail !== undefined ? {detail:result.detail} : {})})
                    })().catch(e=>{
                        const reason=redactErrorMessage(e)
                        if (/manual_reconcile_required|duplicate_or_inflight|asset_inflight/.test(reason)) {
                            try { check() } catch { halt('ledger_unavailable') }
                            if (!blocked.has(target.coinType) && reason !== 'asset_inflight') halt(reason)
                        } else if (!disableCircuitBreaker && /breaker/.test(reason)) halt(reason)
                        log('execution_error',{reason,path,symbol,...parseExecutionDiagnostics(reason)})
                    }).finally(()=>{
                        delete slot.active
                        delete slot.symbol
                        delete slot.tradeId
                        slot.reservedUsd=0
                    })
                }
            } catch(e){
                period=Math.min(intervalSec*2**(++errors),60)
                if(!signal.aborted)log('watch_error',{backoffSec:period,error:redactErrorMessage(e)})
            } finally {
                clearTimeout(deadline)
                timeout.abort()
                const best=report?.best
                log('watch_tick',{mode:startup.mode,ready:!errors&&!haltReason&&!signal.aborted,tick:ticks,
                    durationMs:now()-tickStart,scanned,bestSymbol:best?.target.symbol??null,
                    bestPath:best?.path??null,bestEdgeBps:best?.edge??null,bestUsd:best?.usd??null,
                    skippedNoRoute:report?.skippedNoRoute??0,depthBlocked:report?.depthBlocked??0,
                    activeSlots:slots.filter(s=>s.active).length,reservedUsd:slots.reduce((n,s)=>n+s.reservedUsd,0),
                    failedAssets:report?.failedAssets??0,cacheHits:report?.cacheHits??0,cacheMisses:report?.cacheMisses??0})
            }
            if(ticks<(maxTicks??Infinity))await sleep(Math.max(0,period*1000-(now()-tickStart))/1000)
        }
    } finally {
        await d.router?.drain(profile.exchange)
        await Promise.allSettled(slots.map(s=>s.active))
        clearInterval(timer)
        try { unregister?.() } finally { lock.release() }
    }
    if(haltReason)return {state:'halted',reason:haltReason,exitCode:2,ticks,trades,lastResult}
    return {state:'stopped',exitCode:0,ticks,trades}
})
