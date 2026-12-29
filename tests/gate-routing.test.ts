import test from 'node:test'
import assert from 'node:assert/strict'
import { OrderNotFoundError, ExchangeError } from '../src/cex/errors.ts'
import { sellCredited } from '../src/cex/orders.ts'
import { gate } from '../src/cex/gate.ts'
import { gateMarkets, gateApi, type GateCall } from '../src/cex/gateApi.ts'
import { corridorFor } from '../src/adapters/index.ts'
import { ladder, single, split, rank, splitTrials, type Curve } from '../src/core/routing.ts'
import { coordinator, type Round } from '../src/execution/kucoin-sui/coordinator.ts'
import { parseClosedLoopArgs } from '../src/cli/closedLoopTest.ts'
import { verifyLoop } from '../src/core/rollout.ts'
import { fundUsdtTrade } from '../src/execution/kucoin-sui/engineHelpers.ts'
import { type Dependencies, executePath1, executePath2 } from '../src/execution/kucoin-sui/engine.ts'
import { fixture, first, second, address, owner } from './closedLoopFixture.ts'

const profile=corridorFor('gate')
const opts={live:false,owner,proxyUrl:'direct'}
function curve(venue:string,profit:(usd:number)=>number):Curve {
    return {venue,asset:first.target.coinType,decimals:9,path:2,available:1000,
        swap:async amount=>amount*100n,
        price:async(usd,output=BigInt(usd)*100n)=>{
            const pnl=profit(usd)+Number(output)/100-usd
            return {usd,input:BigInt(usd),output,profit:pnl,edge:pnl*10000/usd}
        }}
}
for(const [values,expected] of [
    [[-1,4,8],[100]], [[0,4,5],[100]], [[2,1,10],[100,300]], [[1,-2,8],[100,300]],
    [[2,2,4],[100,300,500]], [[1,1.5,1.3],[100,300,500]]
]){
    test('absolute profit ladder '+values.join('/'),async()=>{
        const amounts:number[]=[]
        const c=curve('gate',usd=>{amounts.push(usd);return values[amounts.length-1]})
        const trials=await ladder(100,n=>single(c,n))
        assert.deepEqual(amounts,expected)
        if(values[1]===1.5)assert.equal(rank(trials,0)[0].usd,300)
    })
}
test('cash is capped before quoting and full 80 USDT is fundable',async t=>{
    const c=curve('gate',()=>1)
    c.available=80
    const amounts=await ladder(100,n=>single(c,n))
    assert.deepEqual(amounts.map(x=>x.usd),[80])
    const f=fixture(t)
    f.kucoin.getAccounts=async()=>[{currency:'USDT',type:'trade',available:'80'}]
    const port=gate(profile,opts)
    assert.equal(await fundUsdtTrade({...port,getAccounts:f.kucoin.getAccounts},80,'id',0,()=>assert.fail()),true)
})
test('same contract split ranks on combined profit and charges shared depth to second leg',async()=>{
    const a=curve('kucoin',usd=>usd===100?1:1)
    const b=curve('gate',usd=>usd===100?1.5:1)
    const both=await split(a,b,100,0.5)
    const trials=[(await single(a,100))!,(await single(b,100))!,both!]
    assert.equal(rank(trials,50)[0].profit,2)
    assert.equal(both?.edge,200)
    a.swap=async()=>9900n
    assert.equal((await split(a,b,100,0.5))?.profit,1)
    assert.equal(await split(a,{...b,asset:'another'},100,0.5),undefined)
    assert.equal(await split(a,{...b,nativeCapacity:99n},100,0.5),undefined)
    assert.equal((await splitTrials([a,{...b,decimals:8}],100,new AbortController().signal)).length,0)
})
test('router dispatches one best plan, in order, and stops after a failed first leg',async()=>{
    for(const success of [true,false]){
        const router=coordinator(2),calls:string[]=[]
        const run=async(venue:string)=>{
            const route=curve(venue,n=>n===50?1:n===100?1.5:-2)
            const trial=await single(route,100)
            const report={trials:[trial!],routes:[route]} as Round['report']
            await router.submit({venue,report,signal:new AbortController().signal,usd:100,threshold:50,remaining:100,eligible:()=>true,
                execute:async(_,leg)=>{calls.push(leg.venue);return success},log:()=>{}})
        }
        await Promise.all([run('kucoin'),run('gate')])
        await router.drain()
        assert.deepEqual(calls,success?['kucoin','gate']:['kucoin'])
    }
})
test('Gate binds SUI network fee, account taker fee, precision and unknown statuses',async()=>{
    let enabled:number|undefined=0
    const call=(async(path:string)=>{
        if(path==='/wallet/currency_chains')return [{chain:'SUI',decimal:'8',is_tag:0,is_disabled:0,
            is_deposit_disabled:0,is_withdraw_disabled:enabled,contract_address:first.target.coinType,withdraw_amount_min:'2'}]
        if(path==='/wallet/withdraw_status')return [{currency:'CETUS',withdraw_fix_on_chains:{SUI:'0.19'},withdraw_percent:'0%'}]
        if(path==='/wallet/fee')return {taker_fee:'0.0015'}
        return {id:'CETUS_USDT',min_quote_amount:'3',min_base_amount:'1',precision:6,amount_precision:0,trade_status:'tradable'}
    }) as GateCall
    const api=gateMarkets(call,true)
    assert.equal((await api.network('CETUS'))?.withdrawalMinFee,'0.19')
    const market=await api.market('CETUS-USDT')
    assert.deepEqual([market.baseIncrement,market.priceIncrement,market.takerFeeBps],['1','0.000001',15])
    enabled=undefined
    assert.equal((await api.network('CETUS'))?.isWithdrawEnabled,false)
    await assert.rejects(gateApi(false)('/withdrawals',{},true,{}),/gate_private_disabled/)
})
test('Gate order identity, withdrawal destination, deposit network and status',async()=>{
    let placed:Record<string,string>|undefined
    const call=(async(path:string,_params:unknown,_private:boolean,body:Record<string,string>)=>{
        if(path.startsWith('/spot/currency_pairs/'))return {id:'CETUS_USDT',min_quote_amount:'3',min_base_amount:'1',
            precision:6,amount_precision:0,trade_status:'tradable',fee:'0.2'}
        if(path==='/spot/orders'){placed=body;return {id:'456'}}
        if(path==='/spot/orders/456')return {...placed,text:placed!.clientOid,currency_pair:'CETUS_USDT',amount:placed!.size,time_in_force:'ioc',id:'456',status:'closed',fee:'0.01',fee_currency:'CETUS',filled_amount:'4',filled_total:'4'}
        if(path==='/wallet/deposit_address')return {currency:'CETUS',multichain_addresses:[{chain:'SUI',obtain_failed:0,address}]}
        if(path==='/withdrawals'){assert.equal(body.chain,'SUI');return {id:'w'}}
        throw new OrderNotFoundError(new ExchangeError('gate',404,'ORDER_NOT_FOUND',''))
    }) as GateCall
    const k=gate(profile,opts,call)
    const symbol='CETUS-USDT'
    assert.equal(await k.depositAddress('CETUS',owner),address)
    assert.equal(await k.getOrderByClientOid('id',symbol),null)
    await k.placeOrder({symbol,type:'limit',side:'buy',clientOid:'id',size:'4',price:'1',timeInForce:'IOC'})
    const order=await k.getOrder('456')
    assert.deepEqual([order.clientOid,order.timeInForce,order.dealSize,order.symbol],['id','IOC','4',symbol])
    const withdrawal={currency:'SUI',amount:'1',address:owner,chain:'sui',remark:'id'}
    assert.equal((await k.submitWithdrawal(withdrawal)).withdrawalId,'w')
    await assert.rejects(k.submitWithdrawal({...withdrawal,address}),/invalid_destination/)
})
for (const mode of ['thin', 'invalid', 'existing', 'split'] as const) {
    test('Gate market sale with ' + mode + ' bid or order state', async () => {
        const writes: Record<string,string>[] = []
        let reads = 0, lookups = 0
        const call = (async (path:string, _params:unknown, _private:boolean, body:Record<string,string>) => {
            if (path === '/spot/order_book') {
                reads++
                const bids = [['0', '10'], ['NaN','8'], ['0.1','0'], ['0.2','-1'], ['Infinity','5']]
                if (mode === 'split') bids.push(['1','40'],['0.5','100'])
                if (mode === 'thin') bids.push(['0.05','0.01'])
                return { bids, asks: [] }
            }
            if (path === '/spot/currency_pairs/CETUS_USDT') return { id:'CETUS_USDT', min_quote_amount:'3', min_base_amount:'1',
                precision:6, amount_precision:0, trade_status:'tradable', fee:'0.2' }
            if (path === '/spot/orders') { writes.push(body); return {id:String(455+writes.length)} }
            if (path.startsWith('/spot/orders/t-')) {
                lookups++
                if (mode !== 'existing') throw new OrderNotFoundError(new ExchangeError('gate',404,'ORDER_NOT_FOUND',''))
                text = path.split('/').at(-1)!
            } else assert.equal(path, '/spot/orders/'+(455+writes.length))
            const amount = writes.at(-1)?.size ?? '100'
            return {id:String(455+writes.length),text:writes.at(-1)?.clientOid ?? text, currency_pair:'CETUS_USDT', type:'market', side:'sell', status:'closed',
                amount, filled_amount:amount, filled_total:'5', fee:'0.01', fee_currency:'USDT'}
        }) as GateCall
        let text = ''
        const sell = () => sellCredited({
            k:gate(profile,opts,call), id:'gate-test', usd:100, assertCanCommit:()=>{}, markPending:()=>{}, record:()=>{},
            poll:async read => (await read())!
        }, {symbol:'CETUS-USDT',decimals:0,lot:1n,minSize:1n,minFunds:3},100n)
        if (mode === 'split') {
            assert.equal(await sell(), 3n * 499n * 10n ** 16n)
            assert.deepEqual(writes.map(x=>x.size),['40','40','20'])
            assert.equal(new Set(writes.map(x=>x.clientOid)).size,3)
            assert.deepEqual([lookups,reads],[3,3])
            return
        }
        if (mode === 'invalid') await assert.rejects(sell(), /unwind_book_empty/)
        else assert.equal(await sell(), 499n * 10n ** 16n)
        assert.equal(lookups, 1)
        assert.equal(reads, mode === 'existing' ? 0 : 1)
        assert.deepEqual(writes.map(x=>[x.type,x.side,x.size,x.price]),
            mode === 'thin' ? [['market','sell','100',undefined]] : [])
    })
}

