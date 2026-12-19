import { executeReplenishment } from "./executor.ts";
import type { LiveRequest, LiveDeps } from "./executor.ts";

export const SUI_COIN_TYPE = "0x0000000000000000000000000000000000000000000000000000000000000002::sui::SUI";
export const NATIVE_USDC_COIN_TYPE = "0xdba34672e30cb065b1f93e3ab55318768fd6fef66c15942c9f7cb846e2f900e7::usdc::USDC";

export interface SwapRequest extends Omit<LiveRequest,"baseCoinType"|"plannedSuiSpend"> {
  amountSui:number;
  inputCoinType:string;
  outputCoinType:string;
  minAmountOutUsdc:number;
  slippageBps:number;
  maxSlippageBps:number;
}

export function executeWhitelistedSuiToUsdcSwap(request:SwapRequest, deps:LiveDeps) {
  return executeReplenishment(request, deps);
}
