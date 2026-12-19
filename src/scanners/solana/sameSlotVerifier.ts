import { SOLANA_USDC_PAIRS, USDC } from './tokens.ts';
import type { SolanaVenue, SolanaVenuePairEvaluation as Candidate, SolanaScanCycleReport, SolanaToken } from './types.ts';

const labels: Record<SolanaVenue, string[] | null> = {
  Raydium: ['Raydium', 'Raydium CLMM', 'Raydium CP'],
  Orca: ['Whirlpool', 'Orca V2'],
  Meteora: ['Meteora', 'Meteora DLMM', 'Meteora DAMM v2', 'Meteora DLMM Pro'],
  Jupiter: null
};
export interface VerifyOptions {
  fetchFn?: typeof fetch;
  timeoutMs?: number;
  maxSlotDelta?: number;
  maxVerify?: number;
  txFeeSol?: number;
  solPriceInUsdc?: number;
}
interface Quote {
  contextSlot: number;
  inputMint: string;
  outputMint: string;
  inAmount: string;
  outAmount: string;
  routePlan: {swapInfo: {label: string; ammKey?: string}}[];
}
const matches = (a: SolanaToken, b: SolanaToken) =>
  a.canonicalId === b.canonicalId && a.decimals === b.decimals &&
  Number.isInteger(a.decimals) && a.decimals >= 0 && a.decimals <= 18;
const raw = (n: number) => Number.isSafeInteger(n) && n > 0;
export interface SolanaSameSlotVerification {
  candidate: Candidate;
  verified: boolean;
  rejectReasons: string[];
  leg1Slot: number | null;
  leg2Slot: number | null;
  slotDelta: number | null;
  leg1Label: string | null;
  leg2Label: string | null;
  leg1AmmKey: string | null;
  leg2AmmKey: string | null;
  restNetProfitBps: number | null;
  verifiedNetProfitBps: number | null;
  verifiedNetProfitBase: number | null;
  verifiedOutBase: number | null;
}

