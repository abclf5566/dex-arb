import { withTempDir } from './tempDir.ts'
import {isolatedRollout} from './rolloutFixture.ts'
import {dryPaths} from './dryPaths.ts'
import test from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, rmSync, writeFileSync } from 'node:fs'
import { dirname, resolve } from 'node:path'
import { runCli } from '../scripts/exec-kucoin-sui.ts'
import { discoverKucoinSuiTargets, runWatchLoop, loadPolicy, type WatchDeps, type WatchOptions } from '../src/execution/corridor/index.ts'
import { KUCOIN_SUI_TARGETS, SUI_TOKEN } from '../src/strategies/kucoin-sui-arb/tokens.ts'

const targets=[KUCOIN_SUI_TARGETS[0],KUCOIN_SUI_TARGETS[3]]
const chain={chainId:'sui',isDepositEnabled:true,isWithdrawEnabled:true,withdrawalMinFee:'1',withdrawalMinSize:'2'}
const record={tradeId:'test',symbol:'NAVX',usd:100,dryRun:false,at:Date.now(),state:'planned' as const}
function fixture(){
    const logs:string[]=[], calls:string[]=[], sleeps:number[]=[]
    const o:WatchOptions={ledgerPath:withTempDir('watch-')+'/ledger',maxTicks:1,paths:[1],usd:100,
        minEdgeBps:50,maxSlippageBps:50,live:false,disableCircuitBreaker:false}
    const d:WatchDeps={
        discoverTargets:async()=>targets,
        publicClients:{
            fetchKucoinCurrencySui:async s=>({...chain,contractAddress:s==='SUI'?SUI_TOKEN.coinType:targets.find(t=>t.symbol===s)!.coinType}),
            fetchKucoinSymbol:async()=>({enableTrading:true,feeCategory:1,baseIncrement:'0.000001'}),
            fetchKucoinOrderbook:async()=>({asks:[[1,10000]],bids:[[1,10000]]}),
            fetchKucoinMidPrice:async()=>1,
            fetchAftermathQuote:async (input,_out,amount=100n*1000000000n)=>({protocols:['Momentum','Turbos'],coinOutRaw:
                amount*(input===SUI_TOKEN.coinType?130n:input===targets[1].coinType?112n:107n)/100n})
        },
        executePath1:async r=>{calls.push('1'+r.symbol);return {...record,path:1}},
        executePath2:async r=>{calls.push('2'+r.symbol);return {...record,path:2}},
        sleep:async ms=>{sleeps.push(ms)},log:s=>logs.push(s)
    }
    return {o,d,logs,calls,sleeps}
}
test('watch flags fail closed',async()=>{
    for(const [key,value,error] of [['interval-sec','4','interval'],['refresh-tokens-min','0','refresh_interval'],
        ['cooldown-sec','NaN','cooldown'],['paths','2,1','paths'],['symbols','SUI','symbols']]){
        await assert.rejects(runCli(['--watch','--usd','100','--'+key,value]),new RegExp('invalid_'+error))
    }
})
test('exclusive lock and cleanup',async()=>{
    const {o,d}=fixture()
    let blocked=false
    d.discoverTargets=async()=>{
        await assert.rejects(runWatchLoop(o,d),/watch_daemon_already_running/)
        blocked=true
        return []
    }
    await runWatchLoop(o,d)
    assert.ok(blocked&&!existsSync(o.ledgerPath+'.watch.lock'))
})
test('idle scan stays public',async()=>{
    const {o,d,logs,calls}=fixture()
    d.createSuiAdapter=()=>{calls.push('adapter');throw Error()}
    await runWatchLoop({...o,minEdgeBps:5000},d)
    assert.deepEqual(calls,[])
    assert.equal(logs.map(s=>JSON.parse(s)).find(e=>e.event==='watch_tick').bestSymbol,'LOFI')
})
test('only best trade then cooldown',async()=>{
    const {o,d,calls,sleeps,logs}=fixture()
    d.discoverTargets=async()=>[targets[1],targets[0]]
    d.now=()=>sleeps.length*10000
    await runWatchLoop({...o,maxTicks:2,concurrency:1},d)
    const ticks=logs.map(s=>JSON.parse(s)).filter(e=>e.event==='watch_tick')
    assert.deepEqual(ticks.map(t=>t.bestSymbol),['LOFI','LOFI'])
    assert.deepEqual(calls,['1LOFI'])
    assert.deepEqual(sleeps,[10000])
})
test('both paths compete without static approvals',async()=>{
    const {o,d,calls}=fixture()
    d.now=()=>1000
    await runWatchLoop({...o,paths:[1,2],symbols:['NAVX'],maxTicks:2},d)
    assert.deepEqual(calls,['2NAVX','1NAVX'])
})
test('production launch forwards live options with an isolated ledger', async t => {
    const {o,d}=fixture()
    const cwd = process.cwd(), dir = dirname(o.ledgerPath)
    const total = process.env.ARB_TOTAL_USD_CENTS
    delete process.env.ARB_TOTAL_USD_CENTS
    // Live mode requires the canonical relative path. Resolve it inside this fixture.
    process.chdir(dir)
    t.after(() => {
        process.chdir(cwd)
        if (total !== undefined) process.env.ARB_TOTAL_USD_CENTS = total
        rmSync(dir, { recursive: true, force: true })
    })
    isolatedRollout(t)
    d.getPoolAvailableUsd=async()=>100
    d.loadPolicy=()=>({...loadPolicy(dryPaths()),enabled:true})
    let forwarded:unknown
    d.executePath2=async(r,{config:c}={})=>{
        forwarded=[Object.hasOwn(r,'confirmed'),r.usd,c?.minEdgeBps,c?.liveTradingEnabled,r.dryRun,c?.disableCircuitBreaker,c?.ledgerPath && resolve(c.ledgerPath)]
        return {...record,path:2}
    }
    const args = '--watch --interval-sec 10 --symbols NAVX,LOFI --paths 1,2 --usd 100 --min-edge-bps 50 ' +
        '--live --confirm-live --disable-circuit-breaker --max-ticks 1'
    await assert.rejects(runCli([...args.split(' '), '--ledger', o.ledgerPath], d), /live_ledger_override_forbidden/)
    await runCli(args.split(' '),d)
    assert.deepEqual(forwarded,[false,100,50,true,false,true,resolve(dir,'ledger/kucoin-sui-exec.jsonl')])
})
test('historical and current breakers and explicit bypass',async()=>{
    for(const states of [['settled'],['failed','failed'],['manual_reconcile_required'],['sui_swap_submitted']]){
        const {o,d,logs}=fixture()
        writeFileSync(o.ledgerPath,states.map((state,i)=>JSON.stringify({...record,state,tradeId:String(i),realizedUsd:state==='settled'?-5:0})+'\n').join(''))
        const halted=await runWatchLoop(o,d)
        assert.equal(halted.exitCode,2)
        assert.equal(halted.ticks,0)
        d.executePath1=async()=>({...record,path:1,state:'failed'})
        if(states[0]!=='settled'&&states[0]!=='failed'){assert.equal((await runWatchLoop({...o,disableCircuitBreaker:true},d)).exitCode,2);continue}
        assert.equal((await runWatchLoop({...o,disableCircuitBreaker:true},d)).exitCode,0)
        assert.ok(logs.map(s=>JSON.parse(s)).some(e=>e.event==='watch_warning'&&e.state==='failed'))
        writeFileSync(o.ledgerPath,'')
        assert.equal((await runWatchLoop(o,d)).exitCode,2)
    }
})
test('discovery caches metadata and refresh replaces disabled markets',async()=>{
    const {o,d,logs}=fixture()
    let now=0,metadata=0,refreshes=0
    const decimalsCache=new Map<string,number>()
    const symbols=['NAVX','LOFI','SUI','USDC']
    const request:typeof fetch=async url=>{
        if(String(url).includes('graphql')){
            metadata++
            return Response.json({data:{coinMetadata:{decimals:9}}})
        }
        const data=String(url).endsWith('symbols')?symbols.map(s=>({symbol:s+'-USDT',enableTrading:true})):
            symbols.map((currency,i)=>({currency,chains:[{...chain,contractAddress:targets[i%2].coinType,isDepositEnabled:i>=2||i===Number(now>=1200000)}]}))
        return Response.json({data,code:'200000'})
    }
    d.discoverTargets=async symbols=>{
        refreshes++
        return discoverKucoinSuiTargets({fetch:request,decimalsCache,symbols})
    }
    d.now=()=>now
    d.sleep=async()=>{now+=1200000}
    d.publicClients!.fetchAftermathQuote=async()=>({coinOutRaw:1n,protocols:[]})
    await runWatchLoop({...o,maxTicks:3},d)
    assert.equal(refreshes,3)
    assert.equal(metadata,2)
    assert.deepEqual(JSON.parse(logs[2]).added,['LOFI'])
    assert.deepEqual(JSON.parse(logs[2]).removed,['NAVX'])
    assert.equal(JSON.parse(logs[1]).skippedNoRoute,1)
    assert.equal(JSON.parse(logs[0]).count,1)
})
test('redacted capped backoff',async()=>{
    // Use a fixed clock to measure the backoff independently of scan duration.
    const {o,d,sleeps,logs}=fixture()
    d.now=()=>0
    d.publicClients!.fetchKucoinMidPrice=async()=>{throw Error('apiKey=samplevalue')}
    await runWatchLoop({...o,maxTicks:4},d)
    assert.deepEqual(sleeps,[20000,40000,60000])
    assert.doesNotMatch(logs.join(''),/samplevalue/)
    assert.match(logs.join(''),/redacted/)
})
test('shutdown drains execution before unlocking',async()=>{
    const {o,d,sleeps}=fixture()
    let stop=()=>{},held=false
    d.registerSignals=fn=>{stop=fn}
    d.executePath1=async()=>{
        stop()
        await Promise.resolve()
        held=existsSync(o.ledgerPath+'.watch.lock')
        return {...record,path:1}
    }
    assert.deepEqual(await runWatchLoop({...o,maxTicks:3},d),{state:'stopped',exitCode:0,ticks:1,trades:1})
    assert.ok(held&&!existsSync(o.ledgerPath+'.watch.lock'))
    assert.deepEqual(sleeps,[])
})

