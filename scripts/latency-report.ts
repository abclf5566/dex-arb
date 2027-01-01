import { createReadStream } from 'node:fs'
import { createInterface } from 'node:readline'
import { parseArgs } from 'node:util'

function options() {
    try {
        const {values}=parseArgs({options:{
            since:{type:'string'},until:{type:'string'},input:{type:'string',default:'-'},json:{type:'boolean'}
        }})
        const iso=(value='')=>/^\d{4}-\d\d-\d\d(?:T\d\d:\d\d(?::\d\d(?:\.\d+)?)?(?:Z|[+-]\d\d:\d\d)?)?$/.test(value)
            && new Date(value.slice(0,10)).toISOString().startsWith(value.slice(0,10)) ? Date.parse(value) : NaN
        const since=iso(values.since), until=iso(values.until)
        if (since<until && values.input) return {since,until,input:values.input,json:values.json}
    } catch {}
    console.error('Usage: node scripts/latency-report.ts --since <iso> --until <iso> [--input <file|->] [--json]')
    process.exit(1)
}

function distribution(values:number[]) {
    values.sort((a,b)=>a-b)
    const percentile=(p:number)=>values[Math.floor(p*(values.length-1))]??null
    return {p50:percentile(.5),p90:percentile(.9),p99:percentile(.99)}
}

function stats() {
    const plans:number[]=[], waits:number[]=[], durations:number[]=[], execQueueWaits:number[]=[]
    const counts={aftermath429:0,aftermath5xx:0,aftermathTimeout:0,graphql429:0,graphql5xx:0,graphqlTimeout:0}
    const retries={presignRetries:0,presignRecovered:0,presignExhausted:0,scanQuoteTimeouts:0}
    const timeouts=new Map<string,number>()
    let blocked=0, selectedBlocked=0, passed=0, timedOut=0, slow=0
    return {
        add(row:Record<string,unknown>) {
            if (row.event==='latency_presign_retry') retries.presignRetries++
            if (row.event==='latency_presign_recovered') retries.presignRecovered++
            if (row.event==='latency_presign_exhausted') retries.presignExhausted++
            if (row.event==='latency_scan_quote_timeout' && typeof row.venue==='string') {
                retries.scanQuoteTimeouts++
                timeouts.set(row.venue,(timeouts.get(row.venue)??0)+1)
            }
            if (row.event==='latency_tick' && typeof row.durationMs==='number') {
                durations.push(row.durationMs)
                if (row.timedOut===true) timedOut++
                if (row.durationMs>=30000) slow++
                for (const key of Object.keys(counts) as (keyof typeof counts)[]) {
                    const value=row[key]
                    if (typeof value==='number') counts[key]+=value
                }
            }
            if (row.event==='latency_coordinator' && typeof row.coordinatorWaitMs==='number') waits.push(row.coordinatorWaitMs)
            if (row.event==='latency_exec_queue' && typeof row.waitMs==='number') execQueueWaits.push(row.waitMs)
            if (row.event==='latency_selected_blocked') selectedBlocked++
            if (row.event==='latency_requote') {
                if (row.result==='passed') passed++
                if (row.result==='blocked') blocked++
                if (typeof row.quotedAt==='number' && typeof row.plannedAt==='number') plans.push(row.plannedAt-row.quotedAt)
            }
        },
        report() {
            const ticks=durations.length
            const totalBlocked=blocked+selectedBlocked
            return {...retries,scanQuoteTimeoutsByVenue:Object.fromEntries(timeouts),
                ticks,passed,blocked,selectedBlocked,quotedToPlannedMs:distribution(plans),coordinatorWaitMs:distribution(waits),
                execQueueWaitMs:distribution(execQueueWaits),execQueueCount:execQueueWaits.length,
                durationMs:distribution(durations),timedOutShare:ticks?timedOut/ticks:null,atLeast30sShare:ticks?slow/ticks:null,
                blockedShare:passed+totalBlocked?totalBlocked/(passed+totalBlocked):null,...counts}
        }
    }
}

const {since,until,input,json}=options()
const overall=stats(), venues=new Map<string,ReturnType<typeof stats>>()
const events=/^latency_(quote|dispatch|coordinator|tick|requote|exec_queue|selected_blocked|presign_(retry|recovered|exhausted)|scan_quote_timeout)$/
try {
    const stream=input==='-'?process.stdin:createReadStream(input)
    for await (const line of createInterface({input:stream,crlfDelay:Infinity})) {
        let row
        try { row=JSON.parse(line.slice(line.indexOf('{'))) } catch { continue }
        if (typeof row?.venue!=='string' || !events.test(row.event)) continue
        const time=typeof row.timestamp==='string'?Date.parse(row.timestamp):row.timestamp
        if (!(typeof time==='number' && time>=since && time<until)) continue
        if (!venues.has(row.venue)) venues.set(row.venue,stats())
        venues.get(row.venue)!.add(row)
        overall.add(row)
    }
    const reports=Object.fromEntries(Array.from(venues,([venue,group])=>[venue,group.report()]))
    console.log(JSON.stringify({overall:overall.report(),venues:reports},null,json?0:2))
} catch {
    console.error('Cannot read latency input')
    process.exitCode=1
}
