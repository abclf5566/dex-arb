import type { scan } from './watchScanner.ts'
import type { Slot } from './watchTypes.ts'

type Tick = { mode:string; ready:boolean; ticks:number; now:()=>number; tickStart:number; scanned:number
    report:Awaited<ReturnType<typeof scan>>|undefined; slots:Slot[] }
export function tickReport({mode,ready,ticks,now,tickStart,scanned,report,slots}:Tick){
    const best=report?.best
    return {mode,ready,tick:ticks,
        durationMs:now()-tickStart,scanned,bestSymbol:best?.target.symbol??null,
        bestPath:best?.path??null,bestEdgeBps:best?.edge??null,bestUsd:best?.usd??null,
        skippedNoRoute:report?.skippedNoRoute??0,depthBlocked:report?.depthBlocked??0,
        activeSlots:slots.filter(s=>s.active).length,reservedUsd:slots.reduce((n,s)=>n+s.reservedUsd,0),
        failedAssets:report?.failedAssets??0,cacheHits:report?.cacheHits??0,cacheMisses:report?.cacheMisses??0}
}
