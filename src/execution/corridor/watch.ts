import { execQuoteTimeout } from './execTimeout.ts'
import { aftermathConcurrency, createPriorityLimiter } from '../../core/priorityLimiter.ts'
import { coordinatorWait, streamCoordinator } from './streamCoordinator.ts'
import { createRoleSuiGraphql } from './suiClients.ts'
import { runStreamTick } from './watchStream.ts'
import { latencyTick } from '../../core/latencyLog.ts'
import { dirname } from 'node:path'
import { watchSnapshot } from '../../dashboard/watchSnapshot.ts'
import {feeTTL,observeFees} from '../../cex/feeManager.ts'
import { bind } from '../../adapters/index.ts'
import { cents, exposure } from '../../core/corridors.ts'
import {parseExecutionDiagnostics} from "../../core/dynamicSlippage.ts"
import {valid,discoverKucoinSuiTargets} from './discovery.ts'
export {discoverKucoinSuiTargets}
import { acquire, signals } from '../../core/watchLock.ts'
import * as clients from '../../strategies/kucoin-sui-arb/clients.ts'
import { toRawUnits } from '../../strategies/kucoin-sui-arb/tokens.ts'
import { executePath1, executePath2 } from './engine.ts'
import { DEFAULT_KUCOIN_SUI_EXEC_CONFIG as defaults } from './riskGuard.ts'
import {scan, reportStatus} from './watchScanner.ts'
import { tradeId, loadRecords, riskStats } from '../../core/ledger.ts'
import { redactErrorMessage, withRedactedErrors } from '../../cex/errors.ts'
import type { ResolvedSuiTarget as Target } from './types.ts'
import type { Slot, WatchDeps, WatchOptions } from './watchTypes.ts'
import { watchSetup } from './watchSetup.ts'
import { tickDeadline, watchSleep } from './watchTiming.ts'
import { watchLevels } from './watchFunding.ts'
import { tickReport } from './watchReport.ts'
export type { WatchDeps, WatchOptions }

