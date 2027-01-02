import type { KucoinPrivateClient } from '../src/cex/kucoinPrivateClient.ts'
import { withSuiReplenishMarket } from './suiLoopFixture.ts'
import { suiMarket, withSuiSell } from './suiSellFixture.ts'
import assert from 'node:assert/strict';
import test from 'node:test';
import * as exec from '../src/execution/corridor/index.ts';
import { KUCOIN_SUI_TARGETS, SUI_TOKEN, toRawUnits } from '../src/strategies/kucoin-sui-arb/tokens.ts';
import { decimal, raw, validateDepositAmount } from '../src/execution/corridor/amounts.ts';
import { fetchKucoinCurrencySui } from '../src/strategies/kucoin-sui-arb/clients.ts';
import { fixture, request, target } from './engineFixture.ts';

const currency = target.kucoinCurrency;
const owner = exec.DEFAULT_KUCOIN_SUI_EXEC_CONFIG.whitelistedSuiAddress;
type Transfer = Parameters<KucoinPrivateClient['innerTransfer']>[0];

test('P1 funds only the deficit and blocks duplicate transfers', async t => {
    for (const funded of [true, false]) {
        const { deps, kucoin } = fixture(t, 1);
        const transfers: Transfer[] = [];
        const accounts = kucoin.getAccounts, move = kucoin.innerTransfer;
        kucoin.getAccounts = async asset => asset === 'USDT' ? [
            { currency: asset, type: 'main', available: '100' },
            { currency: asset, type: 'trade', available: funded || transfers.length ? '20' : '8.123456789012' }
        ] : accounts(asset);
        kucoin.innerTransfer = async x => {
            transfers.push(x);
            return x.currency === 'USDT' ? { orderId: 'funding' } : move(x);
        };
        assert.equal((await exec.executePath1(request, deps)).state, 'settled');
        await assert.rejects(exec.executePath1(request, deps), /duplicate_or_inflight/);
        assert.deepEqual(transfers, [
            ...(funded ? [] : [{ clientOid: 'boundary-in-usdt', currency: 'USDT', from: 'main', to: 'trade', amount: '11.876543210988' }]),
            { clientOid: 'boundary-out-tok', currency, from: 'trade', to: 'main', amount: '1968' }
        ]);
    }
});

test('P1 places only on a lookup miss and polls the prior ID on a hit', async t => {
    for (const prior of [false, true]) {
        const { deps, kucoin, order, events } = fixture(t, 1);
        const lookups: string[] = [], polls: string[] = [];
        kucoin.getOrderByClientOid = async oid => {
            lookups.push(oid);
            return prior ? { ...order, id: 'existing', size: order.dealSize } : null;
        };
        kucoin.getOrder = async id => { polls.push(id); return { ...order, id }; };
        assert.equal((await exec.executePath1(request, deps)).state, 'settled');
        assert.deepEqual(lookups, ['boundary-buy']);
        assert.deepEqual(polls, [prior ? 'existing' : order.id]);
        assert.equal(events.filter(e => e === 'buy').length, prior ? 0 : 1);
    }
});

test('P1 reuses the original size when the new quote allows fewer tokens', async t => {
    for (const size of ['1968', undefined]) {
        const { deps, kucoin, order, events, assertManual } = fixture(t, 1);
        // The new limit rounds to 0.0102, so a fresh order would buy fewer than 1968 tokens.
        deps.publicClients!.fetchKucoinSymbol = async () => ({ enableTrading: true, feeCategory: 1, priceIncrement: '0.0001', baseIncrement: '0.000000001' });
        kucoin.getOrderByClientOid = async () => ({ ...order, size });
        const result = await exec.executePath1(request, deps);
        if (size === undefined) {
            assertManual(result);
            assert.equal(result.reason, 'order_size_missing');
        } else assert.equal(result.state, 'settled');
        assert.ok(!events.includes('buy'));
    }
});

test('P1 IOC buys the largest whole lot within the fee-inclusive budget', async t => {
    const { deps, kucoin, order } = fixture(t, 1);
    deps.publicClients!.fetchKucoinSymbol = async () => ({
        enableTrading: true, feeCategory: 1, priceIncrement: '0.0001', baseIncrement: '0.25'
    });
    const orders: Parameters<typeof kucoin.placeOrder>[0][] = [];
    kucoin.placeOrder = async x => { orders.push(x); return { orderId: order.id }; };
    kucoin.getOrder = async () => ({ ...order, dealSize: '0', dealFunds: '0', fee: '0' });
    assert.equal((await exec.executePath1(request, deps)).reason, 'ioc_unfilled');
    // VWAP 0.01 + 150 bps rounds up to 0.0102. Each quarter lot costs 102 / 40000 before fees.
    const lots = 20n * 40000n * 1000n / (102n * 1001n);
    assert.deepEqual(orders, [{
        clientOid: 'boundary-buy', side: 'buy', symbol: target.kucoinSymbol, type: 'limit',
        timeInForce: 'IOC', price: '0.0102', size: String(Number(lots) / 4)
    }]);
});

