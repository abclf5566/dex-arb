import { makeTempDir, withTempDir } from './tempDir.ts'
import test from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { closeSync,openSync,readFileSync,rmSync,writeFileSync } from 'node:fs'
import { setImmediate as nextBatch } from 'node:timers/promises'
import { primary,corridorFor } from '../src/adapters/index.ts'
import { latencyLogger,latencyTick } from '../src/core/latencyLog.ts'
import { loadRecords } from '../src/core/ledger.ts'
import { coordinator } from '../src/execution/corridor/coordinator.ts'
import { executePath1 } from '../src/execution/corridor/engine.ts'
import { readBalance } from '../src/execution/corridor/suiChecks.ts'
import { runWatchLoop,type WatchDeps } from '../src/execution/corridor/watch.ts'
import { fetchAftermathQuote } from '../src/strategies/kucoin-sui-arb/clients.ts'
import { KUCOIN_SUI_TARGETS } from '../src/strategies/kucoin-sui-arb/tokens.ts'

test('bounded synchronous enqueue, deferred writes and isolated writer failures',async()=>{
    const lines:string[]=[]
    const emit=latencyLogger(line=>{lines.push(line);throw Error('sink')},2)
    for (const i of [1,2,3]) assert.equal(emit('sample',{i}),undefined)
    assert.equal(lines.length,0)
    await nextBatch()
    const [loss,...kept]=lines.map(line=>JSON.parse(line))
    assert.equal(loss.event,'latency_dropped')
    assert.equal(loss.dropped,1)
    assert.deepEqual(kept.map(r=>r.i),[2,3])
})

test('concurrent request counters preserve fetch promise and errors',async t=>{
    const original=globalThis.fetch
    t.after(()=>{globalThis.fetch=original})
    let pending:Promise<Response>
    const timeout=new DOMException('deadline','TimeoutError')
    globalThis.fetch=()=>pending
    const a=latencyTick('a','a',1), b=latencyTick('b','b',1)
    await Promise.all([a.run(async()=>{
        pending=Promise.resolve(new Response('{}',{status:429}))
        assert.equal(fetch('https://graphql.mainnet.sui.io/graphql'),pending)
        await assert.rejects(fetchAftermathQuote('a','b',1n))
        pending=Promise.reject(timeout)
        await assert.rejects(readBalance('0x1','a'))
    }),b.run(async()=>{
        pending=Promise.resolve(new Response('{}',{status:503}))
        await assert.rejects(readBalance('0x1','a'))
        pending=Promise.reject(timeout)
        await assert.rejects(fetchAftermathQuote('a','b',1n))
    })])
    assert.deepEqual(a.counters,{aftermath429:1,aftermath5xx:0,aftermathTimeout:0,graphql429:1,graphql5xx:0,graphqlTimeout:1})
    assert.deepEqual(b.counters,{aftermath429:0,aftermath5xx:0,aftermathTimeout:1,graphql429:0,graphql5xx:1,graphqlTimeout:0})
})

async function run(routed:boolean,blocked:boolean,enabled:boolean) {
    const dir=makeTempDir('r0-')
    const lines:string[]=[], calls:string[]=[]
    const router=routed?coordinator(2):undefined
    const profiles=routed?[primary,corridorFor('gate')]:[primary]
    const latency=enabled?latencyLogger(line=>lines.push(line)):false
    try {
        const records=await Promise.all(profiles.map(async corridor=>{
            const main=corridor===primary, target=KUCOIN_SUI_TARGETS[main?0:3]
            const ledgerPath=dir+'/'+corridor.id
            const deps:WatchDeps={
                corridor,router,latency,log:()=>{},discoverTargets:async()=>[target],
                publicClients:{
                    fetchKucoinCurrencySui:async()=>({chainId:'sui',contractAddress:target.coinType,isDepositEnabled:true,
                        isWithdrawEnabled:true,withdrawalMinFee:'1',withdrawalMinSize:'2'}),
                    fetchKucoinSymbol:async()=>({enableTrading:true,feeCategory:1,baseIncrement:'0.000001'}),
                    fetchKucoinOrderbook:async()=>({asks:[[1,10000]],bids:[[1,10000]]}),
                    fetchKucoinMidPrice:async()=>1,
                    fetchAftermathQuote:async(_from,_to,n)=>({coinOutRaw:n*(main?120n:95n)/100n,protocols:['Momentum']})
                },
                executePath1:(request,options)=>{
                    assert.ok(main)
                    calls.push([corridor.id,request.symbol,request.usd,request.dryRun].join('/'))
                    if (!blocked) return executePath1(request,options)
                    return executePath1(request,{...options,publicClients:{...options?.publicClients,
                        fetchAftermathQuote:async(_from,_to,n)=>({coinOutRaw:n/2n,protocols:['Momentum']})}})
                }
            }
            await runWatchLoop({usd:50,paths:[1],minEdgeBps:50,maxSlippageBps:50,live:false,
                disableCircuitBreaker:false,ledgerPath,maxTicks:1},deps)
            return loadRecords(ledgerPath).map(({state,reason})=>({state,reason}))
        }))
        await nextBatch()
        return {decisions:{calls,records},events:lines.map(line=>JSON.parse(line))}
    } finally { rmSync(dir,{recursive:true,force:true}) }
}

