import test from 'node:test'
import assert from 'node:assert/strict'
import {createKucoinPrivateClient} from '../src/cex/kucoinPrivateClient.ts'
import {isOrderNotFound} from '../src/cex/errors.ts'

const steps={baseIncrement:'0.01',priceIncrement:'0.0001',quoteIncrement:'0.000001'}
const credentials={apiKey:'fake-key',apiSecret:'fake-value',passphrase:'fake-pass'}
function lookup(payload:unknown,status=200){
    return response(payload,status).getOrderByClientOid('oid', 'NAVX-USDT')
}
function response(payload: unknown, status = 200, apiKey = credentials.apiKey) {
    const body = JSON.stringify(payload);
    return createKucoinPrivateClient({ credentials: { ...credentials, apiKey }, transport: async () => ({ status, headers: {}, body }) });
}

test('Polling and lookup accept only explicit missing-order messages', async () => {
    for (const status of [200, 400]) for (const msg of [
        'validation.queryOrder.orderNotExist', 'VALIDATION.QUERYORDER.ORDERNOTEXIST', 'orderNotExist', 'order_not_exist',
        ' ORDER NOT EXIST ', 'The order does not exist.', 'the order does not exist', 'order does not exist',
        'Order does not exist.', 'Order not exist.', 'The order not exist', 'THE  order\tdoes  not   exist.'
    ]) {
        const client = response({ code: '400100', msg }, status);
        await assert.rejects(client.getOrder('id', 'NAVX-USDT'), isOrderNotFound);
        assert.equal(await client.getOrderByClientOid('oid', 'NAVX-USDT'), null);
    }
    for (const status of [200, 400]) for (const msg of [
        'Parent order does not exist.', 'stop order does not exist', 'order not exists', 'order not exist now',
        'parent.orderNotExist', 'stop.orderNotExist', 'queryOrder.orderNotExist', 'other.validation.queryOrder.orderNotExist',
        'invalid size', 'Preorder not existent', 'bad code.orderNotExist', ['orderNotExist'], null, undefined
    ]) {
        const client = response({ code: '400100', msg }, status);
        await assert.rejects(client.getOrder('id', 'NAVX-USDT'), error => !isOrderNotFound(error));
        await assert.rejects(client.getOrderByClientOid('oid', 'NAVX-USDT'), /code=400100/);
    }
    for (const code of ['400006', '230003', '500', '4001000', 400100]) {
        const client = response({ code, msg: 'orderNotExist' });
        await assert.rejects(client.getOrder('id', 'NAVX-USDT'), error => !isOrderNotFound(error));
        await assert.rejects(client.getOrderByClientOid('oid', 'NAVX-USDT'), /status=200/);
    }
});

test('Missing-order classification survives redaction and ignores truncated diagnostics', async () => {
    const code = '400100';
    const client = response({ code, msg: 'orderNotExist' }, 200, 'orderNot');
    await assert.rejects(client.getOrder('id', 'NAVX-USDT'), error => {
        assert.ok(error instanceof Error);
        assert.equal(error.message, 'KuCoin request failed (status=200, code=400100, msg=[redacted]Exist)');
        assert.ok(!JSON.stringify(error).includes('orderNot'));
        return isOrderNotFound(error);
    });
    assert.equal(await client.getOrderByClientOid('oid', 'NAVX-USDT'), null);
    const long = 'order' + ' '.repeat(66) + 'not exist';
    const valid = response({ code, msg: long + '.' });
    await assert.rejects(valid.getOrder('id', 'NAVX-USDT'), isOrderNotFound);
    const invalid = response({ code, msg: long + ' for stop order' });
    await assert.rejects(invalid.getOrder('id', 'NAVX-USDT'), error => {
        assert.ok(error instanceof Error);
        assert.equal(error.message, 'KuCoin request failed (status=200, code=400100, msg=' + long + ')');
        return !isOrderNotFound(error);
    });
    await assert.rejects(invalid.getOrderByClientOid('oid', 'NAVX-USDT'), /code=400100/);
});

