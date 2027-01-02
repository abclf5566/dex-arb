import { setTimeout as delay } from 'node:timers/promises'
import type { latencyTick } from '../../core/latencyLog.ts'
import { summary } from '../../core/routing.ts'
import type { ScanReport } from './watchScanner.ts'
import type { Slot, WatchDeps } from './watchTypes.ts'

type Tick = { mode:string; ready:boolean; ticks:number; now:()=>number; tickStart:number; scanned:number
    report:ScanReport|undefined; slots:Slot[]; latency?:ReturnType<typeof latencyTick> }
export function tickReport({mode,ready,ticks,now,tickStart,scanned,report,slots,latency}:Tick){
    const best=report?.best
    const waits=latency?.aftermath.scanWaits.slice().sort((a,b)=>a-b) ?? []
    return {mode,ready,tick:ticks,
        aftermathHttpCalls:latency?.aftermath.httpCalls ?? 0,
        aftermathScanWaitP50Ms:waits[Math.floor(0.5*(waits.length-1))] ?? 0,
        aftermathScanWaitMaxMs:waits.at(-1) ?? 0,
        durationMs:now()-tickStart,scanned,bestSymbol:best?.target.symbol??null,
        bestPath:best?.path??null,bestEdgeBps:best?.edge??null,bestUsd:best?.usd??null,
        preSkipped:report?.preSkipped??{gas_reserve:0,min_withdraw:0},
        skippedNoRoute:report?.skippedNoRoute??0,depthBlocked:report?.depthBlocked??0,
        activeSlots:slots.filter(s=>s.active).length,reservedUsd:slots.reduce((n,s)=>n+s.reservedUsd,0),
        failedAssets:report?.failedAssets??0,cacheHits:report?.cacheHits??0,cacheMisses:report?.cacheMisses??0}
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

export function watchSleep(d:WatchDeps,signal:AbortSignal){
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
    return sleep
}

export function tickDeadline(signal:AbortSignal,tickTimeoutMs:number){
    const timeout=new AbortController()
    const abort=AbortSignal.any([signal,timeout.signal])
    const deadline=setTimeout(()=>timeout.abort(Error('tick_timeout')),tickTimeoutMs)
    const expired=new Promise<never>((_,reject)=>abort.addEventListener('abort',()=>reject(abort.reason),{once:true}))
    expired.catch(() => {})
    const bounded=<T>(p:Promise<T>)=>Promise.race([p,expired])
    return {timeout,abort,deadline,bounded}
}