test('P1 accepts exact spend and rejects even a fractional USDT overrun', async t => {
    for (const fee of ['0.02', '0.02000001', '0.020000000000000001']) {
        const { deps, kucoin, order, events, assertManual } = fixture(t, 1);
        kucoin.getOrder = async () => ({ ...order, dealFunds: '19.98', fee });
        const result = await exec.executePath1(request, deps);
        if (fee === '0.02') assert.equal(result.state, 'settled');
        else {
            assertManual(result);
            assert.equal(result.reason, 'buy_budget_exceeded');
            assert.deepEqual(events, ['buy']);
        }
    }
});

test('P1 partial fill transfers net tokens and swaps the INTERNAL withdrawal receipt', async t => {
    const { deps, kucoin, order, sui, events } = fixture(t, 1);
    const move = kucoin.innerTransfer, withdraw = kucoin.submitWithdrawal, build = sui.build;
    kucoin.getOrder = async () => ({
        ...order, dealSize: '1000.123456789', dealFunds: '10.01', feeCurrency: currency, fee: '1.000000001'
    });
    kucoin.innerTransfer = async x => {
        assert.deepEqual(x, { clientOid: 'boundary-out-tok', currency, from: 'trade', to: 'main', amount: '999.123456788' });
        return move(x);
    };
    kucoin.submitWithdrawal = async x => {
        assert.deepEqual(x, { address: owner, chain: 'sui', currency, amount: '999.123456788', remark: request.tradeId });
        return withdraw(x);
    };
    let polls = 0;
    deps.balance = async (_, type) => {
        if (type === SUI_TOKEN.coinType) return 100_000_000_000n;
        assert.equal(type, target.coinType);
        if (!events.includes('withdraw') || events.includes('swap')) return 42n;
        return 42n + (++polls === 1 ? 938_000_000_000n : 939_664_456_788n);
    };
    sui.build = async i => {
        assert.equal(i.amountRaw, 939_664_456_788n);
        assert.equal(i.coinIn, target.coinType);
        return build(i);
    };
    assert.equal((await exec.executePath1(request, deps)).state, 'settled');
    assert.equal(polls, 2);
    assert.deepEqual(events, ['buy', 'transferFunds', 'withdraw', 'simulate', 'simulate', 'swap']);
});

test('P1 receipt at the threshold succeeds and one unit short times out', async t => {
    const threshold = 1_908_541_000_000n * 999n / 1000n;
    for (const delta of [threshold, threshold - 1n]) {
        const { deps, events, assertManual } = fixture(t, 1);
        deps.timeoutMs = 0;
        deps.balance = async (_, type) => type === SUI_TOKEN.coinType ? 100_000_000_000n : 8n + (events.includes('withdraw') ? delta : 0n);
        const result = await exec.executePath1(request, deps);
        if (delta === threshold) assert.equal(result.state, 'settled');
        else {
            assertManual(result);
            assert.equal(result.reason, 'receipt timeout');
            assert.deepEqual(events, ['buy', 'transferFunds', 'withdraw']);
        }
    }
});

test('P1 conflicting prior withdrawal cannot authorize a swap or resubmission', async t => {
    for (const mismatch of [
        { id: '' }, { id: '  ' }, { address: '0x2' }, { address: undefined }, { address: '0x2bb8****dd07' },
        { currency: 'SUI' }, { currency: undefined }, { chain: 'eth' }, { chain: '' }, { amount: '1968.000000001' },
        ...['FAILURE', 'FAILED', 'CANCELLED', 'canceled', 'REJECTED', 'EXPIRED'].map(status => ({ status }))
    ]) {
        const { deps, kucoin, events, assertManual } = fixture(t, 1);
        kucoin.listWithdrawals = async () => ({ items: [{
            id: 'prior', remark: request.tradeId, currency, address: owner, amount: '1968', status: 'PROCESSING', ...mismatch
        }] });
        let reads = 0;
        deps.balance = async (_, type) => type === SUI_TOKEN.coinType ? 100_000_000_000n : ++reads > 2 ? 1_908_541_000_000n : 0n;
        const result = await exec.executePath1(request, deps);
        assertManual(result);
        const status = 'status' in mismatch ? mismatch.status : undefined;
        const reason = status === 'CANCELLED' ? 'withdrawal_cancelled'
            : status === 'FAILURE' || status === 'FAILED' ? 'withdrawal_failed' : 'withdrawal_mismatch';
        assert.equal(result.reason, reason);
        assert.equal(result.detail, reason === 'withdrawal_mismatch' ? undefined : reason + ' id=prior');
        assert.deepEqual(events, ['buy', 'transferFunds']);
    }
});

