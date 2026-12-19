import { scan } from "../src/scanners/sui/scanner.ts";
import test from 'node:test';
import assert from 'node:assert/strict';
import { safeStringify, verifyTokenIdentity } from '../src/rules/ironRules.ts';
import { SUI, USDC, suiPairs, pairs } from '../src/scanners/sui/ptbSpec.ts';
import { evaluateRoundTripArbitrage } from '../src/scanners/sui/netProfit.ts';
import { simulateClmmSwap, sqrtPriceX64ToPrice } from '../src/scanners/sui/graphql.ts';
import { discover, hasLocalPool, filterValidPools, simulateOrderbookSwap, quote } from '../src/scanners/sui/venues.ts';
function route(size = 20) {
    return { leg1: { venue: 'a', tokenIn: USDC, tokenOut: SUI, amountIn: size, amountOut: 10, feeBps: 10, spotRate: .51 },
        leg2: { venue: 'b', tokenIn: SUI, tokenOut: USDC, amountIn: 10, amountOut: 21, feeBps: 20, spotRate: 2.2 },
        gasCostSui: .01, suiPriceInBase: 2, flashLoanBps: 10 };
}
test('net quote deducts only external costs and reconciles to gross', () => {
    const b = evaluateRoundTripArbitrage(route()).breakdown!;
    assert.ok(b.profitable);
    assert.ok(Math.abs(b.netProfitBase - .95) < 1e-10);
    assert.ok(Math.abs(b.totalCostBase! - b.venueAFeeBase! - b.venueBFeeBase! - b.priceImpactBase! - .05) < 1e-10);
    assert.equal(b.approvalGate, 'auto_execute');
});
test('gas eliminates spread', () => assert.equal(evaluateRoundTripArbitrage({ ...route(), gasCostSui: 1 }).breakdown?.profitable, false));
test('large tier requires confirmation', () => assert.equal(evaluateRoundTripArbitrage(route(100)).breakdown?.approvalGate, 'requires_user_confirmation'));
test('all configured identities valid', () => {
    for (const p of pairs)
        assert.ok(verifyTokenIdentity('sui', p.target, p.target).ok);
});
test('reject wrong type on return and wrong decimals on intermediate', () => {
    const r = route();
    r.leg2.tokenOut = pairs[1].target;
    r.leg2.tokenIn = { ...SUI, decimals: 6 };
    const e = evaluateRoundTripArbitrage(r);
    assert.equal(e.breakdown, undefined);
    assert.deepEqual(e.reasons, ['canonical_id_mismatch', 'decimals_mismatch']);
});
test('pool quality and hard floor', () => {
    const cetus = { pure_tvl_in_usd: '1200', tvl_in_usd: '500' }, turbos = { liquidity_usd: '1050', tvl: '500' };
    assert.deepEqual(filterValidPools([cetus, turbos]), [cetus, turbos]);
    assert.deepEqual(filterValidPools([cetus, turbos], 1100), [cetus]);
    const good = { tvl: 1000 };
    const rows = [good, { tvl: 99 }, { tvl: 100 }, { ...good, closed: true }, { ...good, is_pause: true }, { ...good, updatedAt: 0 }];
    assert.deepEqual(filterValidPools(rows), [good]);
    assert.deepEqual(filterValidPools(rows, 0), [good, { tvl: 100 }]);
});
const swap = { sqrtPriceX64: 1n << 64n, liquidity: 1000n, feePpm: 0, amountInRaw: 100n, decimalsA: 9, decimalsB: 6, a2b: true };
test('Q64 decimal adjustment', () => assert.equal(sqrtPriceX64ToPrice(swap.sqrtPriceX64 * 2n, 9, 6), 4000));
test('active liquidity and fee in both directions', () => {
    for (const a2b of [true, false]) {
        assert.equal(simulateClmmSwap({ ...swap, a2b }), 90n);
        assert.equal(simulateClmmSwap({ ...swap, a2b, feePpm: 100000 }), 82n);
    }
});
test('empty and excessive impact rejected', () => {
    for (const liquidity of [0n, 100n])
        assert.throws(() => simulateClmmSwap({ ...swap, liquidity }));
});
test('asks and bids walk several levels', () => {
    assert.equal(simulateOrderbookSwap({ levels: [[2, 1], [4, 2]], side: 'buy', amountIn: 6 }), 1.998);
    assert.equal(simulateOrderbookSwap({ levels: [[4, 1], [2, 2]], side: 'sell', amountIn: 2, takerFeeBps: 0 }), 6);
    assert.throws(() => simulateOrderbookSwap({ levels: [[2, 1]], side: 'buy', amountIn: 3 }));
});
test('redacted single-line report', () => {
    const line = safeStringify({ evaluations: [evaluateRoundTripArbitrage(route())], privateKey: 'sensitive', raw: 3n });
    assert.ok(!line.includes('sensitive') && !line.includes('\n'));
    assert.equal(JSON.parse(line).raw, '3');
});
test('Aftermath parses bigint suffix and verifies return coin', async (t) => {
    const response = { coinIn: { type: USDC.coinType, amount: '10000000n' }, coinOut: { type: SUI.coinType, amount: '606498n' } };
    t.mock.method(globalThis, 'fetch', async () => Response.json(response));
    assert.equal((await quote('Aftermath', undefined, USDC, SUI, true, 10)).amountOut, .000606498);
    response.coinOut.type = USDC.coinType;
    await assert.rejects(quote('Aftermath', undefined, USDC, SUI, true, 10));
});