export async function verifySolanaCandidate(candidate: Candidate, options: VerifyOptions = {}) {
  const {leg1, leg2, baseAsset: base, target} = candidate;
  const {fetchFn = fetch, timeoutMs = 10000, maxSlotDelta = 2, txFeeSol = 0.000055, solPriceInUsdc = NaN} = options;
  const rejectReasons: string[] = [];
  const result: SolanaSameSlotVerification = {
    candidate, verified: false, rejectReasons, leg1Slot: null, leg2Slot: null, slotDelta: null,
    leg1Label: null, leg2Label: null, leg1AmmKey: null, leg2AmmKey: null,
    restNetProfitBps: candidate.breakdown?.netProfitBps ?? null,
    verifiedNetProfitBps: null, verifiedNetProfitBase: null, verifiedOutBase: null
  };
  function reject(reason: string) {
    rejectReasons.push(reason);
    return result;
  }
  if (!matches(base, USDC) || !SOLANA_USDC_PAIRS.some(p => matches(target,p.target)) ||
      !matches(leg1.tokenIn,base) || !matches(leg2.tokenOut,base) ||
      !matches(leg1.tokenOut,target) || !matches(leg2.tokenIn,target)) return reject('mint_mismatch');
  const unit = 10 ** base.decimals;
  const start = leg1.amountIn;
  const baseRaw = Math.round(start * unit);
  const estimate = Math.floor(leg2.amountIn * 10 ** target.decimals);
  const gas = txFeeSol * solPriceInUsdc;
  if (!raw(baseRaw) || baseRaw/unit !== start || !raw(estimate) || !Number.isFinite(leg2.amountIn) ||
      !Number.isFinite(gas) || solPriceInUsdc <= 0 || txFeeSol < 0 ||
      !Number.isSafeInteger(maxSlotDelta) || maxSlotDelta < 0) return reject('invalid_input');

  async function quote(leg: Candidate['leg1'], amount: string) {
    const inputMint = leg.tokenIn.canonicalId, outputMint = leg.tokenOut.canonicalId;
    const params = new URLSearchParams({inputMint, outputMint, amount});
    if (!Object.hasOwn(labels,leg.venue)) throw Error('venue_label_mismatch');
    const pinned = labels[leg.venue];
    if (pinned) {
      params.set('dexes', pinned.join(','));
      params.set('onlyDirectRoutes','true');
    }
    const response = await fetchFn('https://lite-api.jup.ag/swap/v1/quote?' + params, {signal: AbortSignal.timeout(timeoutMs)})
      .catch(() => { throw Error('network_error'); });
    if (response.status === 400) throw Error('no_route');
    if (response.status !== 200) throw Error('http_error');
    const q: Quote = await response.json().catch(() => { throw Error('invalid_json'); });
    if (!raw(q?.contextSlot)) throw Error('invalid_context_slot');
    if (q.inputMint !== inputMint || q.outputMint !== outputMint) throw Error('mint_mismatch');
    if (q.inAmount !== amount || typeof q.outAmount !== 'string' || !/^[1-9]\d*$/.test(q.outAmount) ||
        q.outAmount.length > 20 || BigInt(q.outAmount) > 18446744073709551615n) throw Error('invalid_quote_amount');
    if (!Array.isArray(q.routePlan) || !q.routePlan.length || q.routePlan.some(h =>
      !h?.swapInfo || (pinned && !pinned.includes(h.swapInfo.label)))) throw Error('venue_label_mismatch');
    return q;
  }
  try {
    const [a,b] = await Promise.all([quote(leg1,String(baseRaw)), quote(leg2,String(estimate))]);
    result.leg1Slot = a.contextSlot;
    result.leg1Label = a.routePlan[0].swapInfo.label ?? null;
    result.leg1AmmKey = a.routePlan[0].swapInfo.ammKey ?? null;
    function recordSecond(q: Quote) {
      result.leg2Slot = q.contextSlot;
      result.leg2Label = q.routePlan[0].swapInfo.label ?? null;
      result.leg2AmmKey = q.routePlan[0].swapInfo.ammKey ?? null;
      result.slotDelta = Math.abs(a.contextSlot-q.contextSlot);
      if (result.slotDelta > maxSlotDelta) throw Error('slot_lag_exceeded');
    }
    recordSecond(b);
    // Jupiter already accounts for pool fees and price impact.
    const actual = Number(a.outAmount);
    let out = Number(b.outAmount) * (actual / estimate) / unit;
    if (out-start-gas > 0 && actual !== estimate) {
      const exact = await quote(leg2,a.outAmount);
      recordSecond(exact);
      out = Number(exact.outAmount)/unit;
    }
    result.verifiedOutBase = out;
    result.verifiedNetProfitBase = out-start-gas;
    result.verifiedNetProfitBps = result.verifiedNetProfitBase/start*10000;
    if (result.verifiedNetProfitBase <= 0) return reject('not_profitable_same_slot');
    result.verified = true;
    return result;
  } catch (err) {
    return reject(err instanceof Error ? err.message : 'network_error');
  }
}


export async function verifySolanaCandidates(report: SolanaScanCycleReport, options: VerifyOptions = {}) {
  const seen = new Set<string>();
  const positives = report.evaluations.filter(e => e.breakdown?.profitable === true)
    .sort((a,b) => b.breakdown!.netProfitBps-a.breakdown!.netProfitBps);
  const results: SolanaSameSlotVerification[] = [];
  for (const e of positives) {
    if (results.length >= (options.maxVerify ?? 6)) break;
    const key = JSON.stringify([e.target.canonicalId,e.leg1.venue,e.leg2.venue,e.leg1.amountIn]);
    if (seen.has(key)) continue;
    seen.add(key);
    results.push(await verifySolanaCandidate(e,{solPriceInUsdc:report.solPriceInUsdc,...options}));
  }
  return results;
}
