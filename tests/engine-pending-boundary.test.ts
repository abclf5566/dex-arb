import { wrapMock } from './mockFixture.ts'
import { createKucoinPrivateClient } from '../src/cex/kucoinPrivateClient.ts'
import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import test from 'node:test';
import * as exec from '../src/execution/corridor/index.ts';
import { SUI_TOKEN } from '../src/strategies/kucoin-sui-arb/tokens.ts';
import { fixture, request } from './engineFixture.ts';

const moveAbort = "Transaction resolution failed: MoveAbort in 12th command, abort code: 5, in " +
    "'0x7de5de8d75a8f4e42cdd3c018f788bc9b9ebf2d3d61dcfe9d2136f17f077afd5::router::assert_acceptable_slippage_on_amount_out'";

function missingOrder(code = '400100') {
    const body = JSON.stringify({ code, msg: 'The order does not exist.' });
    return createKucoinPrivateClient({
        credentials: { apiKey: 'mock-key', apiSecret: 'mock-secret', passphrase: 'mock-pass' },
        transport: async () => ({ status: 200, headers: {}, body })
    }).getOrder('order', 'NAVX-USDT');
}
const unfilled = { isActive: false, cancelExist: true, dealSize: '0', dealFunds: '0', fee: '0' };

for (const reset of [false, true]) {
    test('Path 1 settles after transient getOrder misses' + (reset ? ' separated by an active order' : ''), async t => {
        const { deps, kucoin, order, ledgerPath, events } = fixture(t, 1);
        deps.timeoutMs = 2000;
        let calls = 0;
        kucoin.getOrder = async () => {
            calls++;
            if (reset && calls === 6) return { ...order, ...unfilled, isActive: true };
            if (calls < (reset ? 12 : 3)) return missingOrder();
            return order;
        };
        assert.equal((await exec.executePath1(request, deps)).state, 'settled');
        assert.equal(calls, reset ? 12 : 3);
        assert.equal(events.filter(event => event === 'buy').length, 1);
        assert.equal(exec.hasManualReconcile(exec.loadRecords(ledgerPath)), false);
    });
}

for (const [code, expectedCalls] of [['400100', 6], ['400006', 1]] as const) {
    test('Path 1 requires reconciliation after ' + expectedCalls + ' consecutive getOrder errors', async t => {
        const { deps, kucoin, assertManual } = fixture(t, 1);
        deps.timeoutMs = 2000;
        let calls = 0;
        kucoin.getOrder = async () => { calls++; return missingOrder(code); };
        const result = await exec.executePath1(request, deps);
        assertManual(result);
        assert.equal(result.reason, `KuCoin request failed (status=200, code=${code}, msg=The order does not exist.)`);
        assert.equal(calls, expectedCalls);
    });
}

for (const transfer of [false, true]) {
    test('Path 1 unfilled IOC releases the path without loss' + (transfer ? ' after USDT transfer' : ''), async t => {
        const { deps, kucoin, order, events, states, ledgerPath, accounting } = fixture(t, 1);
        let moved = false;
        const accounts = kucoin.getAccounts, move = kucoin.innerTransfer;
        if (transfer) {
            kucoin.getAccounts = async asset => asset === 'USDT' ? [
                { currency: asset, type: 'main', available: moved ? '5' : '25' },
                { currency: asset, type: 'trade', available: moved ? '20' : '0' }
            ] : accounts(asset);
            kucoin.innerTransfer = async x => {
                if (x.currency !== 'USDT') return move(x);
                assert.deepEqual([x.from, x.to, x.amount], ['main', 'trade', '20']);
                moved = true;
                return { orderId: 'internal' };
            };
        }
        const metadata = transfer ? { timeInForce: 'IOC', type: 'limit', clientOid: 'boundary-buy' } : {};
        kucoin.getOrder = async () => ({ ...order, ...unfilled, ...metadata, dealFunds: '0.000', fee: transfer ? '00.000' : '0' });
        const result = await exec.executePath1(request, deps);
        const rows = exec.loadRecords(ledgerPath);
        assert.deepEqual(states(), ['planned', ...(transfer ? ['kucoin_transfer_pending'] : []), 'kucoin_order_placed', 'aborted']);
        assert.deepEqual(rows.at(-1), result);
        assert.equal(result.reason, 'ioc_unfilled');
        assert.equal(result.reference, order.id);
        assert.equal(result.realizedUsd, undefined);
        assert.equal(result.realizedBps, undefined);
        assert.equal(exec.hasManualReconcile(rows), false);
        assert.deepEqual(exec.inFlight(rows, 1), []);
        assert.deepEqual(exec.riskStats(rows), { dailyPnl: 0, failures: 0 });
        assert.equal(existsSync(accounting), false);
        assert.deepEqual(events, ['buy']);
        kucoin.getOrder = async () => order;
        assert.equal((await exec.executePath1({ ...request, tradeId: 'next' }, deps)).state, 'settled');
    });
}

