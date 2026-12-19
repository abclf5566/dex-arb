import type { SuiToken, SuiPairConfig, SuiPtbFlashLoanSpec } from './types.ts';
export const spec: SuiPtbFlashLoanSpec = {
    deepBook: { originalPackageId: '0x2c8d603bc51326b8c13cef9dd07031a408a48dddb541963357661df5d3204809',
        latestPackageId: '0xbca0cefe720330e7bb4f2283438b68de6a0e656688db4ac90d61e71fe6151fe8', version: 9,
        flashLoanFunctions: ['pool::borrow_flashloan_base', 'pool::return_flashloan_base', 'pool::borrow_flashloan_quote', 'pool::return_flashloan_quote'],
        flashLoanFeeBps: 0, swapFunctions: ['pool::swap_exact_base_for_quote', 'pool::swap_exact_quote_for_base'] },
    cetus: { originalPackageId: '0x1eabed72c53feb3805120a081dc15963c204dc8d091542592abaf7a35689b2fb',
        latestPackageId: '0x276cc3060ce52f746c711627dcc72fb859d75f0f31f6a0ed4cfe0ff32c7fdacd', version: 16,
        flashSwapFunctions: ['pool::flash_swap', 'pool::swap_pay_amount', 'pool::repay_flash_swap'], extraFlashLoanFeeBps: 0 },
    turbos: { originalPackageId: '0x91bfbc386a41afcfd9b2533058d7e915a1d3829089cc268ff4333d54d6339ca1' },
    invariant: 'In one PTB settle vault::FlashLoan or FlashSwapReceipt (standard pool fee), then enforce endingBase > startingBase + gasBuffer or abort atomically with zero unilateral inventory.'
};
function token(symbol: string, address: string, decimals: number): SuiToken {
    return { symbol, coinType: '0x' + address.padStart(64, '0') + '::' + symbol.toLowerCase() + '::' + symbol, decimals };
}
export const USDC = token('USDC', 'dba34672e30cb065b1f93e3ab55318768fd6fef66c15942c9f7cb846e2f900e7', 6);
export const SUI = token('SUI', '2', 9);
const targets = [SUI,
    token('DEEP', 'deeb7a4662eec9f2f3def03fb937a663dddaa2e215b8078a284d026b7946c270', 6),
    token('WAL', '356a26eb9e012a68958082340d4c4116e7f55615cf27affcff209cf0ae544f59', 9),
    token('USDSUI', '44f838219cf67b058f3b37907b655f226153c18e33dfcd0da559a844fea9b1c1', 6),
    token('CETUS', '06864a6f921804860930db6ddbe2e16acdf8504495ea7481637a1c8b9a8fe54b', 9)
];
export const pairs: SuiPairConfig[] = targets.map(target => ({ target, baseAsset: USDC }));
export const sizes = [10, 20, 100, 500];
export const suiPairs: SuiPairConfig[] = [
    ...targets.filter(t => ['DEEP', 'WAL', 'CETUS'].includes(t.symbol)), USDC
].map(target => ({ target, baseAsset: SUI }));
export const suiSizes = [10, 20, 100, 500];
