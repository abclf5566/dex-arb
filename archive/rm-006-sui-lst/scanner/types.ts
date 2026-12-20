import type { lstTokens } from './tokens.ts'
import type { VenueQuote } from '../sui/types.ts'
export type LstToken = typeof lstTokens[number]
export interface OnChainLstRate {
  exchangeRate:number
  epochUnstakeFeeBps:number
  feeModel?:string
  instantUnstakeFeeBps:number
}
export type LstDexQuote = VenueQuote
export interface ExitPathResult {
  totalGasSui:number
  netProfitSui:number
  netProfitBps:number
}
export interface LstEvaluation {
  effectiveBuyPriceSui:number
  discountBps:number
  protocolEpochUnstake:ExitPathResult & {grossRedeemedSui:number, protocolFeeSui:number, annualizedAprPct:number}
  secondaryReversion:ExitPathResult & {expectedExitSui:number}
  immediateRoundTrip?:ExitPathResult
}
export interface LstScanResult {
  timestamp:string
  epoch:{epochId:number,referenceGasPrice:number}
  suiPriceUsdc:number
  liveTradingEnabled:false
  rows:{token:LstToken, sizeUsdt:number, exitFeeBps:number, rate:OnChainLstRate, buys:LstDexQuote[], sells:LstDexQuote[], evaluation:LstEvaluation}[]
  unavailable:string[]
}
