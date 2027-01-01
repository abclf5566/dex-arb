import { rank, splitTrials, summary, type Choice, type Leg } from '../../core/routing.ts'
import type { scan } from './watchScanner.ts'

export interface Round {
    latency?:ReturnType<typeof import('../../core/latencyLog.ts').latencyTick>
    assets?:number
    submittedAt?:number
    venue:string
    report:Awaited<ReturnType<typeof scan>>
    signal:AbortSignal
    usd:number
    threshold:number
    remaining:number
    eligible:(path:1|2, totalUsd:number)=>boolean
    execute:(choice:Choice,leg:Leg)=>Promise<boolean>
    log:(event:string,data:object)=>void
}

// Compare one recent report per venue. Never make the healthy watcher wait for a failed peer indefinitely.
export function coordinator(count:number, waitMs=2000) {
    let pending:Round[]=[]
    let timer:ReturnType<typeof setTimeout>|undefined
    const active = new Map<string,Promise<void>>()
    const assets = new Set<string>()
    let stopping=false
    const resolvers=new Map<Round,()=>void>()
    async function compare(rounds:Round[]) {
        const current=rounds.filter(r=>!r.signal.aborted && !active.has(r.venue))
        if(!current.length || stopping)return
        const coordinatorStartedAt=Date.now(), batchVenues=current.map(r=>r.venue)
        for (const {latency,submittedAt} of current) if (submittedAt!==undefined)
            latency?.emit('latency_coordinator',{submittedAt,coordinatorStartedAt,coordinatorWaitMs:coordinatorStartedAt-submittedAt,batchVenues})
        const {usd,threshold,log}=current[0]
        const lookup=(venue:string)=>current.find(r=>r.venue===venue)!
        const curves=current.flatMap(r=>r.report.routes)
        const trials=current.flatMap(r=>r.report.trials)
        const splits=await splitTrials(curves,usd,AbortSignal.any(current.map(r=>r.signal)))
        if(current.some(r=>r.signal.aborted) || stopping)return
        const sorted=rank([...trials,...splits],threshold)
        const best=sorted.find(x=>!assets.has(x.asset) && x.usd<=usd && x.legs.every(l=>{
            const peer=lookup(l.venue)
            return !active.has(l.venue) && l.usd<=peer.remaining && peer.eligible(x.path,x.usd)
        }))
        const top=(items:Choice[])=>items.length ? summary(items.reduce((a,b)=>a.profit>=b.profit?a:b)) : null
        log('route_comparison',{venues:current.map(r=>r.venue),splitCount:splits.length,
            single:current.map(r=>({venue:r.venue,best:top(r.report.trials)})),split:top(splits),
            researchBest:sorted[0] ? summary(sorted[0]) : null,selected:best ? summary(best) : null})
        if(!best)return
        assets.add(best.asset)
        const task=Promise.resolve().then(async()=>{
            for(const leg of best.legs){
                if(stopping || !await lookup(leg.venue).execute(best,leg)) {
                    log('route_aborted',{venue:leg.venue,reason:'leg_not_settled'})
                    break
                }
            }
        }).catch(()=>log('route_aborted',{reason:'execution_failed'})).finally(()=>{
            assets.delete(best.asset)
            for(const leg of best.legs)active.delete(leg.venue)
        })
        for(const leg of best.legs)active.set(leg.venue,task)
    }
    function flush(){
        clearTimeout(timer)
        timer=undefined
        const rounds=pending
        pending=[]
        void compare(rounds).catch(()=>rounds[0]?.log('route_aborted',{reason:'comparison_failed'})).finally(()=>{
            for(const r of rounds){resolvers.get(r)?.();resolvers.delete(r)}
        })
    }
    return {
        submit(round:Round) {
            if (round.latency) {
                round.submittedAt=Date.now()
                round.latency.emit('latency_dispatch',{submittedAt:round.submittedAt,assets:round.assets})
            }
            if(active.has(round.venue) || stopping)return Promise.resolve()
            return new Promise<void>(resolve=>{
                resolvers.set(round,resolve)
                pending.push(round)
                if(pending.length>=count-active.size)flush()
                else timer??=setTimeout(flush,waitMs)
            })
        },
        busy:(venue:string)=>active.has(venue),
        stop:()=>{stopping=true;flush()},
        drain:async(venue?:string)=>{if(venue)await active.get(venue);else await Promise.all(active.values())}
    }
}