test('atomic watch forwards CLI options and always stops on execution conflicts',async()=>{
    for(const throws of [true,false]){
        const {o,d,logs}=fixture()
        let forwarded=false
        d.executePath1=async(r,deps)=>{
            forwarded=r.returnSuiToCex===true&&deps?.config?.returnSuiToCex===true&&deps.config.proxyUrl==='direct'
            if(throws)throw Error('duplicate_or_inflight')
            return {...record,path:1,state:'manual_reconcile_required',reason:'sell_fill_mismatch'}
        }
        const result=await runCli(['--watch','--paths','1','--usd','100','--max-ticks','1','--ledger',o.ledgerPath,
            '--proxy','direct','--return-sui-to-cex','--disable-circuit-breaker'],d)
        assert.ok(forwarded)
        if(!throws)assert.equal(logs.map(s=>JSON.parse(s)).find(e=>e.event==='watch_warning')?.reason,'sell_fill_mismatch')
        assert.ok('exitCode' in result&&result.exitCode===2)
    }
})
test('zero and failed quotes count as missing routes',async()=>{
    const {o,d,logs}=fixture()
    d.publicClients!.fetchAftermathQuote=async type=>{
        if(type===targets[0].coinType)throw Error('route')
        return {coinOutRaw:0n,protocols:['Momentum']}
    }
    await runWatchLoop(o,d)
    assert.equal(JSON.parse(logs.at(-1)!).skippedNoRoute,2)
})