for (const invalid of [
    { timeInForce: 'GTC' }, { type: 'market' }, { clientOid: 'another-buy' },
    { timeInForce: null }, { type: null }, { clientOid: null },
    { id: 'other' }, { symbol: 'other' }, { side: 'sell' }, { dealSize: '' },
    ...['0.01', '', 'NaN', 'invalid', undefined, 0].flatMap(value => [{ dealFunds: value }, { fee: value }])
]) {
    test('Path 1 rejects unfilled IOC with ' + Object.keys(invalid)[0] + '=' + String(Object.values(invalid)[0]), async t => {
        const { deps, kucoin, order, assertManual } = fixture(t, 1);
        kucoin.getOrder = async () => ({ ...order, ...unfilled, ...invalid } as exec.Order);
        assertManual(await exec.executePath1(request, deps));
    });
}

for (const source of ['prior', 'active poll']) {
    test('Path 1 checks ' + source + ' before releasing a terminal zero fill without metadata', async t => {
        for (const change of [
            { id: 'other' }, { symbol: 'OTHER-USDT' }, { side: 'sell' },
            {}, { timeInForce: 'GTC' }, { type: 'market' }, { clientOid: 'different' },
            { timeInForce: undefined }, { type: null }, { clientOid: undefined },
            { dealSize: '1' }, { dealFunds: '0.01' }, { fee: '0.001' },
            { dealSize: undefined }, { dealFunds: '0e0' }, { fee: 0 }
        ]) {
            const { deps, kucoin, order, assertManual, accounting } = fixture(t, 1);
            const identity = 'id' in change || 'symbol' in change || 'side' in change;
            const terminal = identity ? { ...order, dealSize: '0', dealFunds: '0', fee: '0' } : { ...order, ...unfilled };
            const metadata = identity ? {} : { timeInForce: 'IOC', type: 'limit', clientOid: 'boundary-buy' };
            const active = { ...terminal, ...metadata, isActive: true };
            const earlier = { ...active, ...change } as exec.Order;
            const polls: exec.Order[] = identity ? [terminal] : [active, terminal];
            if (source === 'prior') kucoin.getOrderByClientOid = async () => ({ ...earlier, size: order.dealSize });
            else polls.unshift(earlier);
            kucoin.getOrder = async () => polls.shift()!;
            const result = await exec.executePath1(request, deps);
            if (Object.keys(change).length) {
                assertManual(result);
                if (identity) assert.equal(result.reason, 'ioc_metadata_mismatch');
            } else {
                assert.equal(result.state, 'aborted');
                assert.equal(result.reason, 'ioc_unfilled');
                assert.equal(existsSync(accounting), false);
            }
        }
    });
}

