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
