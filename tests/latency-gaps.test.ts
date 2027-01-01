import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { closeSync, openSync, readFileSync, writeFileSync } from 'node:fs'
import test, { type TestContext } from 'node:test'
import { corridorFor, primary } from '../src/adapters/index.ts'
import { latencyTick } from '../src/core/latencyLog.ts'
import { createPriorityLimiter } from '../src/core/priorityLimiter.ts'
import { executePath1 } from '../src/execution/corridor/engine.ts'
import { retryContext, withPreSignRetry } from '../src/execution/corridor/preSignRetry.ts'
import { DEFAULT_KUCOIN_SUI_EXEC_CONFIG as defaults } from '../src/execution/corridor/riskGuard.ts'
import { session } from '../src/execution/corridor/session.ts'
import { runWatchLoop, type WatchDeps, type WatchOptions } from '../src/execution/corridor/watch.ts'
import { scan } from '../src/execution/corridor/watchScanner.ts'
import * as clients from '../src/strategies/kucoin-sui-arb/clients.ts'
import { first, fixture, sui } from './closedLoopFixture.ts'

const service = 'aggregator(aftermath.finance)'
const trade = { tradeId:'example', venue:primary.exchange, corridor:primary.id, path:1 as const }
const asset = first.target.coinType
function capture() {
    const rows: Record<string,unknown>[] = []
    const sink = (event:string, data:object) => { rows.push({event,...data}) }
    const tick = latencyTick(primary.id,primary.exchange,1,sink)
    return { rows, sink, tick, events:(name:string) => rows.filter(row => row.event === 'latency_'+name) }
}

test('concurrent engine plans keep their own retry outcomes and redact reasons', async t => {
    const { rows, tick } = capture()
    async function plan(tradeId:string, failures:number) {
        const { deps, ledgerPath } = fixture(t)
        const api = deps.publicClients
        let calls = 0
        return executePath1({...first,tradeId,dryRun:true}, {
            config:{ledgerPath}, preSignRetryDelayMs:0,
            publicClients:{...api,fetchAftermathQuote:async (from,to) => {
                if (++calls <= failures) throw Error(service+'_timeout: secret=hidden '+tradeId+' '+'x'.repeat(300))
                return api.fetchAftermathQuote(from,to)
            }}
        })
    }
    await tick.run(() => Promise.all([
        plan('good',1).then(result => assert.equal(result.state,'planned')),
        assert.rejects(plan('bad',4), /_timeout/),
        plan('clean',0)
    ]))
    for (const [id,expected] of [['good',['retry','recovered']],['bad',['retry','retry','retry','exhausted']],['clean',[]]] as const) {
        const events = rows.filter(row => row.tradeId === id && String(row.event).startsWith('latency_presign_'))
        assert.deepEqual(events.map(row => row.event),expected.map(name => 'latency_presign_'+name))
        for (const row of events) {
            assert.equal(row.path,1)
            assert.equal(row.stage,'planning')
            assert.equal(row.tickId,primary.id+':1')
            assert.equal(row.venue,primary.exchange)
            assert.equal(row.corridor,primary.id)
            assert.equal(row.service,service)
            assert.ok(String(row.reason).length <= 240)
            assert.ok(String(row.reason).includes(id))
            assert.doesNotMatch(String(row.reason),/hidden/)
        }
    }
})