test('Both paths reject contradictory order metadata even on filled orders', async t => {
    for (const path of [1, 2] as const) {
        const { deps, kucoin, order, assertManual } = fixture(t, path);
        kucoin.getOrder = async () => ({ ...order, timeInForce: 'GTC' });
        const run = path === 1 ? exec.executePath1 : exec.executePath2;
        const result = await run(request, deps);
        assertManual(result);
        // Post-deposit sells are market orders (HF13); GTC metadata on the fill is still rejected.
        // Path 1 buys with a limit IOC order; the Path 2 post-deposit sell is a market order (HF13).
        assert.equal(result.reason, path === 1 ? 'ioc_metadata_mismatch' : 'market_metadata_mismatch');
    }
});

test('Path 2 zero-fill IOC sell requires reconciliation after deposit', async t => {
    const { deps, kucoin, order, states, assertManual } = fixture(t, 2);
    kucoin.getOrder = async () => ({ ...order, ...unfilled });
    assertManual(await exec.executePath2(request, deps));
    assert.deepEqual(states().slice(-2), ['kucoin_sell_submitted', 'manual_reconcile_required']);
});

test('Path 2 build MoveAbort preserves the slippage detail and permits a new trade on the same ledger', async t => {
    const { deps, sui, events, assertAborted } = fixture(t, 2);
    const build = sui.build;
    sui.build = async () => { throw Error(moveAbort); };
    const result = await exec.executePath2(request, deps);
    assertAborted(result);
    assert.deepEqual(events, []);
    assert.ok(result.reason && result.reason.length > 160);
    assert.match(result.reason, /assert_acceptable_slippage_on_amount_out/);
    sui.build = build;
    assert.equal((await exec.executePath2({ ...request, tradeId: 'next' }, deps)).state, 'settled');
});

test('Path 2 simulation MoveAbort code 5 aborts before submission', async t => {
    const { deps, sui, events, assertAborted } = fixture(t, 2);
    sui.simulateTransaction = async () => { events.push('simulate'); throw Error(moveAbort); };
    const result = await exec.executePath2(request, deps);
    assertAborted(result);
    assert.equal(result.reason, moveAbort);
    assert.deepEqual(events, ['simulate']);
});

test('Path 2 simulation failure aborts before signing and caps the redacted reason at 480 characters', async t => {
    const { deps, sui, events, assertAborted } = fixture(t, 2);
    sui.simulateTransaction = async () => { throw Error('simulation failed signature=fixture ' + 'x'.repeat(500)); };
    const result = await exec.executePath2(request, deps);
    assertAborted(result);
    assert.deepEqual(events, []);
    assert.equal(result.reason?.length, 480);
    assert.match(result.reason!, /^simulation failed \[redacted\] /);
});

for (const failure of ['lock', 'gas']) {
    test('Path 2 aborts on final ' + failure + ' check after simulation', async t => {
        const { deps, sui, events, loseLock, assertAborted } = fixture(t, 2);
        wrapMock(sui, 'simulateTransaction', simulate => async bytes => {
            const result = await simulate(bytes);
            if (failure === 'lock') loseLock();
            return result;
        });
        if (failure === 'gas') deps.balance = async () => events.includes('simulate') ? 0n : 100000000000n;
        assertAborted(await exec.executePath2(request, deps));
        assert.deepEqual(events, ['simulate']);
    });
}

test('Path 2 aborts without signing if the lock is lost during the final gas read', async t => {
    const { deps, events, loseLock, assertAborted } = fixture(t, 2);
    const balance = deps.balance!;
    deps.balance = async (owner, type) => {
        if (type === SUI_TOKEN.coinType && events.at(-1) === 'simulate') loseLock();
        return balance(owner, type);
    };
    const result = await exec.executePath2(request, deps);
    assertAborted(result);
    assert.equal(result.reason, 'lock_lost');
    assert.deepEqual(events, ['simulate']);
});

for (const failure of ['signAndExecute', 'verifyEffects']) {
    test('Path 2 requires reconciliation on ' + failure + ' failure after submission starts', async t => {
        const { deps, sui, states, assertManual } = fixture(t, 2);
        wrapMock(sui, 'signAndExecute', sign => async bytes => {
            if (failure === 'signAndExecute') throw Error('submission failed');
            return { ...await sign(bytes), success: false };
        });
        assertManual(await exec.executePath2(request, deps));
        assert.deepEqual(states(), ['planned', 'sui_swap_submitted', 'manual_reconcile_required']);
    });
}