test('Both paths credit only digest or digest with a numeric index', async t => {
    for (const path of [1, 2] as const) for (const walletTxId of ['digest', 'digest:17']) {
        const { deps, kucoin, address } = fixture(t, path);
        const asset = path === 1 ? 'SUI' : currency;
        const credit = { currency: asset, address, walletTxId, status: 'SUCCESS', amount: path === 1 ? '11.0000000000' : '2200.0000000000' };
        kucoin.getDepositAddress = async () => [{ currency: asset, address, chain: 'sui' }];
        kucoin.listDeposits = async c => {
            assert.equal(c, asset);
            return { items: [
                ...['other', 'digest0', 'digest:', 'digest:bad', 'digest:1:2'].map(id => ({ ...credit, walletTxId: id, amount: '1' })),
                { ...credit, status: 'PENDING', amount: '1' },
                { ...credit, currency: 'OTHER', amount: '1' },
                { ...credit, address: '0x2', amount: '1' },
                credit
            ] };
        };
        if (path === 1) withSuiSell(deps);
        const run = path === 1 ? exec.executePath1 : exec.executePath2;
        const result = await run({ ...request, returnSuiToCex: true }, deps);
        assert.equal(result.state, 'settled', result.detail);
        assert.equal(result.reference, 'digest');
    }
});

test('Created deposit addresses reject invalid currency before submission', async t => {
    for (const path of [1, 2] as const) for (const value of [path === 1 ? currency : 'SUI', '', null, false, 0, 1]) {
        const { deps, kucoin, address, events, assertAborted } = fixture(t, path);
        kucoin.getDepositAddress = async () => [];
        kucoin.createDepositAddress = async () => ({ address, currency: value as string, chain: 'sui' });
        if (path === 1) withSuiSell(deps);
        const run = path === 1 ? exec.executePath1 : exec.executePath2;
        const result = await run({ ...request, returnSuiToCex: true }, deps);
        assertAborted(result);
        assert.equal(result.reason, 'deposit_address_missing');
        assert.deepEqual(events, []);
    }
});

test('KuCoin only uses a valid top-level currency precision for deposits', async t => {
    let precision: unknown, withdrawPrecision: unknown;
    t.mock.method(globalThis, 'fetch', async () => Response.json({
        code: '200000', data: { precision, chains: [{ chainId: 'other', withdrawPrecision: 1 }, { chainId: 'SUI', precision: 3, withdrawPrecision }] }
    }));
    for (const [currencyPrecision, withdrawal, expected] of [
        [8, 6, 8], [6, 8, 6], [8, 8, 8], [8, 0, 8], [0, 8, 0], [undefined, 6, undefined], [-1, 8, undefined],
        [8, -1, 8], [8, 1.5, 8], [8, '6', 8], [8, null, 8], [8, undefined, 8], ['8', null, undefined], [1.5, -1, undefined]
    ]) {
        precision = currencyPrecision;
        withdrawPrecision = withdrawal;
        const chain = await fetchKucoinCurrencySui('SUI');
        assert.equal(chain?.chainId, 'SUI');
        assert.equal(chain?.precision, expected);
    }
});

test('P1 skips SUI metadata without atomic deposit, including a request override', async t => {
    const { deps } = fixture(t, 1);
    const api = deps.publicClients!;
    const read = t.mock.fn(api.fetchKucoinCurrencySui!);
    api.fetchKucoinCurrencySui = read;
    const config = { ...exec.DEFAULT_KUCOIN_SUI_EXEC_CONFIG, returnSuiToCex: true };
    const plan = await exec.verify(1, { ...request, returnSuiToCex: false }, config, [], api);
    assert.equal(plan.depositPrecision, undefined);
    assert.deepEqual(read.mock.calls.map(call => call.arguments), [[currency]]);
});

test('P1 atomic deposit requires an enabled SUI chain even without precision metadata', async t => {
    const { deps, events } = fixture(t, 1);
    const api = deps.publicClients!;
    const chain = (await api.fetchKucoinCurrencySui!(currency))!;
    for (const sui of [null, { ...chain, isDepositEnabled: false }]) {
        api.fetchKucoinCurrencySui = async asset => asset === 'SUI' ? sui : chain;
        await assert.rejects(exec.executePath1({ ...request, returnSuiToCex: true }, deps), /sui_deposit_disabled/);
        await exec.verify(1, request, exec.DEFAULT_KUCOIN_SUI_EXEC_CONFIG, [], api);
    }
    assert.deepEqual(events, []);
});