test('Gate funded acceptance is sequential with five per leg, separate from KuCoin',()=>{
    const args=['--venue','gate','--usd','5']
    const parsed=parseClosedLoopArgs(args)
    assert.ok(parsed.sequential && parsed.totalUsd===10)
    assert.throws(()=>parseClosedLoopArgs([...args,'--usd','5.01']))
    assert.throws(()=>parseClosedLoopArgs(['--usd','5']))
    assert.throws(()=>verifyLoop(profile,[],['one','two']),/sequential/)
})
test('withdrawal suspension after lookup prevents the first order',async t=>{
    const f=fixture(t)
    const network=f.deps.publicClients.fetchKucoinCurrencySui
    let closed=false
    f.kucoin.getOrderByClientOid=async()=>{closed=true;return null}
    const api:NonNullable<Dependencies['publicClients']>=f.deps.publicClients
    api.fetchKucoinCurrencySui=async s=>({...await network(s),isWithdrawEnabled:!closed})
    const result=await executePath1(first,f.deps)
    assert.equal(result.reason,'token_transfer_disabled')
    assert.equal(f.orders.size,0)
})
test('native withdrawal suspension during simulation prevents the DEX signature',async t=>{
    const f=fixture(t)
    const network=f.deps.publicClients.fetchKucoinCurrencySui
    const simulate=f.adapter.simulateTransaction
    let closed=false
    f.adapter.simulateTransaction=async bytes=>{closed=true;return simulate(bytes)}
    const api:NonNullable<Dependencies['publicClients']>=f.deps.publicClients
    api.fetchKucoinCurrencySui=async s=>({...await network(s),isWithdrawEnabled:s!=='SUI'||!closed})
    const result=await executePath2(second,f.deps)
    assert.equal(result.reason,'sui_withdraw_disabled')
    assert.ok(!f.events.includes('p2'))
})