for (const routed of [true,false]) for (const blocked of [true,false]) {
    test(`watch routed=${routed} blocked=${blocked} preserves decisions`,async()=>{
        const {decisions,events}=await run(routed,blocked,true)
        assert.deepEqual(decisions,(await run(routed,blocked,false)).decisions)
        assert.equal(decisions.calls.length,1)
        const rows=(name:string)=>events.filter(row=>row.event==='latency_'+name)
        const count=routed?2:1
        assert.equal(rows('quote').length,count)
        assert.equal(rows('tick').length,count)
        assert.equal(rows('dispatch').length,routed?2:0)
        assert.equal(rows('coordinator').length,routed?2:0)
        for (const tick of rows('tick')) {
            assert.equal(tick.tickId,tick.corridor+':1')
            assert.ok(tick.tickStartedAt>0 && tick.durationMs>=0)
            assert.equal(tick.timedOut,false)
            assert.equal(tick.timeoutMs,30000)
            for (const key of ['aftermath429','aftermath5xx','aftermathTimeout','graphql429','graphql5xx','graphqlTimeout']) assert.equal(tick[key],0)
            const same=events.filter(row=>row.tickId===tick.tickId)
            assert.ok(same.every(row=>row.venue===tick.venue))
            const quote=same.find(row=>row.event==='latency_quote')
            assert.ok(quote.asset && quote.symbol && quote.path===1 && Number.isFinite(quote.edgeBps) && quote.usd>0)
            if (routed) {
                const dispatch=same.find(row=>row.event==='latency_dispatch')
                const comparison=same.find(row=>row.event==='latency_coordinator')
                assert.equal(dispatch.assets,1)
                assert.equal(comparison.submittedAt,dispatch.submittedAt)
                assert.equal(comparison.coordinatorWaitMs,comparison.coordinatorStartedAt-dispatch.submittedAt)
                assert.equal(comparison.batchVenues.length,2)
            }
        }
        assert.equal(rows('requote').length,1)
        const [leg]=rows('requote'), quote=rows('quote').find(q=>q.venue===primary.exchange)
        assert.ok(leg.tradeId && leg.requoteAt>=quote.quotedAt)
        for (const key of ['asset','path','venue','tickId','quotedAt']) assert.equal(leg[key],quote[key])
        assert.equal(leg.result,blocked?'blocked':'passed')
        assert.equal(leg.reason,blocked?'edge_or_slippage':null)
        if (blocked) assert.equal(leg.plannedAt,null)
        else {
            assert.ok(leg.plannedAt>=leg.requoteAt)
            assert.equal(decisions.records[0][0].state,'planned')
        }
    })
}