test('non-atomic Path 2 signs twice but records one swap submission', async t => {
    const { deps, states, events } = fixture(t, 2);
    assert.equal((await exec.executePath2({ ...request, returnSuiToCex: false }, deps)).state, 'settled');
    assert.ok(events.includes('swap') && events.includes('transfer'));
    assert.equal(states().filter(state => state === 'sui_swap_submitted').length, 1);
});

test('Path 1 build failure after buy and withdrawal requires reconciliation without a swap submission', async t => {
    const { deps, sui, events, states, assertManual } = fixture(t, 1);
    sui.build = async () => { events.push('build'); throw Error(moveAbort); };
    assertManual(await exec.executePath1(request, deps));
    // The exit retries once with a fresh quote, then tries 2, 4 and 8 slices before stopping for reconciliation.
    assert.deepEqual(events, ['buy', 'transferFunds', 'withdraw', 'build', 'build', 'build', 'build', 'build']);
    assert.deepEqual(states().slice(-2), ['withdrawal_confirmed_onchain', 'manual_reconcile_required']);
});

test('Path 1 requires reconciliation if a prior buy exists and the budget cannot cover one lot', async t => {
    const { deps, kucoin, order, events, states, assertManual } = fixture(t, 1);
    kucoin.getOrderByClientOid = async () => order;
    deps.publicClients!.fetchKucoinSymbol = async () => ({ enableTrading: true, feeCategory: 1, baseIncrement: '3000' });
    assertManual(await exec.executePath1(request, deps));
    assert.deepEqual(states(), ['planned', 'manual_reconcile_required']);
    assert.deepEqual(events, []);
});

for (const prior of [false, true]) {
    test('Path 1 lock loss before buy with ' + (prior ? 'an existing order' : 'no prior order'), async t => {
        const { deps, kucoin, order, events, states, loseLock, assertAborted, assertManual } = fixture(t, 1);
        kucoin.getOrderByClientOid = async () => { loseLock(); return prior ? order : null; };
        const result = await exec.executePath1(request, deps);
        assert.equal(result.reason, 'lock_lost');
        assert.deepEqual(events, []);
        if (prior) {
            assertManual(result);
            assert.deepEqual(states(), ['planned', 'manual_reconcile_required']);
        } else assertAborted(result);
    });
}

test('Path 1 lock loss during the deficit transfer balance read aborts before innerTransfer', async t => {
    const { deps, kucoin, events, loseLock, assertAborted } = fixture(t, 1);
    let reads = 0;
    kucoin.getAccounts = async currency => {
        if (currency !== 'USDT') return [];
        // Snapshot, deficit calculation, then moveFunds destination balance.
        if (++reads === 3) loseLock();
        return [{ currency, type: 'main', available: '25' }];
    };
    const result = await exec.executePath1(request, deps);
    assert.equal(result.reason, 'lock_lost');
    assertAborted(result);
    assert.deepEqual(events, []);
});

test('Path 2 settles after two transient getOrder misses', async t => {
    const { deps, kucoin, order, events } = fixture(t, 2);
    deps.timeoutMs = 2000;
    const ids: string[] = [];
    wrapMock(kucoin, 'getOrder', getOrder => async id => {
        ids.push(id);
        if (ids.length <= 2) return missingOrder();
        return getOrder(id);
    });
    assert.equal((await exec.executePath2(request, deps)).state, 'settled');
    assert.deepEqual(ids.slice(0, 3), [order.id, order.id, order.id]);
    assert.deepEqual(events, ['simulate', 'simulate', 'swap', 'simulate', 'simulate', 'transfer', 'transferFunds', 'sell', 'buy', 'buy-sui', 'xfer-sui', 'transferFunds', 'withdraw', 'withdraw-sui']);
});
