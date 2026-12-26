import type { Levels } from './ports.ts'

const positive = (n: number) => Number.isFinite(n) && n > 0
function walk(levels: Levels, amount: number, buy: boolean) {
  const invalid = { ok: false, blockReason: 'invalid_orderbook' } as const
  if (!positive(amount) || !Array.isArray(levels)) return invalid
  let remaining = amount, gross = 0, levelsUsed = 0, last = buy ? 0 : Infinity
  for (const level of levels) {
    if (!Array.isArray(level) || level.length !== 2) return invalid
    const [price, size] = level.map(Number)
    if (!positive(price) || !positive(size) || (buy ? price < last : price > last)) return invalid
    last = price
    const fill = Math.min(remaining, buy ? price * size : size)
    gross += buy ? fill / price : fill * price
    remaining -= fill
    levelsUsed++
    if (remaining <= amount * Number.EPSILON) {
      const vwapPrice = buy ? amount / gross : gross / amount
      return positive(gross) && positive(vwapPrice) ? { ok: true as const, gross, vwapPrice, levelsUsed } : invalid
    }
  }
  return { ok: false, blockReason: 'insufficient_depth' } as const
}
export function walkOrderbookBuyQuote(asks: Levels, amount: number) {
  const result = walk(asks, amount, true)
  if (!result.ok) return result
  const { gross, ...rest } = result
  return { ...rest, baseGross: gross }
}
export function walkOrderbookSellBase(bids: Levels, amount: number) {
  const result = walk(bids, amount, false)
  if (!result.ok) return result
  const { gross, ...rest } = result
  return { ...rest, quoteGross: gross }
}