test('Transport text cannot impersonate a missing order', async () => {
    const client = createKucoinPrivateClient({ credentials, transport: async () => { throw Error('status=404'); } });
    for (const read of [client.getOrder, client.getOrderByClientOid]) {
        await assert.rejects(read('oid','NAVX-USDT'), error => {
            assert.ok(error instanceof Error);
            assert.equal(error.message, 'KuCoin request failed (status=404)');
            return !isOrderNotFound(error);
        });
    }
    const failed = response({ code: '400100', msg: 'orderNotExist' }, 500);
    await assert.rejects(failed.getOrder('id', 'NAVX-USDT'), error => !isOrderNotFound(error));
    await assert.rejects(failed.getOrderByClientOid('oid', 'NAVX-USDT'), /status=500/);
    assert.equal(isOrderNotFound(null), false);
});

test('KuCoin order lookup distinguishes missing orders from failures',async()=>{
    await assert.rejects(lookup(null,404),/unverified_order_miss/)
    assert.equal(await lookup({code:'200000',data:null}),null)
    assert.deepEqual(await lookup({code:'200000',data:{id:'found',active:false}}),{id:'found',active:false,isActive:false})
    await assert.rejects(lookup({code:'400100', msg:'Preorder not existent'}), /code=400100/)
    await assert.rejects(lookup(null),/status=200/)
    for(const code of ['400006','230003']){
        const msg='Invalid request '+Object.values(credentials).join(' ')
        await assert.rejects(lookup({code,msg}),{
            message:`KuCoin request failed (status=200, code=${code}, msg=Invalid request [redacted] [redacted] [redacted])`
        })
    }
})

test('getOrder only retries an explicit order miss and rejects bodyless 404', async () => {
    for (const status of [404, 500, 400]) {
        const body = status === 400 ? JSON.stringify({ code: '400100', msg: 'validation.queryOrder.orderNotExist' }) : '';
        const client = createKucoinPrivateClient({ credentials, transport: async () => ({ status, headers: {}, body }) });
        await assert.rejects(client.getOrder('order', 'NAVX-USDT'), error => isOrderNotFound(error) === (status === 400));
    }
});

test('CCXT HF submits IOC, polls both IDs with the correct pair and normalizes active',async()=>{
    const seen:string[]=[]
    const client=createKucoinPrivateClient({credentials,transport:async(method,path,headers,body)=>{
        seen.push(method+' '+path)
        assert.ok(headers['KC-API-SIGN'])
        if(method==='POST')assert.deepEqual(JSON.parse(body),{symbol:'NAVX-USDT',side:'buy',type:'limit',clientOid:'oid',
            price:'0.0123',size:'14.25',timeInForce:'IOC'})
        const data=method==='POST'?{orderId:'123'}:{active:path.includes('client-order'),id:'123'}
        return {status:200,headers:{},body:JSON.stringify({code:'200000',data})}
    }})
    await client.placeOrder({symbol:'NAVX-USDT',side:'buy',type:'limit',clientOid:'oid',price:'0.0123',size:'14.25',timeInForce:'IOC'}, steps)
    assert.equal((await client.getOrderByClientOid('oid','NAVX-USDT'))?.isActive,true)
    assert.equal((await client.getOrder('123','NAVX-USDT')).isActive,false)
    assert.deepEqual(seen,['POST /api/v1/hf/orders','GET /api/v1/hf/orders/client-order/oid?symbol=NAVX-USDT',
        'GET /api/v1/hf/orders/123?symbol=NAVX-USDT'])
    await assert.rejects(response({code:'200000',data:{id:'123'}}).getOrder('123','NAVX-USDT'),/status_missing/)
})

