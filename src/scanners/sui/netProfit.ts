import { verifyTokenIdentity, evaluateTradeApproval } from '../../rules/ironRules.ts';
import type { ArbitrageLeg, VenuePairEvaluation } from './types.ts';
// Quotes already include execution fees and depth. Attribute sequentially at spot.
export function evaluateRoundTripArbitrage({ leg1: a, leg2: b, gasCostSui, suiPriceInBase, usdtPerBase, flashLoanBps = 0, slippageBufferBps = 5 }: {
    leg1: ArbitrageLeg;
    leg2: ArbitrageLeg;
    gasCostSui: number;
    suiPriceInBase: number;
    usdtPerBase?: number;
    flashLoanBps?: number;
    slippageBufferBps?: number;
}): VenuePairEvaluation {
    const reasons = [...verifyTokenIdentity('sui', a.tokenIn, b.tokenOut).reasons, ...verifyTokenIdentity('sui', a.tokenOut, b.tokenIn).reasons];
    const result = { baseAsset: a.tokenIn, leg1: a, leg2: b, reasons };
    if (a.amountOut !== b.amountIn || a.venue === b.venue || ![a.amountIn, a.amountOut, b.amountOut, suiPriceInBase].every(n => Number.isFinite(n) && n > 0) ||
        ![gasCostSui, flashLoanBps, slippageBufferBps].every(n => Number.isFinite(n) && n >= 0))
        reasons.push('invalid_route_or_cost');
    const rate = usdtPerBase ?? (["USDC", "USDT"].includes(a.tokenIn.symbol) ? 1 : NaN);
    const startingUsdt = a.amountIn * rate;
    if (!(rate > 0 && Number.isFinite(startingUsdt) && startingUsdt > 0))
        reasons.push("missing_usdt_per_base");
    if (reasons.length)
        return result;
    const s = a.amountIn, gasCostBase = gasCostSui * suiPriceInBase;
    const flashLoanFeeBase = s * flashLoanBps / 10000, slippageBufferBase = s * slippageBufferBps / 10000;
    const expectedEndingBase = b.amountOut - gasCostBase - flashLoanFeeBase - slippageBufferBase;
    const netProfitBase = expectedEndingBase - s;
    const gross = a.spotRate && b.spotRate ? s * a.spotRate * b.spotRate : null;
    const venueAFeeBase = a.feeBps === undefined ? null : (gross ?? s) * a.feeBps / 10000;
    const venueBFeeBase = b.feeBps === undefined ? null : (gross !== null
         && venueAFeeBase !== null ? gross - venueAFeeBase : b.amountIn * (b.spotRate ?? b.amountOut / b.amountIn)) * b.feeBps / 10000;
    return { ...result, breakdown: {
            baseAssetSymbol: a.tokenIn.symbol, baseCoinType: a.tokenIn.coinType,
            usdtPerBase: rate, startingUsdt, netProfitUsdt: netProfitBase * rate,
            startingBase: s, expectedEndingBase, grossSpreadBps: gross === null ? null : (gross / s - 1) * 10000,
            venueAFeeBase, venueBFeeBase, priceImpactBase: gross === null
                 || venueAFeeBase === null || venueBFeeBase === null ? null : gross - venueAFeeBase - venueBFeeBase - b.amountOut,
            flashLoanFeeBase, gasCostSui, gasCostBase, slippageBufferBase, totalCostBase: gross === null ? null : gross - expectedEndingBase,
            netProfitBase, netProfitBps: netProfitBase / s * 10000, profitable: expectedEndingBase > s,
            approvalGate: evaluateTradeApproval({ amountUsdt: startingUsdt }).autoExecute ? 'auto_execute' : 'requires_user_confirmation' } };
}