test('default backoff, callback arguments, error identity, budget and post-sign suppression', async () => {
    const { tick, events } = capture()
    const failure = Error('kucoin_REQUEST_FAILED')
    const waits:number[] = [], retries:number[] = []
    const opts = { stage:'entry_swap', sleep:async (ms:number) => { waits.push(ms) } }
    await tick.run(() => retryContext.run({trade},async () => {
        await assert.rejects(withPreSignRetry(async () => { throw failure }, {
            ...opts, onRetry(n,ms,error) {
                assert.equal(error,failure)
                assert.equal(ms,2000*2**(n-1))
                retries.push(n)
            }
        }), e => e === failure)
        assert.deepEqual(waits,[2000,4000,8000])
        assert.deepEqual(retries,[1,2,3])
        assert.deepEqual(events('presign_retry').map(r => [r.attempt,r.waitMs,r.service]),retries.map((n,i) => [n,waits[i],'kucoin']))
        const permanent = Error('insufficient_balance')
        await assert.rejects(withPreSignRetry(async () => { throw permanent },opts),e => e === permanent)
        await assert.rejects(withPreSignRetry(async n => { throw n ? permanent : failure },opts),e => e === permanent)
        let now = 0
        await assert.rejects(withPreSignRetry(async () => { now=60000; throw Error('sui-graphql_request_failed') },
            {...opts,now:() => now}),/request_failed/)
        for (const maxRetries of [1,3]) {
            let signed = false
            await assert.rejects(withPreSignRetry(async n => { signed = n>0; throw failure },
                {...opts,maxRetries,isSigned:() => signed,shouldRetry:() => !signed}),e => e === failure)
        }
        assert.deepEqual(events('presign_exhausted').map(r => [r.attempt,r.service]),[[3,'kucoin'],[1,'unknown'],[0,'sui-graphql']])
        const broken = latencyTick('test','test',1,() => { throw Error('logger') })
        assert.equal(await broken.run(() => withPreSignRetry(async n => { if (!n) throw failure; return 42 },opts)),42)
    }))
})

function market(fetchAftermathQuote:typeof clients.fetchAftermathQuote):typeof clients {
    return {
        ...clients, fetchAftermathQuote,
        fetchKucoinCurrencySui:async () => ({
            chainId:'sui', contractAddress:asset, isDepositEnabled:true, isWithdrawEnabled:true, withdrawalMinFee:'1', withdrawalMinSize:'2'
        }),
        fetchKucoinSymbol:async () => ({enableTrading:true,feeCategory:1,baseIncrement:'0.000001'}),
        fetchKucoinOrderbook:async () => ({asks:[[1,10000]],bids:[[1,10000]]}),
        fetchKucoinMidPrice:async () => 1
    }
}

test('scan records each actual timeout once and ignores cancellation, HTTP errors and no route', async () => {
    for (const error of [service+'_timeout',service+'_timeout: tick_timeout','scan_paused_for_execution','tick_timeout',
        service+'_request_failed: HTTP 503','no_route']) {
        const { tick, events } = capture()
        let calls = 0
        const api = market(async () => { calls++; throw Error(error) })
        await tick.run(() => scan([first.target],[1],50,50,api,new AbortController().signal,new Map(),1,false,
            {venue:primary.exchange,scanQuoteTimeoutMs:3500}))
        assert.ok(calls>0)
        const timeouts = events('scan_quote_timeout')
        assert.equal(timeouts.length,error === service+'_timeout' ? calls : 0)
        for (const row of timeouts) {
            assert.deepEqual(row,{event:'latency_scan_quote_timeout',tickId:primary.id+':1',venue:primary.exchange,
                corridor:primary.id,asset,path:1,timeoutMs:3500,service})
        }
    }
})

test('later split trials share one timeout and preserve the original rejection outside the tick', async () => {
    const { tick, events } = capture()
    const failure = Error(service+'_timeout')
    let calls = 0
    const api = market(async (_from,_to,amount) => {
        if (amount === 123n) { calls++; throw failure }
        return {protocols:['Momentum'],coinOutRaw:amount*12n/10n}
    })
    const report = await tick.run(() => scan([first.target],[1],50,50,api,new AbortController().signal,new Map(),1))
    const trial = () => assert.rejects(report.routes[0].swap(123n),e => e === failure)
    await Promise.all([trial(),trial()])
    assert.equal(calls,1)
    assert.deepEqual(events('scan_quote_timeout').map(e => [e.timeoutMs,e.tickId]),[[10000,primary.id+':1']])
})

function stream(t:TestContext, limiter = createPriorityLimiter()) {
    const {ledgerPath,deps:{sui:backend}} = fixture(t)
    const options:WatchOptions = {ledgerPath,live:false,disableCircuitBreaker:false,maxTicks:1,streamDispatch:true,
        paths:[1],usd:50,minEdgeBps:50,maxSlippageBps:50}
    const { sink, events } = capture()
    const slots:number[] = []
    const publicClients = market(async (_from,_to,amount,opts) => {
        if (opts?.timeoutMs === 5000) slots.push(limiter.stats().activeExec)
        return {protocols:['Momentum'],coinOutRaw:amount*12n/10n}
    })
    const deps:WatchDeps = {publicClients,discoverTargets:async () => [first.target],latency:sink,log:() => {},limiter}
    return {options,deps,events,slots,limiter,backend}
}

