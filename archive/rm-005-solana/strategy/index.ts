import { USDC, SOLANA_USDC_PAIRS } from '../../scanners/solana/tokens.ts';
import { evaluateSolanaRoundTripArbitrage } from '../../scanners/solana/netProfit.ts';
export const id = 'solana-cross-dex-usdc-base';
export const chain = 'solana';
export const baseAsset = USDC;
export const status = 'alert_only';
export const dexes = ['Jupiter', 'Raydium', 'Orca', 'Meteora'];
export const pairs = SOLANA_USDC_PAIRS;
export const tradeSizes = [10, 20, 100];
export const evaluate = evaluateSolanaRoundTripArbitrage;
export const dryRunQuote = evaluate;

export function buildPlan(input: Parameters<typeof evaluate>[0]) {
  return { strategyId: id, chain, baseAsset, dryRun: true, readOnly: true, evaluation: evaluate(input) };
}