test('watch without max-ticks continues until stopped',async()=>{
    const {o,d}=fixture()
    let stop=()=>{}, sleeps=0
    d.registerSignals=fn=>{stop=fn}
    d.sleep=async()=>{if(++sleeps===12)stop()}
    const result=await runCli(['--watch','--paths','1','--usd','100','--ledger',o.ledgerPath],d)
    assert.ok('ticks' in result && result.ticks>=12)
})

test('bounded workers, fixed period, metadata TTL and heartbeat',async()=>{
    const {o,d,logs}=fixture()
    let running=0,peak=0,now=0,metadata=0,prices=0
    const api=d.publicClients!
    const book=api.fetchKucoinOrderbook!
    api.fetchKucoinOrderbook=async s=>{
        peak=Math.max(peak,++running)
        await Promise.resolve()
        running--
        return book(s)
    }
    api.fetchKucoinMidPrice=async()=>{prices++;now+=250;return 1}
    api.fetchKucoinSymbol=async()=>{metadata++;return {enableTrading:true,feeCategory:1,baseIncrement:'0.000001'}}
    d.now=()=>now
    const delays:number[]=[]
    d.sleep=async ms=>{delays.push(ms);now+=delays.length===1?ms:1200000}
    await runWatchLoop({...o,maxTicks:3,concurrency:2,minEdgeBps:5000},d)
    assert.deepEqual(delays,[9750,9750])
    assert.deepEqual([prices,metadata,peak],[3,4,2])
    const beats=logs.map(s=>JSON.parse(s)).filter(x=>x.event==='watch_tick')
    assert.deepEqual(beats.map(x=>[x.cacheHits,x.cacheMisses]),[[0,2],[2,0],[0,2]])
    for(const field of ['tick','durationMs','scanned','bestSymbol','bestPath','bestEdgeBps','skippedNoRoute','activeSlots','reservedUsd'])
        assert.ok(field in beats[0])
})
test('tick deadline bounds a hung price request',async()=>{
    const {o,d,logs}=fixture()
    for(const concurrency of [0,1.5,13])await assert.rejects(runWatchLoop({...o,concurrency},d),/invalid_concurrency/)
    await assert.rejects(runWatchLoop({...o,tickTimeoutMs:0},d),/invalid_tick_timeout/)
    d.publicClients!.fetchKucoinMidPrice=()=>new Promise(()=>{})
    await runWatchLoop({...o,tickTimeoutMs:10},d)
    assert.match(logs.join(''),/tick_timeout/)
    assert.equal(JSON.parse(logs.at(-1)!).ready,false)
})
test('insufficient balance releases the venue for the next tick',async()=>{
    const {o,d,logs,calls}=fixture()
    let checks=0
    d.getPoolAvailableUsd=async()=>++checks===1?4:100
    await runWatchLoop({...o,paths:[1,2],symbols:['NAVX'],maxTicks:2},d)
    assert.deepEqual(calls,['2NAVX'])
    assert.equal(checks,2)
    assert.match(logs.join(''),/watch_skip_balance/)
})

