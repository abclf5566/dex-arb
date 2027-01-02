function token(symbol: string, decimals: number, coinType: string) {
  return Object.freeze({ symbol, decimals, coinType })
}

export const SUI = token("SUI", 9, "0x0000000000000000000000000000000000000000000000000000000000000002::sui::SUI")
