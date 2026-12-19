import * as plugin from '../../strategies/solana-cross-dex-usdc-base/index.ts';
import { USDC, SOL } from './tokens.ts';
import { positive } from './netProfit.ts';
import { discoverPools, quoteJupiter, same, simulateConstantProductSwap, simulateConcentratedSwap, type Pool } from './venues.ts';
import type { SolanaPairConfig, SolanaScanCycleReport, SolanaVenueStatus, SolanaVenueQuote as Quote, SolanaToken } from './types.ts';
interface Options {
  minTvlUsd?: number;
  tradeSizes?: number[];
  includeJupiter?: boolean;
  txFeeSol?: number;
  slippageBufferBps?: number;
  pairs?: SolanaPairConfig[];
}

export async function scanSolana({ minTvlUsd = 10000, tradeSizes = plugin.tradeSizes, includeJupiter = true, txFeeSol = 0.000055, slippageBufferBps = 5, pairs = plugin.pairs }: Options = {}): Promise<SolanaScanCycleReport> {
  const start = Date.now();
  const venues: SolanaVenueStatus[] = (['Raydium', 'Orca', 'Meteora', 'Jupiter'] as const).filter(v => includeJupiter || v !== 'Jupiter').map(venue => ({ venue, status: 'ok', errors: 0, poolsLoaded: 0, quotesSucceeded: 0 }));
  const report: SolanaScanCycleReport = {
    timestamp: new Date(start).toISOString(), durationMs: 0, minTvlUsd: Math.max(1000, minTvlUsd), poolsFetched: 0, pathsEvaluated: 0, positiveCount: 0, bestSpreadBps: null, bestNetProfitBps: null, venueStatus: venues, skippedPools: [], errors: [], evaluations: []
  };
  const { errors } = report;
  const skipped = new Set<string>();
  const targets: SolanaToken[] = [];
  for (const p of pairs) {
    if (!same(p.baseAsset, USDC) || !same(p.target, p.target) || same(p.target, USDC))
      errors.push('invalid pair');
    else
      targets.push(p.target);
  }
  const pools: Pool[] = [];
  const tasks = (targets.some(t => same(t, SOL)) ? targets : [SOL, ...targets]).flatMap(target => venues.slice(0, 3).map(s => async () => {
    const found = await discoverPools({ baseAsset: USDC, target }, s, minTvlUsd, errors);
    if (!found.length)
      skipped.add(s.venue + ' ' + target.canonicalId);
    pools.push(...found);
  }));
  for (let i = 0; i < tasks.length; i += 4)
    await Promise.all(tasks.slice(i, i + 4).map(run => run()));
  report.poolsFetched = pools.length;
  const prices = pools.flatMap(p => same(p.tokenA, SOL) ? [p.price] : same(p.tokenB, SOL) ? [1 / p.price] : []).filter(positive).sort((a, b) => a - b);
  const solPriceInUsdc = prices[Math.floor(prices.length / 2)];
  if (!solPriceInUsdc)
    errors.push('missing verified SOL price');
  else
    report.solPriceInUsdc = solPriceInUsdc;
  async function quote(s: SolanaVenueStatus, a: SolanaToken, b: SolanaToken, n: number) {
    if (s.venue === 'Jupiter')
      return quoteJupiter(a, b, n, s, errors);
    let best: Quote | undefined;
    for (const p of pools) {
      if (p.venue !== s.venue || !(same(p.tokenA, b) || same(p.tokenB, b)))
        continue;
      const q = (p.concentrated ? simulateConcentratedSwap : simulateConstantProductSwap)(p, a, n);
      if (q && same(q.tokenOut, b) && (!best || q.amountOut > best.amountOut))
        best = q;
    }
    if (best)
      s.quotesSucceeded++;
    else
      skipped.add(s.venue + ' ' + a.canonicalId + ' -> ' + b.canonicalId);
    return best;
  }
  if (solPriceInUsdc)
    for (const target of targets) {
      const available = same(target, SOL) ? venues : venues.slice(0, 3);
      for (const size of tradeSizes) {
        if (!positive(size)) {
          errors.push('invalid size');
          continue;
        }
        for (const buy of available) {
          const first = await quote(buy, USDC, target, size);
          if (!first)
            continue;
          for (const sell of available) {
            if (buy === sell)
              continue;
            const leg2 = await quote(sell, target, USDC, first.amountOut);
            if (!leg2)
              continue;
            // Discard sub-unit dust when the aggregator requires integer input.
            const leg1 = sell.venue === 'Jupiter' ? { ...first, amountOut: leg2.amountIn } : first;
            const ev = plugin.evaluate({ leg1, leg2, txFeeSol, solPriceInUsdc, slippageBufferBps });
            report.evaluations.push({ ...ev, strategyId: plugin.id });
            report.pathsEvaluated++;
            const d = ev.breakdown;
            if (!d) {
              errors.push(...ev.reasons);
              continue;
            }
            if (d.profitable)
              report.positiveCount++;
            if (d.grossSpreadBps !== null)
              report.bestSpreadBps = Math.max(report.bestSpreadBps ?? -Infinity, d.grossSpreadBps);
            report.bestNetProfitBps = Math.max(report.bestNetProfitBps ?? -Infinity, d.netProfitBps);
          }
        }
      }
    }
  report.skippedPools = [...skipped];
  report.durationMs = Date.now() - start;
  return report;
}