import {scan} from '../src/execution/corridor/watchScanner.ts'
import * as clients from '../src/strategies/kucoin-sui-arb/clients.ts'
for(const missing of ['chain','info']){
    test('scan retries missing '+missing+' metadata on the next tick',async()=>{
        const mock=fixture().d.publicClients!
        let chains=0,infos=0
        const api={...clients,...mock,
            fetchKucoinCurrencySui:async(s:string)=>++chains===1&&missing==='chain'?null:mock.fetchKucoinCurrencySui!(s),
            fetchKucoinSymbol:async(s:string)=>++infos===1&&missing==='info'?null:mock.fetchKucoinSymbol!(s)}
        const cache=new Map()
        const tick=()=>scan([targets[0]],[1],100,50,api as typeof clients,new AbortController().signal,cache,1)
        assert.equal((await tick()).best,undefined)
        assert.equal(cache.size,0)
        assert.equal((await tick()).winnerByPath[1]?.target.symbol,targets[0].symbol)
        assert.deepEqual([chains,infos,cache.size],[2,2,1])
    })
}

test('quarantined best asset cannot starve the second choice, even after a restart',async()=>{
    const {o,d,calls,logs}=fixture()
    const row={...record,path:1,state:'manual_reconcile_required',corridorId:'kucoin-sui',assetId:targets[1].coinType,realizedUsd:-100}
    writeFileSync(o.ledgerPath, JSON.stringify(row)+'\n')
    const result=await runWatchLoop(o,d)
    assert.equal(result.exitCode,0)
    assert.deepEqual(calls,['1NAVX'])
    assert.match(logs.join(''),/asset_paused/)
})
test('one failed token book leaves healthy assets eligible',async()=>{
    const {o,d,calls}=fixture()
    const book=d.publicClients!.fetchKucoinOrderbook!
    d.publicClients!.fetchKucoinOrderbook=async symbol=>{
        if(symbol===targets[1].kucoinSymbol)throw Error('book_unavailable')
        return book(symbol)
    }
    await runWatchLoop(o,d)
    assert.deepEqual(calls,['1NAVX'])
})

