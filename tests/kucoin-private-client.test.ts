import test from 'node:test'
import assert from 'node:assert/strict'
import {createKucoinPrivateClient, isKucoinOrderNotFoundError} from '../src/execution/kucoin-sui/kucoinPrivateClient.ts'

const credentials={apiKey:'fake-key',apiSecret:'fake-value',passphrase:'fake-pass'}
function lookup(payload:unknown,status=200){
    return response(payload,status).getOrderByClientOid('oid')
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
        await assert.rejects(client.getOrder('id'), isKucoinOrderNotFoundError);
        assert.equal(await client.getOrderByClientOid('oid'), null);
    }
    for (const status of [200, 400]) for (const msg of [
        'Parent order does not exist.', 'stop order does not exist', 'order not exists', 'order not exist now',
        'parent.orderNotExist', 'stop.orderNotExist', 'queryOrder.orderNotExist', 'other.validation.queryOrder.orderNotExist',
        'invalid size', 'Preorder not existent', 'bad code.orderNotExist', ['orderNotExist'], null, undefined
    ]) {
        const client = response({ code: '400100', msg }, status);
        await assert.rejects(client.getOrder('id'), error => !isKucoinOrderNotFoundError(error));
        await assert.rejects(client.getOrderByClientOid('oid'), /code=400100/);
    }
    for (const code of ['400006', '230003', '500', '4001000', 400100]) {
        const client = response({ code, msg: 'orderNotExist' });
        await assert.rejects(client.getOrder('id'), error => !isKucoinOrderNotFoundError(error));
        await assert.rejects(client.getOrderByClientOid('oid'), /status=200/);
    }
});

test('Missing-order classification survives redaction and ignores truncated diagnostics', async () => {
    const code = '400100';
    const client = response({ code, msg: 'orderNotExist' }, 200, 'orderNot');
    await assert.rejects(client.getOrder('id'), error => {
        assert.ok(error instanceof Error);
        assert.equal(error.message, 'KuCoin request failed (status=200, code=400100, msg=[redacted]Exist)');
        assert.ok(!JSON.stringify(error).includes('orderNot'));
        return isKucoinOrderNotFoundError(error);
    });
    assert.equal(await client.getOrderByClientOid('oid'), null);
    const long = 'order' + ' '.repeat(66) + 'not exist';
    const valid = response({ code, msg: long + '.' });
    await assert.rejects(valid.getOrder('id'), isKucoinOrderNotFoundError);
    const invalid = response({ code, msg: long + ' for stop order' });
    await assert.rejects(invalid.getOrder('id'), error => {
        assert.ok(error instanceof Error);
        assert.equal(error.message, 'KuCoin request failed (status=200, code=400100, msg=' + long + ')');
        return !isKucoinOrderNotFoundError(error);
    });
    await assert.rejects(invalid.getOrderByClientOid('oid'), /code=400100/);
});

test('Transport text cannot impersonate a missing order', async () => {
    const client = createKucoinPrivateClient({ credentials, transport: async () => { throw Error('status=404'); } });
    for (const read of [client.getOrder, client.getOrderByClientOid]) {
        await assert.rejects(read('oid'), error => {
            assert.ok(error instanceof Error);
            assert.equal(error.message, 'KuCoin request failed (status=404)');
            return !isKucoinOrderNotFoundError(error);
        });
    }
    const failed = response({ code: '400100', msg: 'orderNotExist' }, 500);
    await assert.rejects(failed.getOrder('id'), error => !isKucoinOrderNotFoundError(error));
    await assert.rejects(failed.getOrderByClientOid('oid'), /status=500/);
    assert.equal(isKucoinOrderNotFoundError(null), false);
});

test('KuCoin order lookup distinguishes missing orders from failures',async()=>{
    assert.equal(await lookup(null,404),null)
    assert.equal(await lookup({code:'200000',data:null}),null)
    assert.deepEqual(await lookup({code:'200000',data:{id:'found'}}),{id:'found'})
    await assert.rejects(lookup({code:'400100', msg:'Preorder not existent'}), /code=400100/)
    await assert.rejects(lookup(null),/status=200/)
    for(const code of ['400006','230003']){
        const msg='Invalid request '+Object.values(credentials).join(' ')
        await assert.rejects(lookup({code,msg}),{
            message:`KuCoin request failed (status=200, code=${code}, msg=Invalid request [redacted] [redacted] [redacted])`
        })
    }
})

test('getOrder preserves a bodyless 404 and distinguishes other HTTP failures', async () => {
    for (const status of [404, 500, 400]) {
        const body = status === 400 ? JSON.stringify({ code: '400100', msg: 'validation.queryOrder.orderNotExist' }) : '';
        const client = createKucoinPrivateClient({ credentials, transport: async () => ({ status, headers: {}, body }) });
        await assert.rejects(client.getOrder('order'), error => isKucoinOrderNotFoundError(error) === (status !== 500));
    }
});