for (const path of [1, 2] as const) {
    const run = path === 1 ? exec.executePath1 : exec.executePath2;
    const config = { ...exec.DEFAULT_KUCOIN_SUI_EXEC_CONFIG, minEdgeBps: 10 };

    test('P' + path + ' prices the credit, retains the swap quote and applies no production slippage floor', async t => {
        const { deps } = fixture(t, path);
        const api = deps.publicClients!;
        const token = KUCOIN_SUI_TARGETS.find(t => t.decimals === 8)!;
        const depositRequest = { ...request, symbol: token.symbol, target: token, returnSuiToCex: path === 1 };
        const chain = { ...(await api.fetchKucoinCurrencySui!(currency))!, contractAddress: token.coinType };
        api.fetchKucoinCurrencySui = async () => chain;
        // 5.125 at 3.94 covers the $20 trade and fees, but a credit of 5 does not.
        const coinOutRaw = toRawUnits(5.125, path === 1 ? SUI_TOKEN.decimals : token.decimals);
        api.fetchAftermathQuote = async () => ({ coinOutRaw, protocols: ['Cetus'] });
        api.fetchKucoinMidPrice = async () => 3.94;
        api.fetchKucoinOrderbook = async () => ({ asks: [[.01, 100000]], bids: [[3.94, 100000]] });
        Object.assign(api, withSuiReplenishMarket(api));
        if (path === 1) {
            const symbol = api.fetchKucoinSymbol!;
            api.fetchKucoinSymbol = async s => s === 'SUI-USDT' ? { ...suiMarket, baseIncrement: '0.001' } : symbol(s);
            api.fetchKucoinOrderbook = async s => s === 'SUI-USDT'
                ? { asks: [[3.95, 100]], bids: [[3.94, 100]] } : { asks: [[.01, 100000]], bids: [[.0099, 100000]] };
        }
        const verify = (allowLoss = false) => exec.verify(path, depositRequest, config, [], api, allowLoss);
        const full = await verify();
        assert.ok(full.edge >= config.minEdgeBps);
        assert.equal(full.extraBudgetBps, Math.min(300, Math.floor(full.edge * 0.7)));
        // Production applies no loss-test floor; each leg stays within the 150 bps hard leg cap.
        assert.ok(full.cexExtraBps <= 150 && full.dexSlippageBps <= 150);
        api.fetchKucoinCurrencySui = async () => ({ ...chain, precision: 0 });
        // Path 2 buys SUI back near 4.2 USDT, so the credit truncated to 5 no longer returns the SUI spent.
        Object.assign(api, withSuiReplenishMarket(api, path === 2 ? { suiAsk: 4.2 } : {}));
        await assert.rejects(verify(), /edge_or_slippage edgeBps=-/);
        const truncated = await verify(true);
        assert.ok(truncated.edge < 0);
        assert.equal(truncated.quote.coinOutRaw, coinOutRaw);
        if (path === 1) {
            const retained = await exec.verify(1, { ...depositRequest, returnSuiToCex: false }, config, [], api);
            assert.equal(retained.edge, ((5.125 - 0.0035) * 3.94 * 0.999 - 20) / 20 * 10000);
            assert.equal(full.edge, (5.125 * 3.94 * 0.999 - 0.0035 * 3.94 - 20) / 20 * 10000);
        }
    });

    test('P' + path + ' rejects zero expected credit before funding and zero actual credit after a valid swap', async t => {
        const { deps, kucoin, address, events, states, assertManual } = fixture(t, path, 1_000_000_000n);
        const api = deps.publicClients!;
        const chain = (await api.fetchKucoinCurrencySui!(currency))!;
        api.fetchKucoinCurrencySui = async () => ({ ...chain, precision: 0 });
        api.fetchKucoinMidPrice = async () => 24;
        api.fetchKucoinOrderbook = async () => ({ asks: [[.01, 100000]], bids: [[24, 100000]] });
        api.fetchAftermathQuote = async () => ({ coinOutRaw: 900_000_000n, protocols: ['Cetus'] });
        const atomic = { ...request, returnSuiToCex: true };
        await assert.rejects(run(atomic, deps), /deposit_amount_mismatch/);
        await assert.rejects(exec.verify(path, atomic, config, [], api, true), /deposit_amount_mismatch/);
        assert.deepEqual(events, []);
        assert.deepEqual(states(), []);

        api.fetchAftermathQuote = async () => ({ coinOutRaw: 1_000_000_000n, protocols: ['Cetus'] });
        const asset = path === 1 ? 'SUI' : currency;
        kucoin.getDepositAddress = async () => [{ currency: asset, address, chain: 'sui' }];
        kucoin.listDeposits = async () => ({ items: [{ currency: asset, address, amount: '0', status: 'SUCCESS', walletTxId: 'digest' }] });
        const result = await run(atomic, deps);
        assertManual(result);
        assert.equal(result.reason, 'deposit_amount_mismatch');
    });
}

