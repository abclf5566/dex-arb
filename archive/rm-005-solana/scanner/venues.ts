const minVolume24hUsd = 1000;
import type { SolanaToken as Token, SolanaVenueStatus as Status, SolanaVenueQuote as Quote, SolanaPairConfig } from './types.ts';
import { isValidCanonicalId, verifyTokenIdentity } from '../../rules/ironRules.ts';
import { positive, validFee } from './netProfit.ts';
export const same = (a: Token, b: Token) => verifyTokenIdentity('solana', a, b).ok;

export interface Pool {
  venue: Exclude<Quote['venue'], 'Jupiter'>;
  concentrated: boolean;
  volume24hUsd?: number;
  poolId?: string;
  tokenA: Token;
  tokenB: Token;
  reserveA: number;
  reserveB: number;
  tvlUsd: number;
  feeBps: number;
  price: number;
  paused?: boolean;
  blacklisted?: boolean;
}

export function filterValidSolanaPools(pools: Pool[], minTvlUsd = 10000) {
  return pools.filter(p => (p.volume24hUsd === undefined || Number.isFinite(p.volume24hUsd) && p.volume24hUsd >= minVolume24hUsd) && !p.paused && !p.blacklisted && positive(p.tvlUsd) && p.tvlUsd >= Math.max(1000, minTvlUsd) && positive(p.reserveA) && positive(p.reserveB) && positive(p.price) && validFee(p.feeBps) && same(p.tokenA, p.tokenA) && same(p.tokenB, p.tokenB) && !same(p.tokenA, p.tokenB));
}
function simulate(p: Pool, tokenIn: Token, amountIn: number, concentrated: boolean): Quote | undefined {
  if (!filterValidSolanaPools([p], 1000).length || !positive(amountIn))
    return;
  const forward = same(tokenIn, p.tokenA);
  if (!forward && !same(tokenIn, p.tokenB))
    return;
  const [x, y, tokenOut] = forward ? [p.reserveA, p.reserveB, p.tokenB] as const : [p.reserveB, p.reserveA, p.tokenA] as const;
  const spotRate = concentrated ? (forward ? p.price : 1 / p.price) : y / x;
  const net = amountIn * (1 - p.feeBps / 10000);
  const depth = Math.min(x, y / spotRate);
  const impact = net / (depth + net);
  const amountOut = net * spotRate * (1 - impact);
  if (!positive(amountOut) || impact > 0.2)
    return;
  return {
    venue: p.venue, poolId: p.poolId, tokenIn, tokenOut, amountIn, amountOut, feeBps: p.feeBps, spotRate, priceImpactBps: impact * 10000, tvlUsd: p.tvlUsd
  };
}
export const simulateConstantProductSwap = (p: Pool, t: Token, n: number) => simulate(p, t, n, false);
export const simulateConcentratedSwap = (p: Pool, t: Token, n: number) => simulate(p, t, n, true);
type Row = Record<string, unknown>;
function row(value: unknown): Row {
  if (!value || typeof value !== 'object' || Array.isArray(value))
    throw Error('invalid response');
  return value as Row;
}
function num(v: unknown) {
  return typeof v === 'number' || typeof v === 'string' && v.trim() ? Number(v) : NaN;
}
function token(v: unknown): Token {
  const t = row(v);
  return { symbol: '', canonicalId: (t.address ?? t.mint) as string, decimals: t.decimals as number };
}
function failure(s: Status, errors: string[], message: string) {
  s.errors++;
  if (s.status !== 'auth_required')
    s.status = 'degraded';
  errors.push(s.venue + ' ' + message);
}
async function request(url: string, s: Status, errors: string[], headers?: HeadersInit) {
  try {
    delete s.lastHttpStatus;
    const r = await fetch(url, { signal: AbortSignal.timeout(10000), headers, redirect: headers ? 'error' : 'follow' });
    s.lastHttpStatus = r.status;
    if (!r.ok) {
      if ([401, 403].includes(r.status))
        s.status = 'auth_required';
      throw Error('HTTP ' + r.status);
    }
    return row(await r.json());
  }
  catch {
    failure(s, errors, s.lastHttpStatus && s.lastHttpStatus >= 400 ? 'HTTP ' + s.lastHttpStatus : 'request or JSON failure');
  }
}

