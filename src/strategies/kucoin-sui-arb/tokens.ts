export const SUI_GAS_SUI = 0.0035
export const REBALANCE_AMORTIZATION_BPS = 25
export const SUI_USDT_TAKER_FEE_BPS = 10

export function normalizeSuiCoinType(coinType: string) {
  const match = typeof coinType === 'string' && /^0[xX]([a-fA-F0-9]{1,64})((?:::[A-Za-z_][A-Za-z_0-9]*){2})$/.exec(coinType)
  return match ? '0x' + match[1].toLowerCase().padStart(64, '0') + match[2] : ''
}
export function canonicalCoinTypeMatches(a: string, b: string) {
  const normalized = normalizeSuiCoinType(a)
  return !!normalized && normalized === normalizeSuiCoinType(b)
}
export const SUI_TOKEN = { symbol: 'SUI', decimals: 9, coinType: normalizeSuiCoinType('0x2::sui::SUI') }
export const USDC_TOKEN = {
  symbol: 'USDC',
  decimals: 6,
  coinType: '0xdba34672e30cb065b1f93e3ab55318768fd6fef66c15942c9f7cb846e2f900e7::usdc::USDC'
}
function target(symbol: string, coinType: string, decimals = 9) {
  return { symbol, coinType, decimals, kucoinCurrency: symbol, kucoinSymbol: symbol + '-USDT' }
}
export const KUCOIN_SUI_TARGETS = [
  target('NAVX', '0xa99b8952d4f7d947ea77fe0ecdcc9e5fc0bcab2841d6e2a5aa00c3044e5544b5::navx::NAVX'),
  target('MMT', '0x35169bc93e1fddfcf3a82a9eae726d349689ed59e4b065369af8789fe59f8608::mmt::MMT'),
  target('TRUTH', '0x0a48f85a3905cfa49a652bdb074d9e9fabad27892d54afaa5c9e0adeb7ac3cdf::swarm_network_token::SWARM_NETWORK_TOKEN', 8),
  target('LOFI', '0xf22da9a24ad027cccb5f2d496cbe91de953d363513db08a3a734d361c7c17503::LOFI::LOFI'),
  target('TURBOS', '0x5d1f47ea69bb0de31c313d7acf89b890dbb8991ea8e03c6c355171f84bb1ba4a::turbos::TURBOS')
]

// Scale the decimal representation before truncating fractional raw units.
export function toRawUnits(amount: number, decimals: number): bigint {
  if (!Number.isFinite(amount) || amount <= 0) return 0n
  const [mantissa, exponent = '0'] = String(amount).split('e')
  const [whole, fraction = ''] = mantissa.split('.')
  const digits = BigInt(whole + fraction)
  const shift = decimals + Number(exponent) - fraction.length
  return shift >= 0 ? digits * 10n ** BigInt(shift) : digits / 10n ** BigInt(-shift)
}

export function currencyPrecision(value?: number) {
  return value !== undefined && Number.isInteger(value) && value >= 0 ? value : undefined
}
