import { rmSync } from 'node:fs'
import { claimLoopRequest, runClosedLoopTest } from '../../cli/closedLoopTest.ts'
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
import { cleanCanaryPaths, recordCanarySettlement } from '../../core/rollout.ts'
import { cents, exposure, loopPolicy } from '../../core/corridors.ts'
import {parseExecutionDiagnostics} from "../../core/dynamicSlippage.ts"
import { valid, discoverKucoinSuiTargets, type ResolvedSuiTarget as Target } from './discovery.ts'
export {discoverKucoinSuiTargets}
import { acquire, signals } from '../../core/watchLock.ts'
import * as clients from '../../strategies/kucoin-sui-arb/clients.ts'
import { executePath1, executePath2 } from './engine.ts'
import { DEFAULT_KUCOIN_SUI_EXEC_CONFIG as defaults } from './riskGuard.ts'
import {scan, reportStatus} from './watchScanner.ts'
import { loadRecords, riskStats } from '../../core/ledger.ts'
import { redactErrorMessage, withRedactedErrors } from '../../cex/errors.ts'
import type { Slot, WatchDeps, WatchOptions } from './watchTypes.ts'
import { watchSetup, watchLevels } from './watchSetup.ts'
import { tickDeadline, watchSleep, tickReport } from './watchReport.ts'
export type { WatchDeps, WatchOptions }