test('live watch reserves --usd during execution and deducts blocked exposure after restart',async t=>{
    const {o,d,logs}=fixture()
    const dir=dirname(o.ledgerPath), cwd=process.cwd(), total=process.env.ARB_TOTAL_USD_CENTS
    process.chdir(dir)
    delete process.env.ARB_TOTAL_USD_CENTS
    t.after(()=>{
        process.chdir(cwd)
        if(total!==undefined)process.env.ARB_TOTAL_USD_CENTS=total
        rmSync(dir,{recursive:true,force:true})
    })
    isolatedRollout(t)
    const args='--watch --live --confirm-live --paths 1,2 --usd 100 --max-ticks 1'.split(' ')
    d.loadPolicy=()=>({...loadPolicy(dryPaths()),enabled:true})
    d.getPoolAvailableUsd=async()=>100
    const dispatched:number[]=[]
    let finish!:()=>void
    const wait=new Promise<void>(resolve=>{finish=resolve})
    d.log=line=>{logs.push(line); if(JSON.parse(line).event==='watch_tick')finish()}
    d.executePath2=async(r,deps)=>{
        assert.equal(r.dryRun,false)
        assert.equal(deps?.config?.watchUsd,100)
        dispatched.push(r.usd)
        await wait
        return {...record,path:2}
    }
    d.executePath1=async(r,deps)=>{
        assert.equal(r.dryRun,false)
        assert.equal(deps?.config?.watchUsd,100)
        dispatched.push(r.usd)
        return {...record,path:1}
    }
    await runCli(args,d)
    assert.deepEqual(dispatched,[100])
    assert.equal(logs.map(s=>JSON.parse(s)).find(e=>e.event==='watch_tick').reservedUsd,100)
    const start=JSON.parse(logs[0])
    assert.deepEqual([start.event,start.mode,start.limitCents,start.source],['watch_start','live',10000,'watch_usd'])
    const blocked={...record,path:2,usd:60,state:'manual_reconcile_required',corridorId:'kucoin-sui',assetId:targets[0].coinType}
    writeFileSync('ledger/kucoin-sui-exec.jsonl',JSON.stringify(blocked)+'\n')
    await runCli(args,d)
    assert.deepEqual(dispatched,[100,40])
    assert.ok(!logs.some(s=>JSON.parse(s).event==='execution_error'))
})

test('warm precision cache never masks a transfer outage or reopening',async()=>{
    const api=fixture().d.publicClients!
    const network=api.fetchKucoinCurrencySui!
    const cache=new Map()
    let reads=0
    for (const open of [true,false,true]) {
        const data={...clients,...api,fetchKucoinCurrencySui:async(s:string)=>{
            reads++
            return {...(await network(s))!,isDepositEnabled:open}
        }}
        const report=await scan([targets[0]],[1],100,50,data,new AbortController().signal,cache,2)
        assert.equal(!!report.winnerByPath[1],open)
        assert.deepEqual(report.suspended,open?[]:[targets[0].symbol])
        assert.deepEqual(report.transferBlocks,open?[]:[targets[0].symbol+':deposit'])
    }
    assert.equal(reads,3)
})