export const runWatchLoop=withRedactedErrors(async function watch(o:WatchOptions,d:WatchDeps={}){
    const execQuoteTimeoutMs=execQuoteTimeout(o.execQuoteTimeoutMs)
    const aftermath=aftermathConcurrency(o.aftermathConcurrency)
    const scanQuoteTimeoutMs=clients.scanQuoteTimeout(o.scanQuoteTimeoutMs)
    const {intervalSec,cooldownSec,refreshTokensMin,paths,symbols,usd,minEdgeBps,live,ledgerPath,maxTicks,disableCircuitBreaker,
        profile,adapter,funding,limits,limit,proxyUrl,sizing,config}=watchSetup(o,d)
    const now=d.now??Date.now
    const log=(event:string,data:object)=>(d.log??console.log)(JSON.stringify({timestamp:now(),corridor:profile.id,event,...data}))
    const controller=new AbortController()
    const {signal}=controller
    const stop=()=>controller.abort()
    const sleep=watchSleep(d,signal)
    const decimalsCache=new Map<string,number>()
    const discover=d.discoverTargets??(()=>adapter.discover({symbols,decimalsCache,includeSuspended:true,live,proxyUrl}))
    let targets:Target[]|undefined,lastRefresh=0,ticks=0,trades=0,errors=0
    const {concurrency=6,tickTimeoutMs=30000}=o
    if(!Number.isInteger(concurrency)||concurrency<1||concurrency>12)throw Error('invalid_concurrency')
    if(!Number.isFinite(tickTimeoutMs)||tickTimeoutMs<=0)throw Error('invalid_tick_timeout')
    let marketRefresh=0
    const cache=new Map() as Parameters<typeof scan>[6]
    const bound = bind(profile, { proxyUrl, owner: config.whitelistedSuiAddress, live })
    const { exchange, chain } = bound
    const publicApi = { ...clients, fetchKucoinOrderbook: exchange.orderbook, ...observeFees(exchange,log),
        fetchAftermathQuote: chain.quote, fetchKucoinMidPrice: exchange.mid, ...d.publicClients }
    const router=o.streamDispatch===true ? undefined : d.router
    const limiter=o.streamDispatch===true ? d.limiter??createPriorityLimiter({serviceLimits:{aftermath}}) : undefined
    const waitMs=limiter ? coordinatorWait(o.coordinatorWaitMs) : undefined
    const streamRouter=limiter ? d.streamRouter??streamCoordinator(1,{waitMs,limiter,now}) : undefined
    const ownedRouter=d.streamRouter ? undefined : streamRouter
    const scanGql=limiter && createRoleSuiGraphql('scan',limiter)
    const execGql=limiter && createRoleSuiGraphql('execution',limiter)
    const levels=watchLevels(d,profile,funding,scanGql && !d.getPoolAvailableUsd && !d.publicClients ?
        {exchange,chain:{...chain,balance:scanGql.readBalance}} : bound,log)
    const slots:Slot[]=[1,2].map(()=>({reservedUsd:0,cooldownUntil:0}))
    let haltReason:string|undefined,lastResult:Awaited<ReturnType<typeof executePath1>>|Awaited<ReturnType<typeof executePath2>>|undefined
    function halt(reason:string){haltReason??=reason;stop()}
    const suspended = new Set<string>()
    const transferBlocks = new Set<string>()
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
    function onResult(result:NonNullable<typeof lastResult>,path:1|2,target:Target){
        const slot=slots[path-1],symbol=target.symbol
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
    }
    function onError(e:unknown,path:1|2,target:Target){
        const symbol=target.symbol
        const reason=redactErrorMessage(e)
        if (/manual_reconcile_required|duplicate_or_inflight|asset_inflight/.test(reason)) {
            try { check() } catch { halt('ledger_unavailable') }
            if (!blocked.has(target.coinType) && reason !== 'asset_inflight') halt(reason)
        } else if (!disableCircuitBreaker && /breaker/.test(reason)) halt(reason)
        log('execution_error',{reason,path,symbol,...parseExecutionDiagnostics(reason)})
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
    const snapshot = live && funding && !d.getPoolAvailableUsd
        ? watchSnapshot(dirname(ledgerPath), profile, exchange, () => log('dashboard_snapshot_unavailable', {}), now)
        : undefined
    const timer=setInterval(()=>{try{lock.pulse()}catch{halt('lock_lost')}},10000)
    try {
        unregister=(d.registerSignals??signals)(()=>{router?.stop();ownedRouter?.stop();stop()})
        if (live) log('watch_start', startup)
        while(!signal.aborted&&ticks<(maxTicks??Infinity)){
            const tickStart=now(), beforeTrades=trades, tickStartedAt=Date.now()
            try{lock.pulse();check()}catch(e){halt(redactErrorMessage(e))}
            if(signal.aborted)break
            ticks++
            const latency=latencyTick(profile.id,profile.exchange,ticks,d.latency)
            const {timeout,abort,deadline,bounded}=tickDeadline(signal,tickTimeoutMs)
            let report:Awaited<ReturnType<typeof scan>>|undefined
            // Function-scoped so a routed execution remains visible across ticks.
            var routedTradeId: string | undefined
            let deferredByTrade = false
            let period=intervalSec, funds: Awaited<ReturnType<typeof levels>>, scanned = 0
            try {
                // While a live trade is in flight and no slot can dispatch, skip CEX scanning to leave rate-limit headroom.
                const activeSlots=slots.filter(s=>s.active).length
                const dispatchable=paths.some(p=>!slots[p-1].active&&slots[p-1].cooldownUntil<=now())
                const venueBusy = (streamRouter??router)?.busy(profile.exchange)
                deferredByTrade = !!(venueBusy || targets && activeSlots > 0 && !dispatchable)
                if (deferredByTrade) {
                    log('scan_deferred_active_trade', { tick:ticks, activeSlots,
                        busyReason:venueBusy ? 'coordinator_venue_busy' : 'active_slots',
                        activeTradeId:slots.find(s=>s.active)?.tradeId ?? routedTradeId ?? null })
                } else {
                    if(!targets||now()-lastRefresh>=refreshTokensMin*60000){
                        const next=(await bounded(latency.run(()=>discover(symbols)))).filter(t=>valid(t.symbol)&&(symbols==='ALL'||symbols.includes(t.symbol)))
                        const previous=(targets??[]).map(t=>t.symbol), current=next.map(t=>t.symbol)
                        targets=next
                        if (transferBlocks.size) {
                            const tracked = new Set(current)
                            for (const block of transferBlocks) if (!tracked.has(block.split(':')[0])) transferBlocks.delete(block)
                        }
                        cache.clear()
                        lastRefresh=now()
                        log('tokens_refreshed',{count:current.length,added:current.filter(s=>!previous.includes(s)),
                            removed:previous.filter(s=>!current.includes(s))})
                    }
                    if(tickStart>=marketRefresh){ cache.clear();marketRefresh=tickStart+feeTTL.status }
                    const workers=activeSlots>0?Math.min(concurrency,2):concurrency
                    const readAt = now()
                    funds = await bounded(latency.run(levels))
                    const candidates = targets.filter(t => !blocked.has(t.coinType))
                    scanned = candidates.length
                    const size = Math.min(usd, remaining / 100)
                    if (size >= Math.min(5, usd) && scanned) {
                        const args:Parameters<typeof scan>=[candidates,paths,size,minEdgeBps,publicApi,abort,cache,workers,
                            config.returnSuiToCex && !funds?.native.retain,
                            {venue:profile.exchange,cash:funds?.cash,nativeMist:funds?.swap,compare:size===100,now,...sizing,
                                wallet: funds && funding ? { balanceMist: funds.native.free, reserveMist: funding.reserve,
                                    path2FloorMist: funds.native.floor, readAt } : undefined}]
                        if (streamRouter && limiter && execGql) {
                            report=await latency.run(()=>runStreamTick({
                                args,d,profile,config,streamRouter,limiter,execGql,signal,bounded,round:ticks,tickId:profile.id+':'+ticks,latency,log,now,slots,
                                get blocked(){return blocked},get remaining(){return remaining},getRemaining(){check();return remaining},
                                pulse:lock.pulse,onResult,onError,scanQuoteTimeoutMs,execQuoteTimeoutMs
                            }))
                        } else report=await bounded(latency.run(()=>scan(...args)))
                    }
                }
                if (report) {
                    reportStatus(report,suspended,log,usd)
                    if (snapshot && (transferBlocks.size || report.transferBlocks.length)) {
                        for (const symbol of [...report.suspended, ...report.reopened]) {
                            transferBlocks.delete(symbol + ':deposit')
                            transferBlocks.delete(symbol + ':withdraw')
                        }
                        for (const block of report.transferBlocks) transferBlocks.add(block)
                    }
                }
                if(streamRouter && abort.aborted) throw abort.reason
                errors=0
                if (router && report) {
                    const tick=report
                    await bounded(router.submit({
                        latency, assets:scanned, venue:profile.exchange, report, signal:abort, usd, threshold:minEdgeBps, remaining:remaining/100, log,
                        eligible:(path)=>slots[path-1].cooldownUntil<=now(),
                        execute:async(choice,leg)=>{
                            check()
                            const path=choice.path
                            const target=tick.routes.find(r=>r.asset===choice.asset && r.path===path)?.target
                            if(!target || signal.aborted || blocked.has(choice.asset) || cents(leg.usd)>remaining)return false
                            lock.pulse()
                            const execute=path===1?d.executePath1??executePath1:d.executePath2??executePath2
                            const request={symbol:target.symbol,target,usd:leg.usd,dryRun:!live,
                                returnSuiToCex:config.returnSuiToCex && path===1 && !funds?.native.retain,
                                tradeId:tradeId(path,profile.id+':'+choice.asset,leg.usd,Date.now())}
                            const deps={config,execQuoteTimeoutMs,corridor:profile,sharedWallet:true,publicClients:d.publicClients}
                            routedTradeId = request.tradeId
                            try {
                                const result=await latency.run(()=>execute(request,deps))
                                    .catch(error=>{log('execution_error',{reason:redactErrorMessage(error)});return undefined})
                                if(!result)return false
                                trades++
                                slots[path-1].cooldownUntil=now()+cooldownSec*1000
                                log('watch_trade',{state:result.state,reason:result.reason,symbol:target.symbol,path,usd:leg.usd})
                                return live ? result.state==='settled' : result.state==='planned'
                            } finally { routedTradeId = undefined }
                        }
                    }))
                }
                const used=new Set<string>()
                for(const {target,path,usd:quotedUsd} of Object.values(router||streamRouter?{}:report?.winnerByPath??{}).sort((a,b)=>b.profit-a.profit)){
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
                        const returnSuiToCex = config.returnSuiToCex && path === 1 && !funds?.native.retain
                        const request={tradeId:id,returnSuiToCex,symbol,target,usd:size,dryRun:!live}
                        const result=await latency.run(()=>execute(request,{config,execQuoteTimeoutMs,corridor:profile,
                            sui:d.createSuiAdapter?.(live),publicClients:d.publicClients}))
                        onResult(result,path,target)
                    })().catch(e=>onError(e,path,target)).finally(()=>{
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
                const tick = tickReport({mode:startup.mode,ready:!errors&&!haltReason&&!signal.aborted,
                    ticks,now,tickStart,scanned,report,slots})
                latency.emit('latency_tick',{tickStartedAt,durationMs:Date.now()-tickStartedAt,timeoutMs:tickTimeoutMs,
                    timedOut:abort.reason?.message==='tick_timeout',...latency.counters})
                log('watch_tick', tick)
                if (snapshot && !signal.aborted) void snapshot({ ...tick, started:tickStart,
                    deferred: !errors && (deferredByTrade || !report),
                    blocks: report ? [...transferBlocks, ...report.nativeBlocked] : undefined,
                    funds:beforeTrades===trades ? funds : undefined, price:streamRouter && !report?.suiPriceUsd ? undefined : report?.suiPriceUsd,
                    idle: !tick.activeSlots && !(streamRouter??router)?.busy(profile.exchange), trades })
            }
            if(ticks<(maxTicks??Infinity))await sleep(Math.max(0,period*1000-(now()-tickStart))/1000)
        }
    } finally {
        ownedRouter?.stop()
        await (streamRouter??router)?.drain(profile.exchange)
        if(streamRouter) stop()
        await Promise.allSettled(slots.map(s=>s.active))
        clearInterval(timer)
        try { unregister?.() } finally { lock.release() }
    }
    if(haltReason)return {state:'halted',reason:haltReason,exitCode:2,ticks,trades,lastResult}
    return {state:'stopped',exitCode:0,ticks,trades}
})