export const runWatchLoop=withRedactedErrors(async function watch(o:WatchOptions,d:WatchDeps={}){
    const execQuoteTimeoutMs=execQuoteTimeout(o.execQuoteTimeoutMs)
    const aftermath=aftermathConcurrency(o.aftermathConcurrency)
    const scanQuoteTimeoutMs=clients.scanQuoteTimeout(o.scanQuoteTimeoutMs)
    const {intervalSec,cooldownSec,refreshTokensMin,paths,symbols,usd,minEdgeBps,live,ledgerPath,maxTicks,disableCircuitBreaker,
        profile,adapter,funding,limits,limit,proxyUrl,sizing,config}=watchSetup(o,d)
    const now=d.now??Date.now, fullLimit=limits?.normalLimit??limit
    let inCanary=limits?.rollout==='canary', activeLimit=limit, activeTradeCap=limits?.perTradeLimit??limit
    const log=(event:string,data:object)=>(d.log??console.log)(JSON.stringify({timestamp:now(),corridor:profile.id,event,...data}))
    const rejected = (requestFile:string, reason:string, paths:number[]=[]) =>
        log('loop_request_rejected', {requestFile, paths, reason})
    const controller=new AbortController(), {signal}=controller
    const stop=()=>controller.abort(), sleep=watchSleep(d,signal)
    const decimalsCache=new Map<string,number>()
    const discover=d.discoverTargets??(()=>adapter.discover({symbols,decimalsCache,includeSuspended:true,live,proxyUrl}))
    let targets:Target[]|undefined,lastRefresh=0,marketRefresh=0,ticks=0,trades=0,errors=0
    const {concurrency=6,tickTimeoutMs=30000}=o
    if(!Number.isInteger(concurrency)||concurrency<1||concurrency>12)throw Error('invalid_concurrency')
    if(!Number.isFinite(tickTimeoutMs)||tickTimeoutMs<=0)throw Error('invalid_tick_timeout')
    const cache=new Map() as Parameters<typeof scan>[6]
    const bound = bind(profile, { proxyUrl, owner: config.whitelistedSuiAddress, live }), { exchange, chain } = bound
    const publicApi = { ...clients, fetchKucoinOrderbook: exchange.orderbook, ...observeFees(exchange,log),
        fetchAftermathQuote: chain.quote, fetchKucoinMidPrice: exchange.mid, ...d.publicClients }
    const limiter=d.limiter??createPriorityLimiter({serviceLimits:{aftermath}})
    const waitMs=coordinatorWait(o.coordinatorWaitMs)
    const streamRouter=d.streamRouter??streamCoordinator(1,{waitMs,limiter,now})
    const ownedRouter=d.streamRouter ? undefined : streamRouter
    const scanGql=createRoleSuiGraphql('scan',limiter), execGql=createRoleSuiGraphql('execution',limiter)
    const levels=watchLevels(d,profile,funding,!d.getPoolAvailableUsd && !d.publicClients ?
        {exchange,chain:{...chain,balance:scanGql.readBalance}} : bound,log)
    const slots:Slot[]=[1,2].map(()=>({reservedUsd:0,cooldownUntil:0}))
    let haltReason:string|undefined,lastResult:Awaited<ReturnType<typeof executePath1>>|Awaited<ReturnType<typeof executePath2>>|undefined
    function halt(reason:string){haltReason??=reason;stop()}
    const recentDurations:number[]=[]
    const suspended = new Set<string>(), transferBlocks = new Set<string>()
    let blocked = new Set<string>(), remaining = limit
    function check(){
        const rows = loadRecords(ledgerPath)
        const active = new Set(slots.flatMap(s => s.tradeId ? [s.tradeId] : []))
        const state = exposure(rows, profile.id, active)
        if (state.paused) return halt('manual_reconcile_required')
        for (const assetId of state.blocked) if (!blocked.has(assetId)) log('asset_paused', {assetId})
        blocked = state.blocked
        const unposted = slots.filter(s => s.tradeId && !rows.some(r => r.tradeId === s.tradeId))
        remaining = activeLimit - state.used - unposted.reduce((sum, s) => sum + cents(s.reservedUsd), 0)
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
        if (live && funding && inCanary && state === 'settled' && result.tradeId &&
            recordCanarySettlement(profile, path, result.tradeId, funding.owner, undefined, ledgerPath)) {
            inCanary = false; activeLimit = activeTradeCap = fullLimit
            check()
            log('canary_promoted', { corridor: profile.id, limitCents: fullLimit })
        }
        slot.cooldownUntil=now()+cooldownSec*1000
        log(failed?'watch_warning':'watch_trade',{state,reason,path,symbol,...(result.detail !== undefined ? {detail:result.detail} : {})})
    }
    function onError(e:unknown,path:1|2,target:Target){
        const symbol=target.symbol, reason=redactErrorMessage(e)
        if (/manual_reconcile_required|duplicate_or_inflight|asset_inflight/.test(reason)) {
            try { check() } catch { halt('ledger_unavailable') }
            if (!blocked.has(target.coinType) && reason !== 'asset_inflight') halt(reason)
        } else if (!disableCircuitBreaker && /breaker/.test(reason)) halt(reason)
        log('execution_error',{reason,path,symbol,venue:profile.exchange,
            tradeId:slots[path-1].tradeId,...parseExecutionDiagnostics(reason)})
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
        unregister=(d.registerSignals??signals)(()=>{ownedRouter?.stop();stop()})
        if (live && inCanary) cleanCanaryPaths(profile, [ledgerPath, loopPolicy(profile.id).ledger])
        if (live) log('watch_start', startup)
        while(!signal.aborted&&ticks<(maxTicks??Infinity)){
            const tickStart=now(), beforeTrades=trades, tickStartedAt=Date.now()
            try{lock.pulse();check()}catch(e){halt(redactErrorMessage(e))}
            if(signal.aborted)break
            ticks++
            const latency=latencyTick(profile.id,profile.exchange,ticks,d.latency)
            const req = live && funding ? claimLoopRequest(profile.id, dirname(ledgerPath),
                ps => ps.every(p => !slots[p - 1].active && !streamRouter.busy(profile.exchange, p)), rejected) : undefined
            if (req && funding) {
                const finishes: (() => void)[] = []
                for (const l of req.legs) {
                    slots[l.path - 1].reservedUsd = l.usd
                    slots[l.path - 1].active = new Promise<void>(r => { finishes.push(r) })
                }
                void runClosedLoopTest(req.argv, {
                    execQuoteTimeoutMs, publicClients: d.publicClients, balance: execGql.readBalance,
                    sui: d.createSuiAdapter?.(live) ?? execGql.createAdapter(live, profile.wallet),
                }).then(out => {
                    for (const r of out.results) {
                        if (inCanary && r.state === 'settled' &&
                            recordCanarySettlement(profile, r.path, r.tradeId, funding.owner, undefined, [ledgerPath, out.ledgerPath])) {
                            inCanary = false; activeLimit = fullLimit; activeTradeCap = fullLimit
                            log('canary_promoted', { corridor: profile.id, limitCents: fullLimit })
                        }
                    }
                    const failure = out.results.find(r => r.state === 'rejected') ??
                        (out.exitCode !== 0 ? out.results.find(r => r.state !== 'settled') : undefined)
                    if (failure || out.exitCode !== 0) throw Error(failure?.reason ?? failure?.state ?? 'loop_failed')
                    rmSync(req.runningPath)
                }).catch(e => {
                    rejected(req.requestFile, redactErrorMessage(e), req.legs.map(l => l.path))
                    try { req.reject() } catch (error) { halt(redactErrorMessage(error)) }
                }).finally(() => {
                    for (const l of req.legs) { delete slots[l.path - 1].active; slots[l.path - 1].reservedUsd = 0 }
                    for (const done of finishes) done()
                })
            }
            const {timeout,abort,deadline,bounded}=tickDeadline(signal,tickTimeoutMs)
            let report:Awaited<ReturnType<typeof scan>>|undefined
            let deferredByTrade = false, period=intervalSec, funds: Awaited<ReturnType<typeof levels>>, scanned = 0
            try {
                // While a live trade is in flight and no slot can dispatch, skip CEX scanning to leave rate-limit headroom.
                const activeSlots=slots.filter(s=>s.active).length
                const freePaths=paths.filter(p=>!slots[p-1].active&&!streamRouter.busy(profile.exchange,p))
                const venueBusy = freePaths.length === 0 && paths.every(p => streamRouter.busy(profile.exchange, p))
                deferredByTrade = freePaths.length === 0
                if (deferredByTrade) {
                    log('scan_deferred_active_trade', { tick:ticks, activeSlots,
                        busyReason:venueBusy ? 'coordinator_venue_busy' : 'active_slots',
                        activeTradeId:slots.find(s=>s.active)?.tradeId ?? null })
                } else {
                    if(!targets||now()-lastRefresh>=refreshTokensMin*60000){
                        const discovered=await bounded(latency.run(()=>discover(symbols)))
                        const next=discovered.filter(t=>valid(t.symbol)&&(symbols==='ALL'||symbols.includes(t.symbol)))
                        const previous=(targets??[]).map(t=>t.symbol), current=next.map(t=>t.symbol)
                        targets=next
                        const tracked = new Set(current)
                        for (const block of transferBlocks) if (!tracked.has(block.split(':')[0])) transferBlocks.delete(block)
                        cache.clear()
                        lastRefresh=now()
                        log('tokens_refreshed',{count:current.length,added:current.filter(s=>!previous.includes(s)),
                            removed:previous.filter(s=>!current.includes(s))})
                    }
                    if(tickStart>=marketRefresh){ cache.clear();marketRefresh=tickStart+feeTTL.status }
                    const workers=activeSlots>0?Math.min(concurrency,2):concurrency, readAt=now()
                    funds = await bounded(latency.run(levels))
                    const candidates = targets.filter(t => !blocked.has(t.coinType))
                    scanned = candidates.length
                    const size = Math.min(usd, activeTradeCap / 100, remaining / 100)
                    if (size >= Math.min(5, usd, activeTradeCap / 100) && scanned) {
                        const args:Parameters<typeof scan>=[candidates,freePaths,size,minEdgeBps,publicApi,abort,cache,workers,
                            config.returnSuiToCex && !funds?.native.retain,
                            {venue:profile.exchange,cash:funds?.cash,nativeMist:funds?.swap,compare:size===100,now,...sizing,
                                wallet: funds && funding ? { balanceMist: funds.native.free, reserveMist: funding.reserve,
                                    path2FloorMist: funds.native.floor, readAt } : undefined}]
                        report=await latency.run(()=>runStreamTick({
                            args,d,profile,config,streamRouter,limiter,execGql,signal,bounded,latency,log,now,slots,
                            tickId:profile.id+':'+ticks,
                            get blocked(){return blocked},get remaining(){return remaining},getRemaining(){check();return remaining},
                            pulse:lock.pulse,onResult,onError,scanQuoteTimeoutMs,execQuoteTimeoutMs
                        }))
                    }
                }
                if (report) {
                    reportStatus(report,suspended,log)
                    if (snapshot && (transferBlocks.size || report.transferBlocks.length)) {
                        for (const symbol of [...report.suspended, ...report.reopened]) {
                            transferBlocks.delete(symbol + ':deposit')
                            transferBlocks.delete(symbol + ':withdraw')
                        }
                        for (const block of report.transferBlocks) transferBlocks.add(block)
                    }
                }
                if(abort.aborted) throw abort.reason
                errors=0
            } catch(e){
                period=Math.min(intervalSec*2**(++errors),60)
                if(!signal.aborted)log('watch_error',{backoffSec:period,error:redactErrorMessage(e)})
            } finally {
                clearTimeout(deadline)
                timeout.abort()
                const tick = tickReport({mode:startup.mode,ready:!errors&&!haltReason&&!signal.aborted,
                    ticks,now,tickStart,scanned,report,slots,latency})
                latency.finish(recentDurations,!tick.ready,{tickStartedAt,durationMs:Date.now()-tickStartedAt,timeoutMs:tickTimeoutMs,
                    timedOut:abort.reason?.message==='tick_timeout'})
                log('watch_tick', tick)
                if (snapshot && !signal.aborted) void snapshot({ ...tick, started:tickStart,
                    deferred: !errors && (deferredByTrade || !report),
                    blocks: report ? [...transferBlocks, ...report.nativeBlocked] : undefined,
                    funds:beforeTrades===trades ? funds : undefined, price:report?.suiPriceUsd || undefined,
                    idle: !tick.activeSlots && !paths.some(p => streamRouter.busy(profile.exchange, p)), trades })
            }
            if(ticks<(maxTicks??Infinity))await sleep(Math.max(0,period*1000-(now()-tickStart))/1000)
        }
    } finally {
        ownedRouter?.stop()
        await streamRouter.drain(profile.exchange)
        stop()
        await Promise.allSettled(slots.map(s=>s.active))
        clearInterval(timer)
        try { unregister?.() } finally { lock.release() }
    }
    if(haltReason)return {state:'halted',reason:haltReason,exitCode:2,ticks,trades,lastResult}
    return {state:'stopped',exitCode:0,ticks,trades}
})
