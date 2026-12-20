import type { SolanaLstEvaluation } from './types.ts'

export interface DiscountInput {
  amountSolIn:number
  lstOut:number
  exchangeRate:number
  delayedUnstakeFeeBps:number
  remainingEpochHours:number
  conservativeLockupHours?:number
  buyGasSol?:number
  sellGasSol?:number
  unstakeGasSol?:number
  withdrawGasSol?:number
  exitFeeBps?:number
  reversionBufferBps?:number
  bestSellQuoteSol?:number
}

export function evaluateSolanaLstDiscount(input:DiscountInput):SolanaLstEvaluation {
  const {amountSolIn,lstOut,exchangeRate,delayedUnstakeFeeBps,remainingEpochHours,conservativeLockupHours=48,
    buyGasSol=.00005,sellGasSol=.00005,unstakeGasSol=.00005,withdrawGasSol=.00005,
    exitFeeBps=2,reversionBufferBps=2,bestSellQuoteSol} = input
  const values = [amountSolIn,lstOut,exchangeRate,delayedUnstakeFeeBps,remainingEpochHours,conservativeLockupHours,
    buyGasSol,sellGasSol,unstakeGasSol,withdrawGasSol,exitFeeBps,reversionBufferBps]
  if (!values.every(n=>Number.isFinite(n) && n>=0) || !amountSolIn || !lstOut || !conservativeLockupHours ||
      exchangeRate<=.5 || exchangeRate>=5 || delayedUnstakeFeeBps>=10000 || exitFeeBps+reversionBufferBps>=10000 ||
      (bestSellQuoteSol!==undefined && (!Number.isFinite(bestSellQuoteSol) || bestSellQuoteSol<=0)))
    throw Error('Invalid LST evaluation input')

  const effectiveBuyPriceSol = amountSolIn/lstOut
  const discountBps = (exchangeRate-effectiveBuyPriceSol)/exchangeRate*10000
  const grossRedeemedSol = lstOut*exchangeRate
  const protocolFeeSol = grossRedeemedSol*(delayedUnstakeFeeBps/10000)
  const estimatedGasSol = buyGasSol+unstakeGasSol+withdrawGasSol
  const profit = (netProfitSol:number) => ({netProfitSol,netProfitBps:netProfitSol/amountSolIn*10000})
  const native = profit(grossRedeemedSol-protocolFeeSol-amountSolIn-estimatedGasSol)
  const apr = (hours:number) => native.netProfitSol/amountSolIn*(8760/hours)*100
  const expectedExitSol = grossRedeemedSol*(1-(exitFeeBps+reversionBufferBps)/10000)
  const totalGasSol = buyGasSol+sellGasSol
  return {
    effectiveBuyPriceSol,discountBps,
    nativeDelayedUnstake:{grossRedeemedSol,protocolFeeSol,estimatedGasSol,...native,
      annualizedAprPctConservative48h:apr(conservativeLockupHours),
      annualizedAprPctRemainingEpoch:apr(Math.max(remainingEpochHours,1))},
    secondaryReversion:{expectedExitSol,totalGasSol,...profit(expectedExitSol-amountSolIn-totalGasSol)},
    instantRoundTrip:bestSellQuoteSol===undefined ? undefined : profit(bestSellQuoteSol-amountSolIn-totalGasSol)
  }
}
