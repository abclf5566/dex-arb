import { strategyBuilder } from '../../execution/sui/ptbBuilder.ts'
import { SUI, HASUI, AFSUI, VSUI } from '../../scanners/sui-lst/tokens.ts'
import { evaluateLstDiscountOpportunity } from '../../scanners/sui-lst/netProfit.ts'

import { spec } from '../../scanners/sui/tokensAndSpec.ts'
export const id = 'sui-lst-discount'
export const chain = 'sui'
export const baseAsset = SUI
export const status = 'alert_only'
export const dexes = ['Cetus', 'Turbos', 'DeepBook', 'CetusRouter', 'Aftermath']
export const pairs = [HASUI, AFSUI, VSUI].map(target => ({ target, baseAsset }))
export const tradeSizes = [10, 20]
export const ptbFundingSource = 'address_balance'
export const evaluate = evaluateLstDiscountOpportunity
export const dryRunQuote = evaluate


export function buildPtbSpec() {
  return { ...spec, fundingMode: ptbFundingSource, addressBalanceWithdrawal: true } as const
}

export function buildPlan(input: Parameters<typeof evaluate>[0]) {
  return { strategyId: id, baseAsset, dryRun: true, evaluation: evaluate(input) }
}
export const buildArbitragePtb = strategyBuilder(id, baseAsset.coinType, ptbFundingSource)
export { buildAfsuiBuyAndUnstakePtb, simulateAfsuiBuyAndUnstake } from '../../execution/sui/afsuiAtomicPtb.ts'

export {
  loadAfsuiSettlementLedger, recordPendingAfsuiUnstake,
  reconcilePendingAfsuiSettlements, toAfsuiCircuitBreakerHistory,
} from '../../execution/sui/afsuiEpochSettlement.ts'