test('P1 atomic SUI credit accepts full or floored credit and uses it for overlapping PnL', async t => {
    for (const amount of ['11.12345678', '11.12345677', '11.12345679', '11.123456789', '11.123456781']) {
        const { deps, kucoin, address, ledgerPath, assertManual } = fixture(t, 1, 11_123_456_789n);
        withSuiSell(deps);
        const fetchChain = deps.publicClients!.fetchKucoinCurrencySui!;
        deps.publicClients!.fetchKucoinCurrencySui = async asset => ({
            ...(await fetchChain(asset))!, precision: asset === 'SUI' ? 8 : 9
        });
        kucoin.getDepositAddress = async () => [{ currency: 'SUI', address, chain: 'sui' }];
        kucoin.listDeposits = async () => ({ items: [{ currency: 'SUI', address, amount, status: 'SUCCESS', walletTxId: 'digest' }] });
        exec.appendTransition({ ...request, tradeId: 'overlap', path: 2, corridorId: 'kucoin-sui', assetId: '0x2::other::TOKEN', state: 'planned', at: Date.now() }, ledgerPath);
        const result = await exec.executePath1({ ...request, returnSuiToCex: true }, deps);
        if (amount === '11.12345678' || amount === '11.123456789') {
            assert.equal(result.state, 'settled', result.detail);
            assert.equal(result.realizedUsd, (22.2 - 0.022) - (19.9 + 0.02) + (Number(raw(amount, 9)) - 11_100_000_000 - 2) * 2 / 1e9);
        } else {
            assertManual(result);
            assert.equal(result.reason, 'deposit_amount_mismatch');
        }
    }
});

test('P2 moves and sells full or 8-place credit and rejects under- and over-credit before moving', async t => {
    for (const amount of ['2200.12345678', '2200.12345677', '2200.12345679', '2200.123456789']) {
        const { deps, kucoin, order, address, events, assertManual } = fixture(t, 2, 2_200_123_456_789n);
        const chain = await deps.publicClients!.fetchKucoinCurrencySui!(currency);
        deps.publicClients!.fetchKucoinCurrencySui = async () => ({ ...chain!, precision: 8 });
        deps.publicClients = withSuiReplenishMarket(deps.publicClients!);
        kucoin.listDeposits = async () => ({ items: [{ currency, address, amount, status: 'SUCCESS', walletTxId: 'digest' }] });
        deps.publicClients!.fetchKucoinSymbol = async () => ({ enableTrading: true, feeCategory: 1, baseIncrement: '0.000000001' });
        deps.publicClients = withSuiReplenishMarket(deps.publicClients!);
        order.dealSize = amount;
        const move = t.mock.method(kucoin, 'innerTransfer');
        const place = t.mock.method(kucoin, 'placeOrder');
        const result = await exec.executePath2(request, deps);
        if (amount === '2200.12345678' || amount === '2200.123456789') {
            assert.equal(result.state, 'settled', result.detail);
            assert.equal(move.mock.calls[0].arguments[0].amount, amount);
            assert.equal(place.mock.calls[0].arguments[0].size, amount);
        } else {
            assertManual(result);
            assert.equal(result.reason, 'deposit_amount_mismatch');
            assert.deepEqual(events, ['simulate', 'simulate', 'swap', 'simulate', 'simulate', 'transfer']);
        }
    }
});

test('P2 production edge counts only sellable lots of the truncated credit', async t => {
    const { deps } = fixture(t, 2);
    const api = deps.publicClients!;
    const chain = await api.fetchKucoinCurrencySui!(currency);
    api.fetchKucoinCurrencySui = async () => ({ ...chain!, precision: 2 });
    api.fetchKucoinOrderbook = async () => ({ asks: [], bids: [[3.965, 100]] });
    Object.assign(api, withSuiReplenishMarket(api));
    const config = exec.DEFAULT_KUCOIN_SUI_EXEC_CONFIG;
    const verify = (output: number, baseIncrement: string) => exec.verify(2, request, config, [], withSuiReplenishMarket({
        ...api,
        fetchKucoinSymbol: async (s?: string) => s === 'SUI-USDT' ? api.fetchKucoinSymbol!(s) :
            { enableTrading: true, feeCategory: 1, baseIncrement },
        fetchAftermathQuote: async () => ({ coinOutRaw: toRawUnits(output, target.decimals), protocols: ['Cetus'] })
    }));

    // Selling the 5.12 credit covers $20 plus fees and gas. Selling only 5 grosses $19.70.
    assert.ok((await verify(5.129, '0.01')).edge >= config.minEdgeBps);
    await assert.rejects(verify(5.129, '1'), /edge_or_slippage edgeBps=-/);

    const profitable = await verify(6.129, '1');
    assert.ok(profitable.edge >= config.minEdgeBps);
    assert.equal(profitable.edge, (await verify(6, '1')).edge);
    assert.equal(profitable.quote.coinOutRaw, toRawUnits(6.129, target.decimals));
});

test('P2 rejects a truncated quote below one lot before funding even with loss opt-in', async t => {
    const { deps, events } = fixture(t, 2);
    const chain = await deps.publicClients!.fetchKucoinCurrencySui!(currency);
    deps.publicClients!.fetchKucoinCurrencySui = async () => ({ ...chain!, precision: 8 });
    deps.publicClients!.fetchKucoinSymbol = async () => ({ enableTrading: true, feeCategory: 1, baseIncrement: '2200.000000005' });
    deps.publicClients!.fetchAftermathQuote = async () => ({ coinOutRaw: 2_200_000_000_009n, protocols: ['Cetus'] });
    await assert.rejects(exec.executePath2(request, deps), /sell_size_below_lot/);
    await assert.rejects(exec.verify(2, request, exec.DEFAULT_KUCOIN_SUI_EXEC_CONFIG, [], deps.publicClients, true), /sell_size_below_lot/);
    assert.deepEqual(events, []);
});