test('discovery requests only configured pairs in descending TVL order', async t => {
    const pool = (id: string, liquidity_usd: string, coin_type_a = SUI.coinType) =>
        ({ id, liquidity_usd, coin_type_a, coin_type_b: USDC.coinType });
    const rows = [pool('0xa', '2000'), pool('0xb', '30000', '0x3::sui::SUI'), pool('0xc', '10000')];
    let query = '';
    t.mock.method(globalThis, 'fetch', async (_url: string, init: RequestInit) => {
        if (!init.body)
            return Response.json({ rows });
        query = JSON.parse(String(init.body)).query;
        return Response.json({ data: {} });
    });
    await discover('Turbos', 1000);
    assert.deepEqual(query.match(/0x[0-9a-f]+/g), ['0xc', '0xa']);
});

test('SUI pairs and USDT approval boundary', () => {
    assert.deepEqual(suiPairs.map(p => p.target.symbol + '/' + p.baseAsset.symbol),
        ['DEEP/SUI', 'WAL/SUI', 'CETUS/SUI', 'USDC/SUI']);
    const r = route(10);
    r.suiPriceInBase = 1;
    r.leg1.tokenIn = r.leg2.tokenOut = SUI;
    r.leg1.tokenOut = r.leg2.tokenIn = USDC;
    assert.deepEqual(evaluateRoundTripArbitrage(r).reasons, ['missing_usdt_per_base']);
    const evaluate = (usdtPerBase: number) => evaluateRoundTripArbitrage({ ...r, usdtPerBase }).breakdown!;
    assert.equal(evaluate(2).approvalGate, 'auto_execute');
    const b = evaluate(3);
    assert.equal(b.gasCostBase, r.gasCostSui);
    assert.equal(b.startingUsdt, 30);
    assert.equal(b.netProfitUsdt, b.netProfitBase * 3);
    assert.equal(b.approvalGate, 'requires_user_confirmation');
});

test('DeepBook SUI_USDC uses bids to buy USDC and asks to sell it', async t => {
    t.mock.method(globalThis, 'fetch', async (url: string) => Response.json(String(url).includes('get_pools')
        ? [{ pool_name: 'SUI_USDC', base_asset_id: SUI.coinType, quote_asset_id: USDC.coinType }]
        : { bids: [[2, 100]], asks: [[4, 100]] }));
    const local = await discover('DeepBook', 1000, [...pairs, ...suiPairs]);
    assert.equal(local.size, 2);
    assert.ok(hasLocalPool("DeepBook", local, SUI, USDC));
    assert.equal((await quote('DeepBook', local, SUI, USDC, true, 1)).amountOut, 1.998);
    assert.equal((await quote('DeepBook', local, SUI, USDC, false, 4)).amountOut, .999);
});

test('scan separates absent pools from discovery and quote failures', async t => {
    assert.ok(hasLocalPool('Aftermath', undefined, USDC, SUI));
    assert.ok(hasLocalPool('Cetus Router', undefined, USDC, SUI));
    assert.equal(hasLocalPool('Cetus', new Map(), USDC, SUI), false);
    t.mock.method(globalThis, 'fetch', async (url: string) => {
        if (String(url).includes('get_pools'))
            return Response.json([]);
        throw Error('transport offline');
    });
    const report = await scan(1000, 'usdc');
    assert.deepEqual(report.skippedPools, ['DeepBook USDC/SUI']);
    assert.ok(!report.errors.some(e => e.includes('No verified active pool')));
    const cetus = report.errors.filter(e => /^Cetus (?!Router)/.test(e));
    assert.equal(cetus.length, 1);
    assert.match(cetus[0]!, /discovery .*transport offline/);
    assert.ok(report.errors.some(e => /Aftermath .*transport offline/.test(e)));
});
