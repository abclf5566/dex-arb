export interface SolanaToken { symbol:string; mint:string; decimals:number }
export interface SolanaLstToken extends SolanaToken {
  protocol:'spl_stake_pool'|'marinade'
  poolAccount:string
  ownerProgram:string
}
export interface SolanaEpochInfo {
  epoch:number
  slotIndex:number
  slotsInEpoch:number
  remainingEpochHours:number
  conservativeLockupHours:number
}
export interface OnChainSolanaLstRate {
  protocol:SolanaLstToken['protocol']
  poolMint:string
  exchangeRate:number
  delayedUnstakeFeeBps:number
  totalLamports?:bigint
  poolTokenSupply?:bigint
  lastUpdateEpoch?:bigint
  stakeWithdrawalFeeBps?:number
  solWithdrawalFeeBps?:number
  msolSupply?:bigint
  virtualRate?:number
  lpMinFeeBps?:number
  lpMaxFeeBps?:number
  paused?:boolean
}
export interface JupiterQuoteResult {
  inputMint:string
  outputMint:string
  inAmount:string
  outAmount:string
}
interface Profit { netProfitSol:number; netProfitBps:number }
export interface SolanaLstEvaluation {
  effectiveBuyPriceSol:number
  discountBps:number
  nativeDelayedUnstake:Profit & {
    grossRedeemedSol:number
    protocolFeeSol:number
    estimatedGasSol:number
    annualizedAprPctConservative48h:number
    annualizedAprPctRemainingEpoch:number
  }
  secondaryReversion:Profit & { expectedExitSol:number; totalGasSol:number }
  instantRoundTrip?:Profit
}
export interface SolanaLstScanRow {
  target:SolanaLstToken
  sizeUsdt:number
  rate:OnChainSolanaLstRate
  buy:JupiterQuoteResult
  sell:JupiterQuoteResult
  evaluation:SolanaLstEvaluation
}
export interface SolanaLstScanResult {
  timestamp:string
  liveTradingEnabled:false
  epochInfo:SolanaEpochInfo
  solPriceUsdc:number
  rows:SolanaLstScanRow[]
}
