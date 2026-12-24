import test from 'node:test'
import assert from 'node:assert/strict'
import { snapshot, childEnv, snapshotPlan } from '../scripts/gate-fee-watch.ts'
import { gateApi, type GateCall } from '../src/cex/gateApi.ts'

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

test('snapshot CLI always builds a ten-tick dry run and rejects option injection',()=>{
    const {symbols,args}=snapshotPlan(['CETUS,DEEP','50'])
    assert.deepEqual(symbols,['CETUS','DEEP'])
    assert.deepEqual(args,['--venue=all','--dry-run','--usd','50','--symbols','CETUS,DEEP',
        '--paths','1,2','--interval-sec','5','--concurrency','6','--min-edge-bps','50','--max-ticks','10','--atomic-deposit-ptb'])
    assert.deepEqual(snapshotPlan([]),snapshotPlan(['CETUS,DEEP,CHIRP','50']))
    for(const option of ['--live','--confirm-live','--max-ticks','--venue=kucoin','--symbols','--gate-fees']) {
        assert.throws(()=>snapshotPlan([option]))
        assert.throws(()=>snapshotPlan(['DEEP',option]))
        assert.throws(()=>snapshotPlan(['DEEP','50',option]))
    }
    for(const invalid of [['ALL'],['ABC,ALL'],['DEEP','4'],['DEEP','NaN'],['DEEP','50','--max-ticks','10000']])
        assert.throws(()=>snapshotPlan(invalid))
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
})
