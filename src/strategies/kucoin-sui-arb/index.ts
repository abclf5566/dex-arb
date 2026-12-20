import { KUCOIN_SUI_TARGETS, SUI_TOKEN } from './tokens.ts'
import { evaluatePath2 } from './calculator.ts'
export * from './tokens.ts'
export * from './calculator.ts'
export * from './types.ts'
export * from './clients.ts'
export * from './monitor.ts'
export const id = 'kucoin-sui-arb'
export const chain = 'sui'
export const baseAsset = SUI_TOKEN
export const status = 'alert_only'
export const liveTradingEnabled = false
export const dexes = ['Aftermath', 'Cetus', 'Turbos', 'Bluefin', 'Momentum', 'KuCoin']
export const pairs = KUCOIN_SUI_TARGETS.map(target => ({ target, baseAsset }))
export const tradeSizes = [20, 50, 100]
export const ptbFundingSource = 'address_balance'
export const evaluate = evaluatePath2
export const dryRunQuote = evaluatePath2
export const buildPlan = () => ({ dryRun: true, liveTradingEnabled })
export const buildPtbSpec = buildPlan
export const buildArbitragePtb = buildPlan