test('token deposit closes during simulation, so Path B never signs',async t=>{
    const f=fixture(t)
    const network=f.deps.publicClients.fetchKucoinCurrencySui
    const simulate=f.adapter.simulateTransaction
    let closed=false
    f.adapter.simulateTransaction=async bytes=>{closed=true;return simulate(bytes)}
    const api:NonNullable<Dependencies['publicClients']>=f.deps.publicClients
    api.fetchKucoinCurrencySui=async s=>({...await network(s),isDepositEnabled:s==='SUI'||!closed})
    const result=await executePath2(second,f.deps)
    assert.equal(result.reason,'token_transfer_disabled')
    assert.ok(!f.events.includes('p2'))
})
test('withdrawal closure after buy preserves reconciliation without resubmission',async t=>{
    const f=fixture(t)
    const network=f.deps.publicClients.fetchKucoinCurrencySui
    const api:NonNullable<Dependencies['publicClients']>=f.deps.publicClients
    api.fetchKucoinCurrencySui=async s=>({...await network(s),isWithdrawEnabled:f.orders.size===0})
    const result=await executePath1(first,f.deps)
    assert.equal(result.state,'manual_reconcile_required')
    assert.equal(result.reason,'token_transfer_disabled')
    assert.equal(f.orders.size,1)
    assert.ok(!f.events.includes('withdraw'))
})
test('CCXT private transport preserves native names and sends a withdrawal only once',async t=>{
    const {gate:Gate}=await import('ccxt')
    const key=process.env.GATE_API_KEY, secret=process.env.GATE_API_SECRET
    t.after(()=>{
        if(key===undefined)delete process.env.GATE_API_KEY
        else process.env.GATE_API_KEY=key
        if(secret===undefined)delete process.env.GATE_API_SECRET
        else process.env.GATE_API_SECRET=secret
    })
    process.env.GATE_API_KEY='test-only'
    process.env.GATE_API_SECRET='test-only'
    const requests:string[]=[]
    t.mock.method(Gate.prototype,'fetch',async (url:string,method:string)=>{
        requests.push(method+' '+new URL(url).pathname)
        if(url.includes('withdrawals'))throw new ExchangeError('gate',400,'WITHDRAW_DISABLED','sensitive-data')
        if(url.includes('orders/'))throw new ExchangeError('gate',404,'ORDER_NOT_FOUND','')
        return {id:'filled-id'}
    })
    const call=gateApi(true)
    await assert.rejects(call('/spot/orders/t-unknown',{currency_pair:'CETUS_USDT'},true),/^Error: gate_ORDER_NOT_FOUND$/)
    await call('/spot/orders',{},true,{symbol:'CETUS-USDT',size:'5',side:'buy',type:'limit',price:'1',timeInForce:'IOC',
        clientOid:'t-'+'c'.repeat(28)},{baseIncrement:'0.01',priceIncrement:'0.0001',quoteIncrement:'0.000001'})
    await assert.rejects(call('/withdrawals',{},true,{chain:'SUI',currency:'SUI',amount:'1'}),/^Error: gate_WITHDRAW_DISABLED$/)
    assert.deepEqual(requests,['GET /api/v4/spot/orders/t-unknown','POST /api/v4/spot/orders','POST /api/v4/withdrawals'])
})