test('Six-decimal credits retain raw equality for missing, invalid, equal and higher precision', () => {
    for (const precision of [undefined, -1, 2.5, 6, 8]) {
        const check = (amount: string) => validateDepositAmount(amount, 1_234_567n, 6, precision);
        assert.equal(check('1.234567').creditedRaw, 1_234_567n);
        for (const amount of ['1.234566', '1.234568', '1.2345671', 'bad']) {
            assert.throws(() => check(amount), /deposit_amount_mismatch/);
        }
    }
    assert.equal(validateDepositAmount('1', 1_234_567n, 6, 0).creditedRaw, 1_000_000n);
});

test('P2 rejects a one-unit credit mismatch and sub-unit precision before moving funds', async t => {
    for (const amount of ['2199.999999999', '2200.000000001', '2200.0000000001']) {
        const { deps, kucoin, address, events, assertManual } = fixture(t, 2);
        kucoin.listDeposits = async () => ({ items: [{ currency, address, amount, status: 'SUCCESS', walletTxId: 'digest' }] });
        const result = await exec.executePath2(request, deps);
        assertManual(result);
        assert.deepEqual(events, ['simulate', 'simulate', 'swap', 'simulate', 'simulate', 'transfer']);
    }
});

test('P2 moves exact credit from main to trade and waits for availability', async t => {
    for (const credited of [true, false]) {
        const { deps, kucoin, address, events, assertManual } = fixture(t, 2);
        const amount = '2200.000000000';
        const transfers: Transfer[] = [];
        kucoin.listDeposits = async () => ({ items: [{ currency, address, amount, status: 'SUCCESS', walletTxId: 'digest:2' }] });
        kucoin.innerTransfer = async x => { transfers.push(x); if (x.currency === 'SUI') events.push('xfer-sui'); return { orderId: 'move' }; };
        let checks = 0;
        const get = kucoin.getAccounts;
        kucoin.getAccounts = async asset => asset === currency
            ? [{ currency, type: 'trade', available: transfers.length && ++checks >= 2 && credited ? '2201' : '1' }] : get(asset);
        const place = kucoin.placeOrder;
        kucoin.placeOrder = async x => {
            if (x.side !== 'sell') return place(x);
            assert.equal(checks, 2);
            assert.equal(x.size, '2200');
            assert.equal(x.type, 'market');
            assert.equal(x.timeInForce, undefined);
            return place(x);
        };
        const result = await exec.executePath2(request, deps);
        assert.deepEqual(transfers.filter(x => x.currency !== 'SUI'), [{ clientOid: 'boundary-p2-in-tok', currency, from: 'main', to: 'trade', amount: '2200' }]);
        if (credited) assert.equal(result.state, 'settled');
        else {
            assertManual(result);
            assert.equal(result.reason, 'inner_transfer_not_credited');
            assert.ok(!events.includes('sell'));
        }
    }
});

test('P2 simulation below a lot aborts before signing', async t => {
    const { deps, events, states, assertAborted } = fixture(t, 2);
    deps.publicClients!.fetchAftermathQuote = async () => ({ coinOutRaw: 2_201_000_000_000n, protocols: ['Cetus'] });
    deps.publicClients!.fetchKucoinSymbol = async () => ({ enableTrading: true, feeCategory: 1, baseIncrement: '2201' });
    deps.publicClients = withSuiReplenishMarket(deps.publicClients!);
    const result = await exec.executePath2(request, deps);
    assertAborted(result);
    assert.equal(result.reason, 'swap_output_below_minimum');
    assert.deepEqual(events, ['simulate']);
    assert.ok(!states().includes('kucoin_sell_transfer_pending'));
});

const zeroFill = { dealSize: '0', dealFunds: '0', fee: '0' };

test('P1 rejects malformed placement IDs before polling a zero fill', async t => {
    for (const orderId of ['   ', 123]) {
        const { deps, kucoin, order, assertManual } = fixture(t, 1);
        kucoin.placeOrder = async () => ({ orderId: orderId as string });
        let polls = 0;
        kucoin.getOrder = async id => { polls++; return { ...order, ...zeroFill, id }; };
        assertManual(await exec.executePath1(request, deps));
        assert.equal(polls, 0);
    }
});

test('P2 rejects a reused partial sell even when its execution matches the expected lot quantity', async t => {
    for (const [priorSize, finalSize] of [['2301', undefined], [undefined, '2300']] as const) {
        const { deps, kucoin, order, events, assertManual } = fixture(t, 2);
        kucoin.getOrderByClientOid = async (_oid: string) => _oid.endsWith('-buy-sui') ? null : ({ ...order, ...zeroFill, isActive: true, size: priorSize });
        kucoin.getOrder = async () => ({ ...order, size: finalSize });
        const result = await exec.executePath2(request, deps);
        assertManual(result);
        assert.equal(result.reason, 'sell_fill_mismatch');
        assert.ok(!events.includes('sell'));
    }
});