test('real primary stream engine acquires one execution slot for the requote', async t => {
    const {options,deps,events,slots} = stream(t)
    const result = await runWatchLoop(options,deps)
    assert.equal(result.trades,1)
    assert.deepEqual(slots,[1])
    assert.deepEqual(events('exec_queue').map(e => [e.kind,e.limited]),[['requote_aftermath',undefined]])
    assert.equal(events('requote')[0].result,'passed')
})

const venues = ['gate','bitget','bybit','kucoin']

function mockAftermath(t:TestContext) {
    return t.mock.method(globalThis,'fetch',async () =>
        Response.json({coinOut:{amount:'120n'},routes:[{paths:[{protocolName:'Momentum'}]}]}))
}

for (const venue of venues) test(venue+' stream binds execution clients and legacy leaves the limiter idle', async t => {
    const {options,deps,events,slots,limiter,backend} = stream(t)
    const fetch = mockAftermath(t)
    const run = t.mock.method(limiter,'run')
    deps.corridor = corridorFor(venue)
    deps.createSuiAdapter = () => backend
    deps.executePath1 = async (request,ctx) => {
        const bound = session({...defaults,...ctx!.config},ctx!,1,request,true)
        if (ctx!.streamDispatch) {
            assert.equal(bound.backend,backend)
            assert.ok(ctx!.balance)
            fetch.mock.mockImplementationOnce(async () =>
                Response.json({data:{address:{balance:{totalBalance:'123'}}}}))
            assert.equal(await bound.chain.balance(defaults.whitelistedSuiAddress,asset),123n)
        }
        await bound.marketData.fetchAftermathQuote(asset,sui,100n)
        return {tradeId:request.tradeId!,path:1,symbol:first.symbol,usd:request.usd,at:Date.now(),dryRun:true,state:'planned'}
    }
    assert.equal((await runWatchLoop(options,deps)).trades,1)
    assert.deepEqual(slots,[1])
    assert.equal(fetch.mock.callCount(),1)
    const queue = events('exec_queue')
    assert.deepEqual(queue.map(e => [e.venue,e.kind,e.limited]),[
        [venue,'exec_graphql',undefined],[venue,'requote_aftermath',undefined]
    ])
    assert.equal(typeof queue[0].waitMs,'number')

    const calls = run.mock.callCount()
    assert.equal((await runWatchLoop({...options,streamDispatch:false},deps)).trades,1)
    assert.equal(run.mock.callCount(),calls)
    assert.deepEqual(events('exec_queue'),queue)
    assert.deepEqual(slots,venue === primary.exchange ? [1,0] : [1])
    assert.equal(fetch.mock.callCount(),venue === primary.exchange ? 1 : 2)
})

async function boundRequotes(limiter:NonNullable<WatchDeps['limiter']>, fetchQuote:typeof clients.fetchAftermathQuote) {
    const { wrapAftermathQuote } = await import('../src/execution/corridor/suiClients.ts')
    const {sink,events} = capture()
    const requotes = venues.map(venue => {
        const corridor = corridorFor(venue)
        const tick = latencyTick(corridor.id,venue,1,sink)
        const publicClients = market((from,to,amount,opts) => wrapAftermathQuote(
            signal => fetchQuote(from,to,amount,{...opts,signal}),limiter,'execution','requote_aftermath',asset,opts?.signal))
        const bound = session(defaults,{corridor,streamDispatch:true,publicClients},1,first,true)
        return () => tick.run(() => bound.marketData.fetchAftermathQuote(asset,sui,100n))
    })
    return {requotes,events}
}

test('Gate execution uses a reserved slot ahead of queued scans', async t => {
    mockAftermath(t)
    const limiter = createPriorityLimiter({maxConcurrency:4,executionReserve:1})
    const order:string[] = []
    const {requotes:[gate],events} = await boundRequotes(limiter,async () => {
        order.push('gate')
        assert.equal(limiter.stats().activeExec,1)
        return {protocols:['Momentum'],coinOutRaw:120n}
    })
    let release!:() => void
    const pending = new Promise<void>(resolve => { release = resolve })
    const scans = Array.from({length:5},(_,i) => limiter.run({tier:'scan',kind:'scan_aftermath',service:'aftermath'},async () => {
        order.push('scan'+i)
        await pending
    }))
    try {
        assert.equal(limiter.stats().activeScan,3)
        assert.equal(limiter.stats().queuedScan,2)
        await gate()
        assert.deepEqual(order,['scan0','scan1','scan2','gate'])
        const queue = events('exec_queue')
        assert.deepEqual(queue.map(e => [e.venue,e.kind]),[['gate','requote_aftermath']])
        assert.equal(typeof queue[0].waitMs,'number')
    } finally {
        release()
        await Promise.all(scans)
    }
    assert.equal(order.length,6)
})

