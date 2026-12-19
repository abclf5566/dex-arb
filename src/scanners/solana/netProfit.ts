import { verifyTokenIdentity } from '../../rules/ironRules.ts';
import type { SolanaVenueQuote as Quote, SolanaVenuePairEvaluation } from './types.ts';
import { USDC } from './tokens.ts';
export const positive = (n: number) => Number.isFinite(n) && n > 0;
export const validFee = (n: number) => Number.isFinite(n) && n >= 0 && n < 10000;

export function evaluateSolanaRoundTripArbitrage({ leg1, leg2, txFeeSol, solPriceInUsdc, slippageBufferBps = 5, usdtPerBase = 1 }: {
  leg1: Quote;
  leg2: Quote;
  txFeeSol: number;
  solPriceInUsdc: number;
  slippageBufferBps?: number;
  usdtPerBase?: number;
}): SolanaVenuePairEvaluation {
  const { tokenIn: baseAsset, tokenOut: target, amountIn: startingBase } = leg1;
  const reasons = [...verifyTokenIdentity('solana', baseAsset, leg2.tokenOut).reasons, ...verifyTokenIdentity('solana', target, leg2.tokenIn).reasons];
  const result = { baseAsset, target, leg1, leg2, reasons };
  if (!verifyTokenIdentity('solana', baseAsset, USDC).ok || verifyTokenIdentity('solana', baseAsset, target).ok)
    reasons.push('invalid_pair');
  if (leg1.venue === leg2.venue)
    reasons.push('same_venue');
  for (const q of [leg1, leg2]) {
    if (!positive(q.amountIn) || !positive(q.amountOut) || !validFee(q.feeBps) || q.spotRate !== undefined && !positive(q.spotRate) || q.priceImpactBps !== undefined && (!validFee(q.priceImpactBps) || q.priceImpactBps > 2000))
      reasons.push('invalid_quote');
  }
  if (leg1.amountOut !== leg2.amountIn || !positive(solPriceInUsdc) || !positive(usdtPerBase) || !Number.isFinite(txFeeSol) || txFeeSol < 0 || !validFee(slippageBufferBps))
    reasons.push('invalid_inputs');
  if (reasons.length)
    return result;
  const expectedEndingBase = leg2.amountOut;
  const gross = leg1.spotRate && leg2.spotRate ? startingBase * leg1.spotRate * leg2.spotRate : expectedEndingBase;
  const grossSpreadBps = (gross / startingBase - 1) * 10000;
  const venueAFeeBase = startingBase * leg1.feeBps / 10000;
  const venueBFeeBase = leg2.amountIn * (leg2.spotRate ?? expectedEndingBase / leg2.amountIn) * leg2.feeBps / 10000;
  const priceImpactBase = leg1.spotRate && leg2.spotRate ? Math.max(0, gross - expectedEndingBase - venueAFeeBase - venueBFeeBase) : null;
  // Both quotes already include venue fees and depth impact.
  const txFeeBase = txFeeSol * solPriceInUsdc;
  const slippageBufferBase = startingBase * slippageBufferBps / 10000;
  const netProfitBase = expectedEndingBase - startingBase - txFeeBase - slippageBufferBase;
  const netProfitBps = netProfitBase / startingBase * 10000;
  const totalCostBase = venueAFeeBase + venueBFeeBase + (priceImpactBase ?? 0) + txFeeBase + slippageBufferBase;
  if (![netProfitBps, grossSpreadBps, totalCostBase].every(Number.isFinite)) {
    reasons.push('overflow');
    return result;
  }
  return {
    ...result, breakdown: {
      baseAssetSymbol: baseAsset.symbol, baseCanonicalId: baseAsset.canonicalId, startingBase, expectedEndingBase, grossSpreadBps, venueAFeeBase, venueBFeeBase, priceImpactBase, txFeeSol, txFeeBase, slippageBufferBase, totalCostBase, netProfitBase, netProfitBps, profitable: netProfitBase > 0, approvalGate: startingBase * usdtPerBase <= 20 ? 'auto_execute' : 'requires_user_confirmation'
    }
  };
}
