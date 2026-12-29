import test from 'node:test'
import assert from 'node:assert/strict'
import { proxyFor, publicClient } from '../src/cex/ccxtFactory.ts'
import { gateApi } from '../src/cex/gateApi.ts'
import { gate } from '../src/cex/gate.ts'
import { corridorFor } from '../src/adapters/index.ts'
import { isOrderNotFound, redactErrorMessage } from '../src/cex/errors.ts'
import { pollOrder } from '../src/cex/baseExchange.ts'
import { pollUntil } from '../src/execution/corridor/engineHelpers.ts'

const fake={apiKey:'fixture-key',apiSecret:'fixture-secret'}
const direct={owner:'0x1',proxyUrl:'direct',live:true}
const profile=corridorFor('gate')
const pair='CETUS-USDT'
const noDelay={sleep:async()=>{},random:()=>0}

test('proxy settings are isolated and strict, cli overrides the selected venue',()=>{
    const env={GATE_PROXY:'socks5h://127.0.0.1:11001',KUCOIN_PROXY:'direct'}
    assert.equal(proxyFor('gate',undefined,env),env.GATE_PROXY)
    assert.equal(proxyFor('kucoin',undefined,env),'direct')
    assert.equal(proxyFor('gate','direct',env),'direct')
    assert.equal(proxyFor('gate',undefined,{}),'direct')
    assert.equal(proxyFor('kucoin',undefined,{}),'socks5h://127.0.0.1:10808')
    for(const bad of ['','http://localhost','socks5h://example.com:80','socks5h://127.0.0.1:0','socks5h://127.0.0.1:65536'])
        assert.throws(()=>proxyFor('gate',bad,env),/invalid_proxy/)
})
test('factory separates private sessions by venue, validates credentials and avoids credential reuse',async()=>{
    const {privateApi}=await import('../src/cex/ccxtFactory.ts')
    const env={GATE_API_KEY:'test-g',GATE_API_SECRET:'g-secret',KUCOIN_API_KEY:'test-k',KUCOIN_API_SECRET:'k-secret'}
    const g=await privateApi('gate','direct',env)
    assert.equal(g,await privateApi('gate','direct',env))
    assert.equal(g.id,'gate')
    assert.equal(g.apiKey,env.GATE_API_KEY)
    assert.equal(g.socksProxy,undefined)
    assert.equal((await publicClient('gate')).apiKey,undefined)
    await assert.rejects(privateApi('kucoin','direct',env),/kucoin_credentials_missing/)
    await assert.rejects(privateApi('gate','direct',{...env,GATE_API_KEY:'other'}),/gate_restart_required/)
    const k=await privateApi('kucoin','socks5h://127.0.0.1:11001',{...env,KUCOIN_API_PASSPHRASE:'test-pass'})
    assert.equal(k.socksProxy,'socks5://127.0.0.1:11001')
    assert.equal(k.password,'test-pass')
    assert.equal(k.options.maxRetriesOnFailure,0)
})
test('Gate GET backs off, uses Retry-After, and every write is sent once',async()=>{
    const sleeps:number[]=[]
    let attempts=0
    const call=gateApi(true,undefined,{...noDelay,credentials:fake,sleep:async ms=>{sleeps.push(ms)},transport:async method=>{
        attempts++
        if(method==='GET' && attempts===3)return {status:200,headers:{},body:'[]'}
        return {status:429,headers:{'retry-after':'3'},body:'{"label":"TOO_FAST","message":"never log"}'}
    }})
    assert.deepEqual(await call('/spot/accounts',{},true),[])
    assert.deepEqual(sleeps,[3000,3000])
    await assert.rejects(call('/spot/orders',{},true,{symbol:'CETUS-USDT',type:'market',side:'sell',size:'1',clientOid:'t-'+'a'.repeat(28)},
        {baseIncrement:'0.01',priceIncrement:'0.0001',quoteIncrement:'0.000001'}),/TOO_FAST/)
    await assert.rejects(call('/withdrawals',{},true,{amount:'1'}),/TOO_FAST/)
    assert.equal(attempts,5)
    assert.equal(sleeps.length,2)
})
test('Gate distinguishes explicit not-found from endpoint errors and bounds submitted order polling',async()=>{
    let status=404, body='{"label":"ORDER_NOT_FOUND"}', calls=0
    const api=gateApi(true,undefined,{...noDelay,credentials:fake,transport:async()=>{
        calls++
        return {status,headers:{},body}
    }})
    const client=gate(profile,direct,api)
    assert.equal(await client.getOrderByClientOid('abc',pair),null)
    body='{}'
    await assert.rejects(client.getOrderByClientOid('abc',pair),error=>!isOrderNotFound(error))
    body='{"label":"ORDER_NOT_FOUND"}'
    status=500
    await assert.rejects(client.getOrderByClientOid('abc',pair),error=>!isOrderNotFound(error))
    status=404
    calls=0
    await assert.rejects(pollOrder({...client,getOrder:()=>api('/spot/orders/12',{currency_pair:'CETUS_USDT'},true)},
        read=>pollUntil(read,2000,0),'12',pair,()=>{}),isOrderNotFound)
    assert.equal(calls,6)
})
test('both exchanges redact secrets, including gate headers',()=>{
    const clean=redactErrorMessage(Error('GATE_API_SECRET=abc GATE_API_KEY:testkey KC-API-SIGN: foo SIGN=unsafe'))
    assert.doesNotMatch(clean,/abc|testkey|foo|unsafe/)
})

