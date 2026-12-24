import test from 'node:test'
import assert from 'node:assert/strict'
import { snapshot, childEnv } from '../scripts/gate-fee-watch.ts'
import type { GateCall } from '../src/cex/gateApi.ts'

const mock = (rate='0%',fixed='0.023',calls:string[]=[]):GateCall => async <T>(path:string,query?:Record<string,string>,auth?:boolean)=>{
    calls.push(path)
    if(path==='/wallet/withdraw_status' && auth) return ['SUI','DEEP'].map(currency=>({
        currency,withdraw_fix_on_chains:{SUI:fixed},withdraw_percent_on_chains:{SUI:rate}
    })) as T
    assert.equal(path,'/wallet/currency_chains')
    assert.ok(query?.currency && !auth)
    return [{chain:'SUI',decimal:'9',is_disabled:0,is_tag:0,is_deposit_disabled:0,is_withdraw_disabled:0},{chain:'OTHER'}] as T
}
test('one authenticated fee read, SUI rates only, no inherited credentials or estimates',async()=>{
    const calls:string[]=[]
    const fees=await snapshot(mock('0%','0.023',calls),['DEEP'])
    assert.deepEqual(fees,{SUI:'0.023',DEEP:'0.023'})
    assert.equal(calls.filter(p=>p==='/wallet/withdraw_status').length,1)
    const env=childEnv({GATE_FEE_KEY:'x',GATE_FEE_SECRET:'x',GATE_API_SECRET:'x',gate_estimated_fee_X:'1'},fees)
    assert.deepEqual(env,{GATE_ESTIMATED_FEE_SUI:'0.023',GATE_ESTIMATED_FEE_DEEP:'0.023'})
})
test('unverified rates cannot start the scan',async()=>{
    await assert.rejects(snapshot(mock('1%'),['DEEP']))
    await assert.rejects(snapshot(mock('0','0'),['DEEP']))
    await assert.rejects(snapshot(mock(),['UNKNOWN']))
})

import { feeArgs } from '../scripts/gate-fee-watch.ts'
import { gateApi } from '../src/cex/gateApi.ts'
test('watch only allows bounded public scans after the snapshot',()=>{
    const args=['--venue=all','--dry-run','--gate-fees','--symbols','ALL','--usd','50']
    const plan=feeArgs(args)
    assert.equal(plan.list,'ALL')
    assert.ok(!plan.args.includes('--gate-fees'))
    assert.ok(plan.args.includes('--dry-run'))
    for(const extra of [['--live'],['--confirm-live'],['--max-ticks','0'],['--venue=kucoin'],['--symbols','--live']])
        assert.throws(()=>feeArgs([...args,...extra]))
    assert.throws(()=>feeArgs(args.filter(a=>a!=='--dry-run')))
})
test('CCXT sends a single signed GET and public network reads; failed symbols never inherit estimates',async()=>{
    let reads=0
    const call=gateApi(true,async()=>Response.json([{chain:'SUI',decimal:'9',is_disabled:0,is_tag:0,is_deposit_disabled:0,is_withdraw_disabled:0}]),{
        credentials:{apiKey:'fixture',apiSecret:'fixture'},
        transport:async(method,path,headers)=>{
            assert.equal(method,'GET')
            assert.equal(path,'/api/v4/wallet/withdraw_status')
            assert.ok(headers.SIGN)
            reads++
            const data=['SUI','DEEP'].map(currency=>({currency,withdraw_fix:'0.004',withdraw_percent:'0%'}))
            return {status:200,headers:{},body:JSON.stringify(data)}
        }
    })
    const skipped:string[]=[]
    const result=await snapshot(call,['DEEP','OTHER'],skipped)
    assert.equal(reads,1)
    assert.deepEqual(skipped,['OTHER'])
    assert.deepEqual(result,{SUI:'0.004',DEEP:'0.004'})
    assert.throws(()=>feeArgs(['--gate-fees','--dry-run','--venue=gate','--max-ticks','10000']))
})
