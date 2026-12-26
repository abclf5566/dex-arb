import test from 'node:test'
import assert from 'node:assert/strict'
import { privateApi } from '../src/cex/ccxtFactory.ts'
import { spotSymbol, submitSpot } from '../src/cex/unified.ts'
import type { OrderRequest } from '../src/core/ports.ts'

const steps = {baseIncrement:'0.1', priceIncrement:'0.01', quoteIncrement:'0.00000001'}
for (const venue of ['gate','kucoin'] as const) {
    test(venue + ' signed CCXT spot orders preserve base size, quote budget, IOC, client ID and endpoint', async () => {
        const requests:object[]=[]
        const gate = venue === 'gate'
        const api = await privateApi(venue,'direct',{},{
            credentials:{apiKey:'fixture',apiSecret:'fixture',passphrase:'fixture'},
            transport:async (method,path,headers,body)=>{
                assert.equal(method,'POST')
                assert.equal(path,gate ? '/api/v4/spot/orders' : '/api/v1/hf/orders')
                assert.ok(headers[gate?'SIGN':'KC-API-SIGN'])
                requests.push(JSON.parse(body))
                const result = gate ? {id:'123'} : {code:'200000',data:{orderId:'123'}}
                return {status:200,headers:{},body:JSON.stringify(result)}
            }
        })
        const clientOid = gate ? 't-'+'a'.repeat(28) : 'trade-sell2'
        const symbol = 'SUI-USDT'
        const sell:OrderRequest = {symbol,clientOid,side:'sell',type:'market',size:'5.1'}
        const buy:OrderRequest = {symbol,clientOid,side:'buy',type:'market',funds:'4.12345678'}
        const entry:OrderRequest = {symbol,clientOid,side:'buy',type:'limit',size:'4.1',price:'1.02',timeInForce:'IOC'}
        spotSymbol(api, gate ? 'SUI_USDT' : symbol)
        const next = {...sell, size:'4', clientOid: gate ? 't-'+'b'.repeat(28) : 'trade-sell3'}
        await Promise.all([submitSpot(api,sell,steps),submitSpot(api,next,{...steps,baseIncrement:'1'})])
        for (const order of [buy,entry]) await submitSpot(api,order,steps)
        await assert.rejects(submitSpot(api,{...sell,size:'5.11'},steps), /spot_precision_changed/)
        await assert.rejects(submitSpot(api,{...sell,size:'9007199254740993'},steps), /spot_precision_changed/)
        await assert.rejects(submitSpot(api,sell,{...steps,baseIncrement:'1'}), /spot_precision_changed/)
        const common = {currency_pair:'SUI_USDT',account:'spot',time_in_force:'ioc',text:clientOid}
        assert.deepEqual(requests,gate ? [
            {...common,type:'market',side:'sell',amount:'5.1'},
            {...common,type:'market',side:'sell',amount:'4',text:next.clientOid},
            {...common,type:'market',side:'buy',amount:'4.12345678'},
            {...common,type:'limit',side:'buy',amount:'4.1',price:'1.02'}
        ] : [sell,next,buy,entry])
    })
}