test('Gate public reads stop after four retries and do not interfere with other calls',async()=>{
    const waits:number[]=[]
    let attempts=0
    const api=gateApi(false,async()=>{
        attempts++
        return Response.json({label:'TOO_MANY_REQUESTS'},{status:429})
    },{...noDelay,sleep:async ms=>{waits.push(ms)}})
    await assert.rejects(api('/spot/currencies'),/gate_TOO_MANY_REQUESTS/)
    assert.equal(attempts,5)
    assert.deepEqual(waits,[1000,2000,4000,8000])
})
test('Gate contract evidence is taken from the missing-order response, never from a generic HTTP error',async()=>{
    let status=404
    const misses:unknown[]=[]
    const api=gateApi(true,undefined,{credentials:fake,transport:async()=>({
        status,headers:{},body:'{"label":"ORDER_NOT_FOUND"}'
    })})
    const client=gate(profile,{...direct,onLookupMiss:(...args)=>misses.push(args)},api)
    assert.equal(await client.getOrderByClientOid('id',pair),null)
    status=503
    await assert.rejects(client.getOrderByClientOid('id',pair),error=>!isOrderNotFound(error))
    assert.deepEqual(misses,[[404,'ORDER_NOT_FOUND']])
})
test('Gate deposit address lookup is never replayed automatically',async()=>{
    let calls=0
    const api=gateApi(true,undefined,{...noDelay,credentials:fake,transport:async()=>{
        calls++
        return {status:429,headers:{},body:'{"label":"TOO_FAST"}'}
    }})
    await assert.rejects(api('/wallet/deposit_address',{currency:'SUI'},true),/TOO_FAST/)
    assert.equal(calls,1)
})
test('the common precision gate refuses incomplete live rules and closed markets',async()=>{
    const {orderRules}=await import('../src/cex/baseExchange.ts')
    const info={enableTrading:false,feeCategory:1,baseIncrement:'0.1',priceIncrement:'0.01',quoteIncrement:'0.01'}
    await assert.rejects(orderRules(async()=>({...info,priceIncrement:undefined}),true).market(pair),/invalid_increment/)
    const closed=orderRules(async()=>info,true)
    await assert.rejects(closed.prepare({symbol:pair,side:'sell',type:'market',size:'10',clientOid:'one'}),/market_closed/)
})
test('dry-run adapters block writes on every venue and read only with that venue API credentials',async t=>{
    const {bind}=await import('../src/adapters/index.ts')
    const {corridors}=await import('../src/core/corridors.ts')
    const {credentialEnv, venueIds}=await import('../src/cex/registry.ts')
    const saved=venueIds.flatMap(id=>Object.values(credentialEnv(id))).map(name=>[name,process.env[name]] as const)
    t.after(()=>{ for(const [name,value] of saved) if(value===undefined) delete process.env[name]; else process.env[name]=value })
    for(const [name] of saved) delete process.env[name]
    for(const c of corridors){
        const {exchange}=bind(c,{...direct,live:false})
        await assert.rejects(exchange.getAccounts('USDT'), new RegExp(c.exchange + '_credentials_missing'))
        await assert.rejects(exchange.innerTransfer({clientOid:'dry',currency:'USDT',from:'main',to:'trade',amount:'1'}),
            /private_disabled|single_account|credentials_missing/)
        await assert.rejects(exchange.submitWithdrawal({currency:'SUI',chain:'sui',address:'0x1',amount:'1',remark:'once'}),
            /private_disabled/)
    }
})

