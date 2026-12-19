import test from 'node:test';
import assert from 'node:assert/strict';
import { safeStringify } from '../src/rules/ironRules.ts';
import { SOL, USDC, SOLANA_USDC_PAIRS } from '../src/scanners/solana/tokens.ts';
import { scanSolana } from '../src/scanners/solana/scanner.ts';
import { quoteJupiter, discoverPools, filterValidSolanaPools, same, simulateConstantProductSwap } from '../src/scanners/solana/venues.ts';
import { getStrategyPluginById, getSolanaStrategyPlugins } from '../src/strategies/registry.ts';
import { validateStrategyModule } from '../src/strategies/contract.ts';
const [plugin] = getSolanaStrategyPlugins();
const leg1 = {
  venue: 'Raydium' as const, tokenIn: USDC, tokenOut: SOL, amountIn: 20, amountOut: 0.199, feeBps: 25, spotRate: 0.01
};
const leg2 = {
  venue: 'Orca' as const, tokenIn: SOL, tokenOut: USDC, amountIn: 0.199, amountOut: 20.1, feeBps: 4, spotRate: 102
};
const input = { leg1, leg2, txFeeSol: 0.000055, solPriceInUsdc: 100 };

test('Solana strategy and verified identities', () => {
  assert.equal(getStrategyPluginById(plugin.id), plugin);
  assert.deepEqual(validateStrategyModule(plugin, plugin.id).errors, []);
  assert.ok(plugin.buildPlan(input).readOnly);
  for (const { target } of SOLANA_USDC_PAIRS)
    assert.ok(same(target, target));
  for (const tokenIn of [{ ...SOL, canonicalId: '' }, { ...SOL, canonicalId: '0'.repeat(44) }, { ...SOL, decimals: 6 }, { ...SOL, canonicalId: USDC.canonicalId }]) {
    assert.ok(!plugin.evaluate({ ...input, leg2: { ...leg2, tokenIn } }).breakdown);
  }
});

test('Solana net returns include gas and buffer once', () => {
  const d = plugin.evaluate(input).breakdown!;
  assert.ok(Math.abs(d.grossSpreadBps! - 200) < 1e-9);
  assert.equal(d.venueAFeeBase, 0.05);
  assert.ok(Math.abs(d.venueBFeeBase - 0.0081192) < 1e-10);
  assert.ok(Math.abs(d.txFeeBase - 0.0055) < 1e-10);
  assert.equal(d.slippageBufferBase, 0.01);
  assert.ok(Math.abs(d.netProfitBase - 0.0845) < 1e-10);
  assert.equal(d.approvalGate, 'auto_execute');
  assert.equal(plugin.evaluate({ ...input, leg1: { ...leg1, amountIn: 21 } }).breakdown?.approvalGate, 'requires_user_confirmation');
  assert.ok(!plugin.evaluate({ ...input, leg2: { ...leg2, venue: 'Raydium' } }).breakdown);
});

test('pool floor, depth and flags', () => {
  const p = {
    concentrated: true, venue: 'Orca' as const, tokenA: SOL, tokenB: USDC, reserveA: 100, reserveB: 10000, feeBps: 4, price: 100, tvlUsd: 1000
  };
  assert.deepEqual(filterValidSolanaPools([p, { ...p, volume24hUsd: 0 }, { ...p, paused: true }, { ...p, blacklisted: true }, { ...p, reserveB: 0 }, { ...p, tvlUsd: 999 }], 0), [p]);
  assert.equal(simulateConstantProductSwap(p, SOL, 100), undefined);
});
for (const status of [200, 401, 403, 429, 503, 400])
  test('mock Solana cycle ' + status, async (t) => {
    const a = { address: SOL.canonicalId, decimals: 9 }, b = { address: USDC.canonicalId, decimals: 6 };
    let calls = 0;
    t.mock.method(globalThis, 'fetch', async (url: string) => {
      const u = new URL(url);
      const response = (r: object) => Response.json(r);
      const wrong = { ...a, address: USDC.canonicalId };
      if (u.hostname.includes('raydium')) {
        const p = {
          type: 'Standard', mintA: a, mintB: b, tvl: 200000, price: 100, mintAmountA: 1000, mintAmountB: 100000, feeRate: 0.0025
        };
        return response({ data: { data: [p, { ...p, mintA: wrong }] } });
      }
      if (u.hostname.includes('orca')) {
        const p = {
          tokenA: a, tokenB: b, tvlUsdc: 200000, price: 101, liquidity: '1', tokenBalanceA: '1000000000000', tokenBalanceB: '100000000000', feeRate: 400
        };
        return response({ data: [p, { ...p, tokenA: wrong }] });
      }
      if (u.hostname.includes('meteora')) {
        const p = {
          token_x: a, token_y: b, tvl: 200000, current_price: 102, token_x_amount: 1000, token_y_amount: 100000, pool_config: { base_fee_pct: 0.1 }, dynamic_fee_percentage: 0.01
        };
        return response({ data: [p, { ...p, token_x: { ...a, decimals: 6 } }] });
      }
      calls++;
      if (status !== 200 && status !== 400)
        return new Response(null, { status });
      const inputMint = u.searchParams.get('inputMint');
      return response({
        inputMint: status === 400 ? 'bad' : inputMint, outputMint: u.searchParams.get('outputMint'), inAmount: u.searchParams.get('amount'), outAmount: inputMint === a.address ? '10000000' : '100000000', priceImpactPct: '0.001'
      });
    });
    const r = await scanSolana({ pairs: [SOLANA_USDC_PAIRS[0]], tradeSizes: [10] });
    assert.equal(r.poolsFetched, 3);
    assert.equal(r.solPriceInUsdc, 101);
    assert.equal(r.pathsEvaluated, status === 200 ? 12 : 6);
    assert.equal(calls, status === 200 ? 4 : 1);
    assert.equal(r.venueStatus[3].status, status === 200 ? 'ok' : [401, 403].includes(status) ? 'auth_required' : 'degraded');
    assert.equal(r.errors.length, status === 200 ? 3 : 4);
    const line = safeStringify({ ...r, privateKey: 'hidden', note: 'a\nb' });
    assert.doesNotMatch(line, /hidden|\n/);
    assert.equal(JSON.parse(line).pathsEvaluated, r.pathsEvaluated);
  });