test('four venues share the ten-request Aftermath cap across scans and execution', async t => {
    const fetch = mockAftermath(t)
    const limiter = createPriorityLimiter({serviceLimits:{aftermath:10}})
    let active = 0, peak = 0
    async function quote() {
        peak = Math.max(peak,++active)
        await Promise.resolve()
        active--
        return {protocols:['Momentum'],coinOutRaw:120n}
    }
    const {requotes,events} = await boundRequotes(limiter,quote)
    const scans = Array.from({length:3},() => limiter.run({tier:'scan',kind:'scan_aftermath',service:'aftermath'},quote))
    await Promise.all([...scans,...requotes.flatMap(requote => Array.from({length:3},requote))])
    assert.equal(fetch.mock.callCount(),0)
    assert.equal(peak,10)
    for (const venue of venues) assert.equal(events('exec_queue').filter(e => e.venue === venue).length,3)
})

test('four stream venues reserve funds only once for the same Path 1 asset', async t => {
    mockAftermath(t)
    const { streamCoordinator } = await import('../src/execution/corridor/streamCoordinator.ts')
    const limiter = createPriorityLimiter()
    const streamRouter = streamCoordinator(venues.length,{limiter})
    const submit = t.mock.method(streamRouter,'submitAsset')
    let executions = 0
    const results = await Promise.all(venues.map(venue => {
        const {options,deps} = stream(t,limiter)
        deps.corridor = corridorFor(venue)
        deps.streamRouter = streamRouter
        deps.executePath1 = async request => {
            executions++
            return {tradeId:request.tradeId!,path:1,symbol:first.symbol,usd:request.usd,at:Date.now(),dryRun:true,state:'planned'}
        }
        return runWatchLoop(options,deps)
    }))
    assert.equal(submit.mock.callCount(),venues.length)
    assert.equal(executions,1)
    assert.equal(results.reduce((sum,result) => sum+result.trades,0),1)
})

test('pool rejection after selection logs one block and no requote', async t => {
    const {options,deps,events} = stream(t)
    deps.getPoolAvailableUsd = async () => 0
    assert.equal((await runWatchLoop(options,deps)).trades,0)
    assert.deepEqual(events('selected_blocked').map(e => [e.asset,e.path,e.reason]),[[asset,1,'insufficient_balance']])
    assert.equal(events('requote').length,0)
})

test('report counts retry outcomes and scan timeouts by venue', t => {
    const input = ['presign_retry','presign_retry','presign_recovered','presign_exhausted','scan_quote_timeout','scan_quote_timeout']
        .map((name,i) => JSON.stringify({timestamp:1000,venue:i===5?'gate':'kucoin',event:'latency_'+name})).join('\n')
    const {dir} = fixture(t)
    writeFileSync(dir+'/input',input)
    const out = openSync(dir+'/output','w')
    try {
        const args = ['scripts/latency-report.ts','--since','1970-01-01','--until','1970-01-02','--json','--input',dir+'/input']
        const result = spawnSync(process.execPath,args,{stdio:['ignore',out,'inherit']})
        assert.ifError(result.error)
        assert.equal(result.status,0)
    } finally { closeSync(out) }
    const {overall,venues} = JSON.parse(readFileSync(dir+'/output','utf8'))
    for (const group of [overall,venues.kucoin]) assert.deepEqual([group.presignRetries,group.presignRecovered,group.presignExhausted],[2,1,1])
    assert.deepEqual(overall.scanQuoteTimeoutsByVenue,{kucoin:1,gate:1})
    assert.deepEqual([overall.scanQuoteTimeouts,venues.gate.scanQuoteTimeouts,venues.kucoin.scanQuoteTimeouts],[2,1,1])
})
