import { strategyBuilder } from '../execution/sui/ptbBuilder.ts'
import { evaluateRoundTripArbitrage as evaluate } from '../scanners/sui/netProfit.ts'
import type { SuiPtbFlashLoanSpec, SuiToken } from '../scanners/sui/types.ts'

const spec: SuiPtbFlashLoanSpec = {
    fundingModes: ['address_balance', 'coin_object'],
    fundingSupport: 'Use Sui address balance via coinWithBalance withdrawal or fund with a coin object.',
    deepBook: { originalPackageId: '0x2c8d603bc51326b8c13cef9dd07031a408a48dddb541963357661df5d3204809',
        latestPackageId: '0xbca0cefe720330e7bb4f2283438b68de6a0e656688db4ac90d61e71fe6151fe8', version: 9,
        flashLoanFunctions: ['pool::borrow_flashloan_base', 'pool::return_flashloan_base', 'pool::borrow_flashloan_quote', 'pool::return_flashloan_quote'],
        flashLoanFeeBps: 0, swapFunctions: ['pool::swap_exact_base_for_quote', 'pool::swap_exact_quote_for_base'] },
    cetus: { originalPackageId: '0x1eabed72c53feb3805120a081dc15963c204dc8d091542592abaf7a35689b2fb',
        latestPackageId: '0x276cc3060ce52f746c711627dcc72fb859d75f0f31f6a0ed4cfe0ff32c7fdacd', version: 16,
        flashSwapFunctions: ['pool::flash_swap', 'pool::swap_pay_amount', 'pool::repay_flash_swap'], extraFlashLoanFeeBps: 0 },
    turbos: { originalPackageId: '0x91bfbc386a41afcfd9b2533058d7e915a1d3829089cc268ff4333d54d6339ca1' },
    invariant: 'In one PTB settle vault::FlashLoan or FlashSwapReceipt (standard pool fee), ' +
        'then enforce endingBase > startingBase + gasBuffer or abort atomically with zero unilateral inventory.'
};

export function suiPtbStrategy(id: string, baseAsset: SuiToken, targets: SuiToken[]) {
  const ptbFundingSource = 'address_balance' as const
  const buildPtbSpec = () => ({ ...spec, fundingMode: ptbFundingSource, addressBalanceWithdrawal: true } as const)
  return {
    chain: 'sui' as const, dexes: ['Cetus', 'Turbos', 'DeepBook', 'CetusRouter', 'Aftermath'],
    pairs: targets.map(target => ({ target, baseAsset })), tradeSizes: [10, 20, 100, 500],
    ptbFundingSource, evaluate, dryRunQuote: evaluate, buildPtbSpec,
    buildPlan(input: Parameters<typeof evaluate>[0]) {
      return { strategyId: id, baseAsset, dryRun: true, evaluation: evaluate(input), ptb: buildPtbSpec() }
    },
    buildArbitragePtb: strategyBuilder(id, baseAsset.coinType, ptbFundingSource)
  }
}
