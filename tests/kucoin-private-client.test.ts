import test from 'node:test'
import assert from 'node:assert/strict'
import {createKucoinPrivateClient} from '../src/execution/kucoin-sui/kucoinPrivateClient.ts'

const credentials={apiKey:'fake-key',apiSecret:'fake-value',passphrase:'fake-pass'}
function lookup(payload:unknown,status=200){
    return createKucoinPrivateClient({credentials,transport:async()=>({status,headers:{},body:JSON.stringify(payload)})}).getOrderByClientOid('oid')
}
test('KuCoin order lookup distinguishes missing orders from failures',async()=>{
    for(const msg of ['validation.queryOrder.orderNotExist','orderNotExist','order_not_exist','order not exist','The order does not exist.'])
        assert.equal(await lookup({code:'400100',msg}),null)
    assert.equal(await lookup(null,404),null)
    assert.equal(await lookup({code:'200000',data:null}),null)
    assert.deepEqual(await lookup({code:'200000',data:{id:'found'}}),{id:'found'})
    await assert.rejects(lookup(null),/status=200/)
    for(const code of ['400006','230003']){
        const msg='Invalid request '+Object.values(credentials).join(' ')
        await assert.rejects(lookup({code,msg}),{message:`KuCoin request failed (status=200, code=${code}, msg=Invalid request [redacted] [redacted] [redacted])`})
    }
})