test('closed-loop and watch use the selected venue proxy, explicit override wins',async t=>{
    const {parseClosedLoopArgs}=await import('../src/cli/closedLoopTest.ts')
    const {runCli}=await import('../scripts/exec-kucoin-sui.ts')
    const old=process.env.GATE_PROXY
    t.after(()=>{
        if(old===undefined)delete process.env.GATE_PROXY
        else process.env.GATE_PROXY=old
    })
    process.env.GATE_PROXY='socks5h://127.0.0.1:10811'
    assert.equal(parseClosedLoopArgs(['--venue','gate']).proxyUrl,process.env.GATE_PROXY)
    const args=['--watch','--preflight','--dry-run','--usd','10','--ledger','missing-test-ledger']
    const result=await runCli(args,{corridor:profile})
    assert.ok('privateEgress' in result && result.privateEgress==='socks5')
    const override=await runCli([...args,'--proxy','direct'],{corridor:profile})
    assert.ok('privateEgress' in override && override.privateEgress==='direct')
})

test('Gate treats CLIENT_ID_NOT_FOUND as a miss for clientOid lookups and ORDER_NOT_FOUND as a miss by order ID',async()=>{
    let status=404, label='CLIENT_ID_NOT_FOUND'
    const misses:unknown[]=[]
    const api=gateApi(true,undefined,{...noDelay,credentials:fake,transport:async()=>({
        status,headers:{},body:JSON.stringify({label})
    })})
    const client=gate(profile,{...direct,onLookupMiss:(...args)=>misses.push(args)},api)
    assert.equal(await client.getOrderByClientOid('nonexistent1234567890',pair),null)
    assert.deepEqual(misses,[[404,'CLIENT_ID_NOT_FOUND']])
    status=200
    label='ORDER_NOT_FOUND'
    assert.equal(await client.getOrderByClientOid('abc',pair),null)
    assert.deepEqual(misses.at(-1),[200,'ORDER_NOT_FOUND'])
    for(const bad of ['INVALID_PARAM_VALUE','INVALID_CURRENCY']){
        status=404
        label=bad
        await assert.rejects(client.getOrderByClientOid('abc',pair),error=>!isOrderNotFound(error) && /gate_INVALID/.test(String(error)))
    }
    status=500
    label='CLIENT_ID_NOT_FOUND'
    await assert.rejects(client.getOrderByClientOid('abc',pair),error=>!isOrderNotFound(error))
    assert.equal(misses.length,2)
    let placedText=''
    const placed=gate(profile,direct,(async(path:string,_q:unknown,_p:boolean,body?:Record<string,string>)=>{
        if(path.startsWith('/spot/currency_pairs/'))return {id:'CETUS_USDT',min_quote_amount:'3',min_base_amount:'1',
            precision:6,amount_precision:0,trade_status:'tradable',fee:'0.2'}
        if(path==='/wallet/fee')return {taker_fee:'0.0015'}
        if(path==='/spot/orders' && body){placedText=body.clientOid;return {id:'456'}}
        if(path==='/spot/orders/456' && status===200)return {id:'456',text:placedText,currency_pair:'CETUS_USDT',status:'closed',
            type:'limit',side:'buy',amount:'4',time_in_force:'ioc',filled_amount:'4',filled_total:'4',fee:'0.01',fee_currency:'CETUS'}
        return api(path,{currency_pair:'CETUS_USDT'},true)
    }) as typeof api)
    await placed.placeOrder({symbol:pair,type:'limit',side:'buy',clientOid:'id',size:'4',price:'1',timeInForce:'IOC'})
    status=200
    assert.equal((await placed.getOrder('456')).id,'456')
    status=404
    label='ORDER_NOT_FOUND'
    await assert.rejects(placed.getOrder('456'),isOrderNotFound)
    label='CLIENT_ID_NOT_FOUND'
    await assert.rejects(placed.getOrder('456'),isOrderNotFound)
    label='INVALID_PARAM_VALUE'
    await assert.rejects(placed.getOrder('456'),error=>!isOrderNotFound(error) && /gate_INVALID_PARAM_VALUE/.test(String(error)))
    await assert.rejects(placed.getOrder('456'),error=>!isOrderNotFound(error) && /gate_INVALID_PARAM_VALUE/.test(String(error)))
})
