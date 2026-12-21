import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, rmdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import * as exec from '../src/execution/kucoin-sui/index.ts';
import { Ledger } from '../src/ledger/accounting.ts';
import { KUCOIN_SUI_TARGETS, SUI_TOKEN, toRawUnits } from '../src/strategies/kucoin-sui-arb/tokens.ts';

const target = KUCOIN_SUI_TARGETS[0];
const request = { symbol: target.symbol, usd: 20, dryRun: false, tradeId: 'boundary' };
const output = toRawUnits(2200, target.decimals);
const moveAbort = "Transaction resolution failed: MoveAbort in 12th command, abort code: 5, in " +
    "'0x7de5de8d75a8f4e42cdd3c018f788bc9b9ebf2d3d61dcfe9d2136f17f077afd5::router::assert_acceptable_slippage_on_amount_out'";

function fixture(t: TestContext, path: 1 | 2) {
    const dir = mkdtempSync(join(tmpdir(), 'engine-boundary-'));
    t.after(() => rmSync(dir, { recursive: true, force: true }));
    const ledgerPath = join(dir, 'trades.jsonl');
    const accounting = ledgerPath + '.accounting.json';
    const states = () => exec.loadRecords(ledgerPath).map(row => row.state);
    const events: string[] = [];
    const currency = target.kucoinCurrency;
    const address = '0x' + '1'.repeat(64);
    const order = {
        id: 'order', isActive: false, symbol: target.kucoinSymbol, side: path === 1 ? 'buy' : 'sell',
        dealSize: path === 1 ? '1990' : '2200', dealFunds: path === 1 ? '19.9' : '21.78', fee: '0.02', feeCurrency: 'USDT'
    };
    let intent: exec.Swap;
    const effects = () => ({
        success: true, digest: 'digest', gasEffects: { netRaw: 1n },
        balanceChanges: [
            { owner: intent.owner, coinType: intent.coinIn, amount: -intent.amountRaw },
            { owner: intent.owner, coinType: SUI_TOKEN.coinType, amount: -1n },
            { owner: intent.recipient, coinType: intent.coinOut, amount: intent.kind === 'transfer' ? intent.amountRaw : output }
        ]
    });
    const sui: exec.SuiAdapter = {
        build: async swap => {
            intent = swap;
            return { bytes: Uint8Array.of(1), funding: swap.funding, onChainMinOutRaw: swap.minOutRaw };
        },
        simulateTransaction: async () => { events.push('simulate'); return effects(); },
        signAndExecute: async () => { events.push(intent.kind); return effects(); }
    };
    const kucoin: exec.KucoinPrivateClient = {
        getAccounts: async asset => {
            if (asset === 'USDT') return [{ currency: asset, type: 'trade', available: '20' }];
            return [{ currency, type: path === 1 ? 'main' : 'trade', available: events.includes('transferFunds') ? order.dealSize : '0' }];
        },
        innerTransfer: async () => { events.push('transferFunds'); return { orderId: 'internal' }; },
        getOrderByClientOid: async () => null,
        placeOrder: async x => { events.push(x.side); return { orderId: order.id }; },
        getOrder: async () => order,
        listWithdrawals: async () => ({ items: [] }),
        submitWithdrawal: async () => { events.push('withdraw'); return { withdrawalId: 'withdraw' }; },
        getDepositAddress: async () => [{ currency, address, chain: 'SUI' }],
        listDeposits: async () => ({ items: [{ currency, address, amount: '2200', walletTxId: 'digest:0', status: 'SUCCESS' }] })
    };
    const deps: exec.Dependencies = {
        testPolicy: { enabled: true, owner: exec.DEFAULT_KUCOIN_SUI_EXEC_CONFIG.whitelistedSuiAddress, reserve: 500000000n, cap: 20, approved: [] },
        config: { ledgerPath, liveTradingEnabled: true, atomicDepositPtb: path === 2 },
        intervalMs: 0, timeoutMs: 100, kucoin, sui,
        balance: async (_, type) => {
            if (type === SUI_TOKEN.coinType) return 100000000000n;
            return events.includes('withdraw') ? toRawUnits(1930.541, target.decimals) : 0n;
        },
        publicClients: {
            fetchKucoinCurrencySui: async () => ({
                chainId: 'sui', contractAddress: target.coinType, isDepositEnabled: true, isWithdrawEnabled: true,
                withdrawalMinFee: '59.459', withdrawalMinSize: '118.918'
            }),
            fetchKucoinSymbol: async () => ({ enableTrading: true, feeCategory: 1 }),
            fetchKucoinMidPrice: async () => 2,
            fetchKucoinOrderbook: async () => ({ asks: [[.01, 100000]], bids: [[.0099, 100000]] }),
            fetchAftermathQuote: async () => ({ coinOutRaw: path === 1 ? 11000000000n : output, protocols: ['Cetus'] })
        }
    };
    function assertAborted(result: exec.LedgerRecord) {
        assert.equal(result.state, 'aborted');
        assert.equal(result.realizedUsd, undefined);
        assert.deepEqual(states(), ['planned', 'aborted']);
        assert.deepEqual(exec.riskStats(exec.loadRecords(ledgerPath)), { dailyPnl: 0, failures: 0 });
        assert.equal(existsSync(accounting), false);
    }
    function assertManual(result: exec.LedgerRecord) {
        assert.equal(result.state, 'manual_reconcile_required');
        assert.equal(new Ledger({ filePath: accounting }).list()[0]?.status, 'failed');
    }
    const loseLock = () => rmdirSync(ledgerPath + '.path' + path + '.lock');
    return { deps, sui, kucoin, order, events, states, assertAborted, assertManual, loseLock };
}