test('Gate loop evidence requires two separate completed paths in order',()=>{
    const common={corridorId:profile.id,dryRun:false,symbol:'CETUS',assetId:first.target.coinType,usd:5,
        before:{sui:'10'},after:{sui:'11'},reference:'digest',realizedUsd:0.02,at:1}
    const a=['planned','kucoin_order_placed','kucoin_order_filled','kucoin_withdraw_transfer_pending','withdrawal_submitted',
        'withdrawal_confirmed_onchain','sui_swap_confirmed','sui_deposit_submitted','kucoin_deposit_credited','kucoin_sell_transfer_pending','kucoin_sell_submitted','settled'] as const
    const b=['planned','sui_swap_submitted','sui_swap_confirmed','sui_deposit_submitted','kucoin_deposit_credited','kucoin_sell_transfer_pending',
        'kucoin_sell_submitted','kucoin_sui_bought','kucoin_sui_transfer_pending','withdrawal_submitted','withdrawal_confirmed_onchain','settled'] as const
    const one=a.map(state=>({...common,path:1 as const,state,tradeId:'a'}))
    const two=b.map(state=>({...common,path:2 as const,state,tradeId:'b'}))
    assert.deepEqual(verifyLoop(profile,[...one,...two],['a','b']),{ids:['a','b']})
    assert.throws(()=>verifyLoop(profile,[one[0],...two,...one.slice(1)],['a','b']),/sequential/)
    assert.throws(()=>verifyLoop(profile,[...one,...two.map(x=>({...x,usd:5.01}))],['a','b']),/incomplete_loop/)
})