test('P1 rejects a decreasing positive fill even within the original order size', async t => {
    const { deps, kucoin, order, assertManual } = fixture(t, 1);
    kucoin.getOrderByClientOid = async (_oid: string) => _oid.endsWith('-buy-sui') ? null : ({ ...order, isActive: true, size: '2000', dealSize: '1968.000000001' });
    const result = await exec.executePath1(request, deps);
    assertManual(result);
    assert.equal(result.reason, 'ioc_fill_mismatch');
});

for (const source of ['prior', 'active poll']) {
    test('P1 rejects a conflicting ' + source + ' identity before releasing a zero fill', async t => {
        for (const change of [{ id: 'other' }, { symbol: 'OTHER-USDT' }, { side: 'sell' }]) {
            const { deps, kucoin, order, assertManual } = fixture(t, 1);
            const terminal = { ...order, ...zeroFill };
            const earlier = { ...terminal, isActive: true, ...change };
            const polls = [terminal];
            if (source === 'prior') kucoin.getOrderByClientOid = async (_oid: string) => _oid.endsWith('-buy-sui') ? null : ({ ...earlier, size: order.dealSize });
            else polls.unshift(earlier);
            const loopOrder1 = kucoin.getOrder;
            kucoin.getOrder = async id => id.endsWith('-buy-sui') ? loopOrder1(id) : polls.shift()!;
            const result = await exec.executePath1(request, deps);
            assertManual(result);
            assert.equal(result.reason, 'ioc_metadata_mismatch');
        }
    });
}

test('P1 checks active poll sizes against a new submission or a reused order with size only on the final fill', async t => {
    for (const reused of [false, true]) for (const mismatch of [false, true]) {
        const { deps, kucoin, order, assertManual } = fixture(t, 1);
        let size = order.dealSize;
        const terminal = { ...order, ...zeroFill };
        if (reused) kucoin.getOrderByClientOid = async (_oid: string) => _oid.endsWith('-buy-sui') ? null : ({ id: order.id, isActive: true } as exec.Order);
        else kucoin.placeOrder = async x => { size = x.size!; return { orderId: order.id }; };
        let polls = 0;
        kucoin.getOrder = async () => {
            if (++polls === 1) {
                const reported = mismatch
                    ? decimal(raw(size, target.decimals) + 1n, target.decimals)
                    : size + (size.includes('.') ? '0' : '.0');
                return { isActive: true, size: reported } as exec.Order;
            }
            if (polls === 2) return { ...terminal, isActive: true };
            return reused ? { ...terminal, size } : terminal;
        };
        const result = await exec.executePath1(request, deps);
        if (mismatch) {
            assertManual(result);
            assert.equal(result.reason, 'order_size_mismatch');
        } else {
            assert.equal(result.state, 'aborted');
            assert.equal(result.reason, 'ioc_unfilled');
        }
    }
});