test('Meteora skips unrelated mints and inactive pools but rejects matching mint with wrong decimals', async t => {
  const p = {
    token_x: { address: SOL.canonicalId, decimals: 9 },
    token_y: { address: USDC.canonicalId, decimals: 6 },
    tvl: 200000, current_price: 102, token_x_amount: 1000, token_y_amount: 100000,
    volume: { '24h': '1000' }, base_fee_percentage: 0.1
  };
  const rows = [p, { ...p, token_x: { address: SOLANA_USDC_PAIRS[1].target.canonicalId, decimals: 9 } },
    { ...p, volume: { '24h': '0' } }, { ...p, volume: { '24h': '999' } }];
  t.mock.method(globalThis, 'fetch', async () => Response.json({ data: rows }));
  const status = { venue: 'Meteora', status: 'ok', errors: 0, poolsLoaded: 0, quotesSucceeded: 0 } as const;
  const errors: string[] = [];
  assert.deepEqual((await discoverPools(SOLANA_USDC_PAIRS[0], status, 10000, errors)).map(pool => pool.volume24hUsd), [1000]);
  assert.equal(errors.length, 0);
  rows.splice(0, rows.length, { ...p, token_x: { ...p.token_x, decimals: 6 } });
  assert.deepEqual(await discoverPools(SOLANA_USDC_PAIRS[0], status, 10000, errors), []);
  assert.equal(errors.length, 1);
});

for (const type of ['Concentrated', 'Standard'])
  test('Raydium ' + type + ' selects the correct spot rate', async t => {
    const a = { address: SOL.canonicalId, decimals: 9 };
    const b = { address: USDC.canonicalId, decimals: 6 };
    t.mock.method(globalThis, 'fetch', async (url: string) => {
      if (url.includes('raydium'))
        return Response.json({ data: { data: [{ type, mintA: a, mintB: b, tvl: 200000,
          price: 100, mintAmountA: 1000, mintAmountB: 80000, feeRate: 0.0025 }] } });
      if (url.includes('orca'))
        return Response.json({ data: [{ tokenA: a, tokenB: b, tvlUsdc: 200000, price: 102,
          liquidity: '1', tokenBalanceA: '1000000000000', tokenBalanceB: '100000000000', feeRate: 400 }] });
      return Response.json({ data: [] });
    });
    const report = await scanSolana({ includeJupiter: false, pairs: [SOLANA_USDC_PAIRS[0]], tradeSizes: [10] });
    const rate = type === 'Concentrated' ? 100 : 80;
    assert.ok(Math.abs(report.bestSpreadBps! - (102 / rate - 1) * 10000) < 1e-8);
  });

test('Jupiter selects the host and keeps credentials out of failures', async t => {
  const original = process.env.JUPITER_API_KEY;
  t.after(() => {
    if (original === undefined) delete process.env.JUPITER_API_KEY;
    else process.env.JUPITER_API_KEY = original;
  });
  const requests: [string, string | null][] = [];
  t.mock.method(globalThis, 'fetch', async (url: string, init: RequestInit) => {
    const header = new Headers(init.headers).get('x-api-key');
    requests.push([new URL(url).hostname, header]);
    throw Error(String(header));
  });
  const errors: string[] = [];
  for (const value of ['  ', 'test-only']) {
    process.env.JUPITER_API_KEY = value;
    await quoteJupiter(USDC, SOL, 10, {
      venue: 'Jupiter', status: 'ok', errors: 0, poolsLoaded: 0, quotesSucceeded: 0
    }, errors);
  }
  assert.deepEqual(requests, [['lite-api.jup.ag', null], ['api.jup.ag', 'test-only']]);
  assert.doesNotMatch(JSON.stringify(errors), /test-only/);
});