test('CCXT V2 inner transfer and wallet endpoints preserve exact amounts, types and versions',async()=>{
    const seen:string[]=[]
    const client=createKucoinPrivateClient({credentials,transport:async(method,path,_,body)=>{
        seen.push(method+' '+path)
        if(method==='POST')assert.deepEqual(JSON.parse(body),{clientOid:'transfer',currency:'USDT',
            from:'main',to:'trade',amount:'0.123456789012'})
        return {status:200,headers:{},body:JSON.stringify({code:'200000',data:{orderId:'1'}})}
    }})
    await client.innerTransfer({clientOid:'transfer',currency:'USDT',amount:'0.123456789012',from:'main',to:'trade'})
    await client.getAccounts('USDT')
    await client.listDeposits('SUI',1234)
    await client.listWithdrawals('NAVX',5678)
    assert.deepEqual(seen,['POST /api/v2/accounts/inner-transfer','GET /api/v1/accounts?currency=USDT',
        'GET /api/v1/deposits?currency=SUI&startAt=1234','GET /api/v1/withdrawals?currency=NAVX&startAt=5678'])
})

test('parallel CCXT errors preserve their own status and cannot authorize a duplicate', async()=>{
    const api=createKucoinPrivateClient({credentials,transport:async(_,path)=>{
        if(path.includes('/unknown?'))return {status:404,headers:{},body:'{"code":"404000","msg":"Url Not Found"}'}
        return {status:400,headers:{},body:'{"code":"400100","msg":"orderNotExist"}'}
    }})
    await Promise.all([
        assert.rejects(api.getOrderByClientOid('unknown','SUI-USDT'),/status=404 code=404000/),
        api.getOrderByClientOid('absent','SUI-USDT').then(result=>assert.equal(result,null))
    ])
})

test('KuCoin HF HTTP 200 data:null marks a missing order only on order lookup and polling', async () => {
    const misses: unknown[] = [];
    const client = createKucoinPrivateClient({ credentials, onLookupMiss: (...args) => misses.push(args),
        transport: async () => ({ status: 200, headers: {}, body: JSON.stringify({ code: '200000', data: null }) }) });
    assert.equal(await client.getOrderByClientOid('nonexistent1234567890', 'HAEDAL-USDT'), null);
    assert.deepEqual(misses, [[200, '200000']]);
    await assert.rejects(client.getOrder('000000000000000000000000', 'HAEDAL-USDT'), error => {
        assert.ok(isOrderNotFound(error));
        assert.equal(error.status, 200);
        assert.equal(error.code, '200000');
        assert.match(error.message, /status=200, code=200000/);
        return true;
    });
});

test('KuCoin HF missing-order handling stays fail-closed for omitted data and non-order reads', async () => {
    const misses: unknown[] = [];
    const client = createKucoinPrivateClient({ credentials, onLookupMiss: (...args) => misses.push(args),
        transport: async () => ({ status: 200, headers: {}, body: JSON.stringify({ code: '200000' }) }) });
    await assert.rejects(client.getOrderByClientOid('oid', 'HAEDAL-USDT'), error => {
        assert.ok(error instanceof Error);
        assert.equal(error.message, 'KuCoin request failed (status=200, code=200000)');
        return !isOrderNotFound(error);
    });
    await assert.rejects(client.getOrder('id', 'HAEDAL-USDT'), error => {
        assert.ok(error instanceof Error);
        assert.equal(error.message, 'KuCoin request failed (status=200, code=200000)');
        return !isOrderNotFound(error);
    });
    assert.deepEqual(misses, []);
    const nullData = response({ code: '200000', data: null });
    await assert.rejects(nullData.getAccounts('USDT'), /status=200, code=200000/);
    await assert.rejects(nullData.getDepositAddress('HAEDAL', 'sui'), /status=200, code=200000/);
    await assert.rejects(nullData.placeOrder({ symbol: 'HAEDAL-USDT', side: 'buy', type: 'limit', clientOid: 'oid',
        price: '0.01', size: '1', timeInForce: 'IOC' }, steps), /status=200, code=200000/);
});