for (const path of [1, 2] as const) {
    const run = path === 1 ? exec.executePath1 : exec.executePath2;
    test('P' + path + ' checks earlier fills when only the terminal response supplies the original size', async t => {
        for (const source of ['lookup', 'active']) for (const scenario of ['overfill', 'malformed', 'valid']) {
            const { deps, kucoin, order, assertManual } = fixture(t, path);
            const size = order.dealSize;
            const over = decimal(raw(size, target.decimals) + 1n, target.decimals);
            const dealSize = scenario === 'overfill' ? over : scenario === 'malformed' ? '1e2' : size + '.000';
            const earlier = { ...order, isActive: true, dealSize };
            kucoin.getOrderByClientOid = async (_oid: string) => _oid.endsWith('-buy-sui') ? null : source === 'lookup' ? earlier : { ...earlier, dealSize: '1' };
            const polls: exec.Order[] = [{ ...order, size }];
            if (source === 'active') polls.unshift({ ...earlier, dealSize: '2' }, earlier);
            const loopOrder2 = kucoin.getOrder;
            kucoin.getOrder = async id => id.endsWith('-buy-sui') ? loopOrder2(id) : polls.shift()!;
            const result = await run(request, deps);
            if (scenario === 'valid') assert.equal(result.state, 'settled');
            else {
                assertManual(result);
                if (scenario === 'overfill') assert.equal(result.reason, 'order_size_exceeded');
            }
        }
    });

    test('P' + path + ' rejects an active overfill on a new order before a positive terminal fill', async t => {
        const { deps, kucoin, order, assertManual } = fixture(t, path);
        const polls: exec.Order[] = [order];
        kucoin.placeOrder = async x => {
            const dealSize = decimal(raw(x.size!, target.decimals) + 1n, target.decimals);
            polls.unshift({ ...order, isActive: true, dealSize });
            return { orderId: order.id };
        };
        const loopOrder3 = kucoin.getOrder;
        kucoin.getOrder = async id => id.endsWith('-buy-sui') ? loopOrder3(id) : polls.shift()!;
        const result = await run(request, deps);
        assertManual(result);
        assert.equal(result.reason, 'order_size_exceeded');
    });

    test('P' + path + ' never substitutes an active poll size for the missing original or ignores a conflicting poll', async t => {
        for (const conflict of [false, true]) {
            const { deps, kucoin, order, assertManual } = fixture(t, path);
            const active = { ...order, isActive: true, ...zeroFill };
            kucoin.getOrderByClientOid = async (_oid: string) => _oid.endsWith('-buy-sui') ? null : active;
            const polls: exec.Order[] = [
                { ...active, size: conflict ? '1' : order.dealSize },
                { ...active, size: order.dealSize },
                { ...order, size: conflict ? order.dealSize : undefined }
            ];
            const loopOrder4 = kucoin.getOrder;
            kucoin.getOrder = async id => id.endsWith('-buy-sui') ? loopOrder4(id) : polls.shift()!;
            const result = await run(request, deps);
            assertManual(result);
            assert.equal(result.reason, conflict ? 'order_size_mismatch' : 'order_size_missing');
        }
    });

    test('P' + path + ' rejects a zero original size from lookup, terminal fill or both', async t => {
        for (const [priorSize, fillSize] of [['0', undefined], [undefined, '0.000'], ['0.00', '0']] as const) {
            const { deps, kucoin, order, assertManual } = fixture(t, path);
            const terminal = { ...order, ...zeroFill };
            kucoin.getOrderByClientOid = async (_oid: string) => _oid.endsWith('-buy-sui') ? null : ({ ...terminal, size: priorSize });
            (() => { const loopOrder5 = kucoin.getOrder; kucoin.getOrder = async id => id.endsWith('-buy-sui') ? loopOrder5(id) : ({ ...terminal, size: fillSize }); })()
            const result = await run(request, deps);
            assertManual(result);
            assert.equal(result.reason, 'order_size_invalid');
        }
    });

    test('P' + path + ' checks the original size across lookup and terminal fill in raw units', async t => {
        const size = path === 1 ? '1968' : '2200';
        const smaller = decimal(raw(size, target.decimals) - 1n, target.decimals);
        for (const [priorSize, fillSize, error] of [
            [undefined, size, null],
            [undefined, smaller, 'order_size_exceeded'],
            [undefined, undefined, 'order_size_missing'],
            [size, size + '.000', null],
            [size, size + '.000000001', 'order_size_mismatch']
        ] as const) {
            const { deps, kucoin, order, events, assertManual } = fixture(t, path);
            kucoin.getOrderByClientOid = async (_oid: string) => _oid.endsWith('-buy-sui') ? null : ({ ...order, size: priorSize });
            (() => { const loopOrder6 = kucoin.getOrder; kucoin.getOrder = async id => id.endsWith('-buy-sui') ? loopOrder6(id) : ({ ...order, size: fillSize }); })()
            const result = await run(request, deps);
            if (error) {
                assertManual(result);
                assert.equal(result.reason, error);
            } else assert.equal(result.state, 'settled');
            assert.ok(!events.includes(order.side));
        }
    });

    test('P' + path + ' rejects overfills on new and reused orders', async t => {
        for (const prior of [false, true]) {
            const { deps, kucoin, order, events, assertManual } = fixture(t, path);
            const d = target.decimals;
            let size = decimal(raw(order.dealSize, d) - 1n, d);
            if (prior) kucoin.getOrderByClientOid = async (_oid: string) => _oid.endsWith('-buy-sui') ? null : ({ ...order, size });
            else kucoin.placeOrder = async x => {
                size = x.size!;
                return { orderId: order.id };
            };
            kucoin.getOrder = async () => ({ ...order, dealSize: decimal(raw(size, d) + 1n, d) });
            const result = await run(request, deps);
            assertManual(result);
            assert.equal(result.reason, 'order_size_exceeded');
            if (path === 1) assert.deepEqual(events, []);
        }
    });

    test('P' + path + ' requires decimal fee strings on filled orders', async t => {
        for (const fee of [null, '', '   ', 0, false, '0x10']) {
            const { deps, kucoin, order, events, assertManual } = fixture(t, path);
            kucoin.getOrder = async () => ({ ...order, fee: fee as string });
            const result = await run(request, deps);
            assertManual(result);
            assert.equal(result.reason, 'invalid_order_fee');
            if (path === 1) assert.deepEqual(events, ['buy']);
        }
    });

    test('P' + path + ' requires decimal dealFunds strings on filled orders', async t => {
        for (const dealFunds of ['0x10', '1e1', 10]) {
            const { deps, kucoin, order, assertManual } = fixture(t, path);
            kucoin.getOrder = async () => ({ ...order, dealFunds: dealFunds as string });
            assertManual(await run(request, deps));
        }
    });
}