export async function discoverPools({ baseAsset: a, target: b }: SolanaPairConfig, s: Status, min: number, errors: string[]): Promise<Pool[]> {
  const venue = s.venue;
  if (venue === 'Jupiter')
    return [];
  const ray = venue === 'Raydium', orca = venue === 'Orca';
  const url = ray ? `https://api-v3.raydium.io/pools/info/mint?mint1=${a.canonicalId}&mint2=${b.canonicalId}&poolType=all&poolSortField=liquidity&sortType=desc&pageSize=10&page=1` : orca ? `https://api.orca.so/v2/solana/pools?tokensBothOf=${a.canonicalId},${b.canonicalId}&size=10` : `https://dlmm.datapi.meteora.ag/pools?query=${encodeURIComponent(b.symbol + '-' + a.symbol)}&page=1&page_size=15&sort_by=tvl:desc`;
  const data = await request(url, s, errors);
  if (!data)
    return [];
  const rows = ray ? (data.data as Row)?.data : data.data ?? data.pools;
  if (!Array.isArray(rows)) {
    failure(s, errors, 'invalid pool list');
    return [];
  }
  const pools: Pool[] = [];
  for (const item of rows) {
    try {
      const r = row(item);
      if (r.isPaused || r.is_blacklisted || r.paused || r.blacklisted)
        continue;
      if (venue === 'Meteora') {
        const x = token(r.token_x).canonicalId;
        const y = token(r.token_y).canonicalId;
        if (isValidCanonicalId('solana', x) && isValidCanonicalId('solana', y) && x !== y &&
            !((x === a.canonicalId && y === b.canonicalId) || (x === b.canonicalId && y === a.canonicalId)))
          continue;
      }
      const tvlUsd = num(orca ? r.tvlUsdc : r.tvl);
      if (!Number.isFinite(tvlUsd))
        throw Error();
      if (tvlUsd < Math.max(1000, min) || orca && BigInt(String(r.liquidity || '0')) <= 0n)
        continue;
      const x = token(ray ? r.mintA : orca ? r.tokenA : r.token_x);
      const y = token(ray ? r.mintB : orca ? r.tokenB : r.token_y);
      const forward = same(x, a) && same(y, b);
      if (!forward && !(same(x, b) && same(y, a)))
        throw Error();
      const volume = ray ? (r.day as Row)?.volume
        : orca ? ((r.stats as Row)?.['24h'] as Row)?.volume
        : (r.volume as Row)?.['24h'] ?? r.volume_24h ?? r.trade_volume_24h;
      const volume24hUsd = volume == null ? undefined : num(volume);
      if (volume24hUsd !== undefined && volume24hUsd < minVolume24hUsd)
        continue;
      const baseFee = (r.pool_config as Row)?.base_fee_pct;
      const feeBps = ray ? num(r.feeRate) * 10000 : orca ? num(r.feeRate) / 100 : 100 * (baseFee == null ? num(r.base_fee_percentage) : num(baseFee) + num(r.dynamic_fee_percentage ?? 0));
      const pool: Pool = {
        concentrated: !ray || r.type === 'Concentrated', volume24hUsd,
        venue, poolId: String(r.id ?? r.address ?? r.pool_address ?? ''), tokenA: forward ? a : b, tokenB: forward ? b : a, tvlUsd, feeBps, price: num(ray || orca ? r.price : r.current_price), reserveA: ray ? num(r.mintAmountA) : orca ? num(r.tokenBalanceA) / 10 ** x.decimals : num(r.token_x_amount), reserveB: ray ? num(r.mintAmountB) : orca ? num(r.tokenBalanceB) / 10 ** y.decimals : num(r.token_y_amount)
      };
      if (!filterValidSolanaPools([pool], min).length)
        throw Error();
      pools.push(pool);
    }
    catch {
      failure(s, errors, 'invalid pool or token identity for ' + b.canonicalId);
    }
  }
  s.poolsLoaded += pools.length;
  return pools;
}

export async function quoteJupiter(tokenIn: Token, tokenOut: Token, amountIn: number, s: Status, errors: string[]): Promise<Quote | undefined> {
  if (s.status !== 'ok')
    return;
  const raw = Math.floor(amountIn * 10 ** tokenIn.decimals);
  if (!same(tokenIn, tokenIn) || !same(tokenOut, tokenOut) || !Number.isSafeInteger(raw) || raw <= 0) {
    failure(s, errors, 'invalid input');
    return;
  }
  const key = process.env.JUPITER_API_KEY?.trim();
  const host = key ? 'api.jup.ag' : 'lite-api.jup.ag';
  const r = await request(`https://${host}/swap/v1/quote?inputMint=${tokenIn.canonicalId}&outputMint=${tokenOut.canonicalId}&amount=${raw}&slippageBps=50`, s, errors, key ? { 'x-api-key': key } : undefined);
  if (!r)
    return;
  const amountOut = num(r.outAmount) / 10 ** tokenOut.decimals;
  const priceImpactBps = Math.abs(num(r.priceImpactPct)) * 10000;
  if (r.inputMint !== tokenIn.canonicalId || r.outputMint !== tokenOut.canonicalId || String(r.inAmount) !== String(raw) || !/^\d+$/.test(String(r.outAmount)) || !positive(amountOut) || !(priceImpactBps <= 2000)) {
    failure(s, errors, 'invalid quote');
    return;
  }
  s.quotesSucceeded++;
  return {
    venue: 'Jupiter', tokenIn, tokenOut, amountIn: raw / 10 ** tokenIn.decimals, amountOut, priceImpactBps, feeBps: 0
  };
}
