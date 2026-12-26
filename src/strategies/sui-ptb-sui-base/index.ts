import { suiPtbStrategy } from '../suiPtb.ts'
import { SUI, DEEP, WAL, CETUS, USDC } from '../../execution/sui/tokenRegistry.ts'

export const id = 'sui-ptb-sui-base'
export const baseAsset = SUI
export const status = 'active_small_test'
export const { chain, dexes, pairs, tradeSizes, ptbFundingSource, evaluate, dryRunQuote, buildPtbSpec, buildPlan, buildArbitragePtb } =
  suiPtbStrategy(id, baseAsset, [DEEP, WAL, CETUS, USDC])
