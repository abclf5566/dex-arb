import { summary } from '../../core/routing.ts'
import type { ScanReport } from './watchScanner.ts'
import type { Slot } from './watchTypes.ts'

type Tick = { mode:string; ready:boolean; ticks:number; now:()=>number; tickStart:number; scanned:number
    report:ScanReport|undefined; slots:Slot[] }
export function tickReport({mode,ready,ticks,now,tickStart,scanned,report,slots}:Tick){
    const best=report?.best
    return {mode,ready,tick:ticks,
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