test('report filters prefixed input, aggregates and uses lower percentiles',t=>{
    const args=['scripts/latency-report.ts','--since','2027-01-01T00:00:00Z','--until','2027-01-01T00:00:01Z','--json','--input','-']
    const timestamp=Date.parse(args[2])
    const input=[10,20,30000,40000,50000].flatMap((durationMs,i)=>{
        const base={venue:i<2?'a':'b',timestamp:timestamp+(i===4?1000:i)}
        return [
            {...base,event:'latency_tick',durationMs,timedOut:i===3,aftermath429:1,graphqlTimeout:2,graphql5xx:i},
            {...base,event:'latency_coordinator',coordinatorWaitMs:i},
            {...base,event:'latency_requote',result:i?'passed':'blocked',quotedAt:100,plannedAt:i?100+i:null}
        ].map(row=>'journal[1] '+JSON.stringify(row))
    }).join('\n')
    const dir=withTempDir('latency-report-', t)
    writeFileSync(dir+'/input',input)
    const stdin=openSync(dir+'/input','r'), stdout=openSync(dir+'/output','w')
    try {
        const result=spawnSync(process.execPath,args,{stdio:[stdin,stdout,'inherit']})
        assert.ifError(result.error)
        assert.equal(result.status,0)
    } finally { closeSync(stdin);closeSync(stdout) }
    const {overall,venues}=JSON.parse(readFileSync(dir+'/output','utf8'))
    assert.deepEqual(overall.durationMs,{p50:20,p90:30000,p99:30000})
    assert.deepEqual(overall.coordinatorWaitMs,{p50:1,p90:2,p99:2})
    assert.deepEqual(overall.quotedToPlannedMs,{p50:2,p90:2,p99:2})
    assert.equal(overall.timedOutShare,.25)
    assert.equal(overall.atLeast30sShare,.5)
    assert.equal(overall.blockedShare,.25)
    assert.equal(venues.a.blockedShare,.5)
    assert.equal(venues.b.timedOutShare,.5)
    assert.equal(overall.aftermath429,4)
    assert.equal(overall.graphqlTimeout,8)
    assert.equal(overall.graphql5xx,6)
    assert.equal(spawnSync(process.execPath,args.slice(0,3),{stdio:'ignore'}).status,1)
})

test('tick deadline emits timeout even without a completed scan',async()=>{
    const dir=makeTempDir('deadline-')
    const lines:string[]=[]
    try {
        await runWatchLoop({usd:50,minEdgeBps:50,maxSlippageBps:50,live:false,disableCircuitBreaker:false,
            ledgerPath:dir+'/rows',tickTimeoutMs:5,maxTicks:1},{
            latency:latencyLogger(line=>lines.push(line)),log:()=>{},discoverTargets:()=>new Promise(()=>{})
        })
        await nextBatch()
        const tick=JSON.parse(lines[0])
        assert.equal(tick.event,'latency_tick')
        assert.equal(tick.timeoutMs,5)
        assert.equal(tick.timedOut,true)
    } finally { rmSync(dir,{recursive:true,force:true}) }
})

test('unsampled ticks retain slow, failed, timeout and service error details',()=>{
    const recent=Array<number>(90).fill(10).concat(Array<number>(10).fill(100))
    const timing={tickStartedAt:1,durationMs:10,timeoutMs:1000,timedOut:false}
    for (const reason of ['normal','slow','failed','timeout','counter']) {
        const events:string[]=[]
        const tick=latencyTick('test','venue',2,event=>events.push(event))
        tick.quote('asset','symbol',1,5,100)
        assert.deepEqual(events,[])
        if (reason==='counter') tick.counters.graphql5xx++
        const history=recent.slice()
        tick.finish(history,reason==='failed',{...timing,durationMs:reason==='slow'?11:10,timedOut:reason==='timeout'})
        assert.equal(history.length,100)
        assert.deepEqual(events,reason==='normal'?[]:['latency_quote','latency_tick'])
    }
})

test('unsampled ticks keep safety and recovery events immediately and allow late callbacks',async()=>{
    const events:string[]=[]
    const tick=latencyTick('test','venue',2,event=>events.push(event))
    const diagnostics=['latency_presign_retry','latency_presign_exhausted','latency_presign_recovered',
        'latency_scan_quote_timeout','latency_service_backoff','latency_dropped']
    tick.quote('asset','symbol',1,5,100)
    for (const event of diagnostics) tick.emit(event,{})
    assert.deepEqual(events,diagnostics)
    const late=tick.run(async()=>{
        await nextBatch()
        tick.execQueue(1,'requote')
    })
    tick.finish([10],false,{tickStartedAt:1,durationMs:5,timeoutMs:1000,timedOut:false})
    await late
    assert.deepEqual(events,[...diagnostics,'latency_exec_queue'])
})
