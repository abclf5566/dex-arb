import assert from 'node:assert/strict'
import test from 'node:test'
import { cachedRead, fixedFee, tradeRate } from '../src/cex/feeManager.ts'
import { kucoinFees } from '../src/cex/kucoinMarkets.ts'
import { gateApi, gateFees } from '../src/cex/gateApi.ts'

test('expired fees are discarded, parallel consumers share one refresh, failures retry',async()=>{
    let now=0, count=0
    const get=cachedRead(5,async(key:string)=>{
        count++
        if(count===2) throw Error('offline')
        return key+count
    },()=>now)
    assert.deepEqual(await Promise.all([get('X'),get('X')]),['X1','X1'])
    now=4
    assert.equal(await get('X'),'X1')
    now=5
    await assert.rejects(get('X'))
    assert.equal(await get('X'),'X3')
    assert.equal(await get('Y'),'Y4')
})
test('fixed fee requires explicit zero rate; preserve decimals and round bps up once',()=>{
    assert.equal(fixedFee('0.00010','0%'),'0.00010')
    for(const rate of ['0.01','1%',undefined,null,'',false]) assert.equal(fixedFee('1',rate),'')
    assert.equal(tradeRate('0.0008','0.00030000001').takerFeeBps,4)
    assert.equal(tradeRate('0','0.0003').takerFeeBps,3)
    assert.throws(()=>tradeRate('0','bad'))
})
test('account read uses KuCoin trade-fees and verifies the requested symbol',async()=>{
    const api=kucoinFees({credentials:{apiKey:'fixture',apiSecret:'fixture',passphrase:'test'},transport:async(method,path)=>{
        assert.equal(method,'GET')
        assert.match(path,/^\/api\/v1\/trade-fees\?symbols=/)
        return {status:200,headers:{},body:JSON.stringify({code:'200000',data:[{symbol:'SUI-USDT',makerFeeRate:'0',takerFeeRate:'0.0008'}]})}
    }})
    assert.equal((await api('SUI-USDT')).takerFeeBps,8)
    await assert.rejects(api('DEEP-USDT'))
})
test('Gate fee reader signs wallet endpoints and isolates SUI terms',async()=>{
    const call=gateApi(true,undefined,{credentials:{apiKey:'fixture',apiSecret:'fixture'},transport:async(method,path)=>{
        assert.equal(method,'GET')
        assert.match(path,/^\/api\/v4\/wallet\/fee\?currency_pair=SUI_USDT$/)
        return {status:200,headers:{},body:JSON.stringify({maker_fee:'0.001',taker_fee:'0.0015'})}
    }})
    assert.equal((await gateFees(call,'SUI-USDT')).takerFeeBps,15)
})

import {feeService} from '../src/cex/feeReader.ts'
import type {GateCall} from '../src/cex/gateApi.ts'
import {gateMarkets,gateFeeSource} from '../src/cex/gateApi.ts'
test('one Gate bulk read, no cross-chain fallback, per-symbol isolation and venue separation',async()=>{
    let reads=0
    const gate:GateCall=async<T>(path:string,_query?:Record<string,string>,auth?:boolean,body?:object)=>{
        assert.ok(auth && !body)
        if(path==='/wallet/fee')return {maker_fee:'0',taker_fee:'0.0015'} as T
        assert.equal(path,'/wallet/withdraw_status')
        reads++
        return [{currency:'SUI',withdraw_fix:'0.01',withdraw_percent:'0%'},
            {currency:'ABC',withdraw_fix:'42',withdraw_percent:'0%',withdraw_fix_on_chains:{ETH:'42'}},
            {currency:'DEEP',withdraw_fix_on_chains:{SUI:'0.2'},withdraw_percent_on_chains:{SUI:'0%'}}] as T
    }
    const read=feeService({gate:gateFeeSource({},gate),kucoin:{trade:async()=>tradeRate('0','0.0008')}})
    const q={id:1,venue:'gate',kind:'withdraw',symbol:'SUI',single:true} as const
    const results=await Promise.all([read(q),read({...q,single:false,symbol:'ABC'}),read({...q,single:false,symbol:'DEEP'})])
    assert.deepEqual(results.map(x=>x && 'fee' in x?x.fee:null),['0.01','','0.2'])
    assert.equal(reads,1)
    const trade={...q,kind:'trade',symbol:'SUI-USDT'} as const
    assert.ok((await read(trade) as {tradeExpiresAt:number}).tradeExpiresAt>Date.now())
    assert.equal((await read(trade) as {takerFeeBps:number}).takerFeeBps,15)
    assert.equal((await read({...trade,venue:'kucoin'}) as {takerFeeBps:number}).takerFeeBps,8)
    await assert.rejects(read({...q,venue:'kucoin'}))
    await assert.rejects(read({...trade,symbol:'../../orders'}))
})
test('Gate execution reads fresh account terms every time',async()=>{
    let calls=0
    const call:GateCall=async<T>(path:string)=>{
        if(path==='/spot/currency_pairs/SUI_USDT')return {id:'SUI_USDT',trade_status:'tradable',amount_precision:2,
            precision:3,min_base_amount:'1',min_quote_amount:'1'} as T
        assert.equal(path,'/wallet/fee')
        calls++
        return {maker_fee:'0.001',taker_fee:calls===1?'0.001':'0.002'} as T
    }
    const api=gateMarkets(call,true)
    assert.equal((await api.market('SUI-USDT')).takerFeeBps,10)
    assert.equal((await api.market('SUI-USDT')).takerFeeBps,20)
})

import {observeFees} from '../src/cex/feeManager.ts'
test('fee diagnostics report changed terms and expose no other response fields',async()=>{
    const entries:string[]=[]
    let fee='0.05'
    const api=observeFees({
        market:async()=>({enableTrading:true,feeCategory:1,tradeSource:'category',privateField:'discard'}),
        network:async()=>({chainId:'sui',contractAddress:'0x0',isDepositEnabled:true,isWithdrawEnabled:true,withdrawalMinFee:fee,
            withdrawalSource:'public',withdrawalMinSize:'1',privateField:'discard'})
    },(_,data)=>entries.push(JSON.stringify(data)))
    await api.fetchKucoinSymbol('SUI-USDT')
    await api.fetchKucoinCurrencySui('SUI')
    await api.fetchKucoinCurrencySui('SUI')
    fee='0.06'
    await api.fetchKucoinCurrencySui('SUI')
    assert.equal(entries.length,3)
    assert.ok(!entries.join('').includes('discard'))
    assert.equal(JSON.parse(entries[2]).fixed,'0.06')
})
