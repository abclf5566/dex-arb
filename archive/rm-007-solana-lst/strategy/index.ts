import { SOL, SOLANA_LST_TOKENS } from '../../scanners/solana-lst/tokens.ts'
import { evaluateSolanaLstDiscount, type DiscountInput } from '../../scanners/solana-lst/netProfit.ts'
export { scanSolanaLstOnce as scanOnce } from '../../scanners/solana-lst/scanner.ts'

export const id = 'solana-lst-discount'
export const chain = 'solana'
export const baseAsset = {symbol:SOL.symbol,canonicalId:SOL.mint,decimals:SOL.decimals}
export const status = 'alert_only'
export const executionSupported = false
export const liveTradingEnabled = false
export const dexes = ['JupiterLiteApi','JitoStakePool','MarinadeFinance','BlazeStakePool']
export const pairs = SOLANA_LST_TOKENS.map(target=>({target,baseAsset}))
export const tradeSizes = [10,20]
export const evaluate = evaluateSolanaLstDiscount
export const dryRunQuote = evaluate
export function buildPlan(input:DiscountInput) {
  return {strategyId:id,chain,baseAsset,dryRun:true,executionSupported,evaluation:evaluate(input)}
}
