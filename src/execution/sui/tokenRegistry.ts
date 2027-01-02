function token(symbol: string, decimals: number, coinType: string) {
  return Object.freeze({ symbol, decimals, coinType })
}

export const SUI = token("SUI", 9, "0x0000000000000000000000000000000000000000000000000000000000000002::sui::SUI")
export const USDC = token("USDC", 6, "0xdba34672e30cb065b1f93e3ab55318768fd6fef66c15942c9f7cb846e2f900e7::usdc::USDC")
