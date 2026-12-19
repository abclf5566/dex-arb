import { strategyBuilder } from '../../execution/sui/ptbBuilder.ts'
import { USDC, SUI, DEEP, WAL, USDSUI, CETUS, spec } from '../../scanners/sui/tokensAndSpec.ts'
import { evaluateRoundTripArbitrage } from '../../scanners/sui/netProfit.ts'

export const id = 'sui-ptb-usdc-base'
export const chain = 'sui'
export const baseAsset = USDC
export const status = 'paused_awaiting_usdc_or_trigger'
export const dexes = ['Cetus', 'Turbos', 'DeepBook', 'CetusRouter', 'Aftermath']
export const pairs = [SUI, DEEP, WAL, USDSUI, CETUS].map(target => ({ target, baseAsset }))
export const tradeSizes = [10, 20, 100, 500]
export const ptbFundingSource = 'address_balance'
export const evaluate = evaluateRoundTripArbitrage
export const dryRunQuote = evaluate

export function buildPtbSpec() {
  return { ...spec, fundingMode: ptbFundingSource, addressBalanceWithdrawal: true } as const
}

export function buildPlan(input: Parameters<typeof evaluate>[0]) {
  return { strategyId: id, baseAsset, dryRun: true, evaluation: evaluate(input), ptb: buildPtbSpec() }
}
export const buildArbitragePtb = strategyBuilder(id, baseAsset.coinType, ptbFundingSource)