test('Path 2 build MoveAbort preserves the slippage detail and permits a new trade on the same ledger', async t => {
    const { deps, sui, events, assertAborted } = fixture(t, 2);
    const build = sui.build;
    sui.build = async () => { throw Error(moveAbort); };
    const result = await exec.executePath2(request, deps);
    assertAborted(result);
    assert.deepEqual(events, []);
    assert.ok(result.detail && result.detail.length > 160);
    assert.match(result.detail, /assert_acceptable_slippage_on_amount_out/);
    sui.build = build;
    assert.equal((await exec.executePath2({ ...request, tradeId: 'next' }, deps)).state, 'settled');
});

test('Path 2 simulation failure aborts before signing and caps redacted detail at 480 characters', async t => {
    const { deps, sui, events, assertAborted } = fixture(t, 2);
    sui.simulateTransaction = async () => { throw Error('simulation failed signature=fixture ' + 'x'.repeat(500)); };
    const result = await exec.executePath2(request, deps);
    assertAborted(result);
    assert.deepEqual(events, []);
    assert.equal(result.detail?.length, 480);
    assert.match(result.detail!, /^simulation failed \[redacted\] /);
});

for (const failure of ['lock', 'gas']) {
    test('Path 2 aborts on final ' + failure + ' check after simulation', async t => {
        const { deps, sui, events, loseLock, assertAborted } = fixture(t, 2);
        const simulate = sui.simulateTransaction;
        sui.simulateTransaction = async bytes => {
            const result = await simulate(bytes);
            if (failure === 'lock') loseLock();
            return result;
        };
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
    assert.equal(result.detail, 'lock_lost');
    assert.deepEqual(events, ['simulate']);
});

for (const failure of ['signAndExecute', 'verifyEffects']) {
    test('Path 2 requires reconciliation on ' + failure + ' failure after submission starts', async t => {
        const { deps, sui, states, assertManual } = fixture(t, 2);
        const sign = sui.signAndExecute;
        sui.signAndExecute = async bytes => {
            if (failure === 'signAndExecute') throw Error('submission failed');
            return { ...await sign(bytes), success: false };
        };
        assertManual(await exec.executePath2(request, deps));
        assert.deepEqual(states(), ['planned', 'sui_swap_submitted', 'manual_reconcile_required']);
    });
}

test('non-atomic Path 2 signs twice but records one swap submission', async t => {
    const { deps, states, events } = fixture(t, 2);
    assert.equal((await exec.executePath2({ ...request, atomicDepositPtb: false }, deps)).state, 'settled');
    assert.ok(events.includes('swap') && events.includes('transfer'));
    assert.equal(states().filter(state => state === 'sui_swap_submitted').length, 1);
});

test('Path 1 build failure after buy and withdrawal requires reconciliation without a swap submission', async t => {
    const { deps, sui, events, states, assertManual } = fixture(t, 1);
    sui.build = async () => { events.push('build'); throw Error(moveAbort); };
    assertManual(await exec.executePath1(request, deps));
    assert.deepEqual(events, ['buy', 'transferFunds', 'withdraw', 'build']);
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
        assert.equal(result.detail, 'lock_lost');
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
        return [{ currency, type: 'main', available: '20' }];
    };
    const result = await exec.executePath1(request, deps);
    assert.equal(result.detail, 'lock_lost');
    assertAborted(result);
    assert.deepEqual(events, []);
});