test('Gate deposit address waits for first-time async generation, bounded and fail-closed',async()=>{
    const pending={currency:'CETUS',address:'New address is being generated for you, please wait a moment and refresh this page. ',
        multichain_addresses:[{chain:'SUI',address:'',payment_id:'',obtain_failed:1}]}
    const ready={currency:'CETUS',multichain_addresses:[{chain:'SUI',address,payment_id:'',obtain_failed:0}]}
    const run=async(responses:unknown[])=>{
        let calls=0
        const waits:number[]=[]
        const call=(async(path:string)=>{
            assert.equal(path,'/wallet/deposit_address')
            return responses[Math.min(calls++,responses.length-1)]
        }) as GateCall
        const client=gate(profile,{...opts,sleep:async ms=>{waits.push(ms)}},call)
        const result=client.depositAddress('CETUS',owner)
        return {result,calls:()=>calls,waits}
    }
    const ok=await run([pending,pending,ready])
    assert.equal(await ok.result,address)
    assert.equal(ok.calls(),3)
    assert.deepEqual(ok.waits,[1500,1500])
    const stuck=await run([pending])
    await assert.rejects(stuck.result,/deposit_address_missing/)
    assert.equal(stuck.calls(),5)
    assert.equal(stuck.waits.length,4)
    const emptyReady=await run([{...ready,multichain_addresses:[{chain:'SUI',address:'',obtain_failed:0}]}])
    await assert.rejects(emptyReady.result,/invalid_deposit_address/)
    assert.equal(emptyReady.calls(),1)
    const other=await run([{...pending,multichain_addresses:[{chain:'SUI',address:'',obtain_failed:2}]}])
    await assert.rejects(other.result,/deposit_address_missing/)
    assert.equal(other.calls(),1)
    for(const bad of [
        {...pending,currency:'DEEP'},
        {...pending,multichain_addresses:[{chain:'ETH',address:'',obtain_failed:1}]},
        {...pending,multichain_addresses:[{chain:'SUI',address:'',payment_id:'memo',obtain_failed:1}]},
        {...pending,multichain_addresses:[]}
    ]){
        const r=await run([bad,ready])
        await assert.rejects(r.result,/deposit_address_missing/)
        assert.equal(r.calls(),1)
        assert.equal(r.waits.length,0)
    }
    const later=await run([pending,{...pending,currency:'DEEP'},ready])
    await assert.rejects(later.result,/deposit_address_missing/)
    assert.equal(later.calls(),2)
})

test('a winning base quote is reused and declining absolute profit stops escalation', async () => {
    const calls:number[]=[]
    const route=curve('gate',usd=>{calls.push(usd); return usd===100?2:1})
    const seed=await single(route,100)
    const results=await ladder(100,n=>single(route,n),seed)
    assert.equal(results[0],seed)
    assert.deepEqual(calls,[100,300])
})

test('split trials retain both directions and all ratios within one compatible group',async()=>{
    const routes=['one','two','three'].map(id=>curve(id,()=>1))
    const ignored=curve('skip',()=>assert.fail('unrelated quote'))
    const trials=await splitTrials([...routes,{...ignored,path:1},{...ignored,decimals:8},{...ignored,asset:'other'}],
        80,new AbortController().signal)
    assert.equal(trials.length,18)
    assert.equal(new Set(trials.map(t=>t.legs.map(l=>l.venue+':'+l.usd).join('/'))).size,18)
})
