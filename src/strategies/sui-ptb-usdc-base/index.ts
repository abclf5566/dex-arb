import { suiPtbStrategy } from '../suiPtb.ts'
import { USDC, SUI, DEEP, WAL, USDSUI, CETUS } from '../../execution/sui/tokenRegistry.ts'

export const id = 'sui-ptb-usdc-base'
export const baseAsset = USDC
export const status = 'paused_awaiting_usdc_or_trigger'
export const { chain, dexes, pairs, tradeSizes, ptbFundingSource, evaluate, dryRunQuote, buildPtbSpec, buildPlan, buildArbitragePtb } =
  suiPtbStrategy(id, baseAsset, [SUI, DEEP, WAL, USDSUI, CETUS])
