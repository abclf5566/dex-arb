import { evaluatePath1, evaluatePath2, prepareBuy, validateTokenGate } from './calculator.ts'
import type { BuyInput, Path2Input } from './types.ts'
import { SUI_TOKEN, toRawUnits } from './tokens.ts'

export { validateTokenGate, prepareBuy }
type Context = BuyInput & Omit<Path2Input, 'tokenOutDex'>
type Target = { coinType: string; decimals: number }

export function prepareQuote(input: Context, target: Target, path: 1 | 2) {
  if (path === 2) {
    return { coinIn: SUI_TOKEN.coinType, coinOut: target.coinType, amount: toRawUnits(input.tradeSizeUsd / input.suiPriceUsd, 9) }
  }
  const buy = prepareBuy(input)
  if (buy.status !== 'ok' || buy.netTokenToDex < input.withdrawalMinSize) return null
  return { coinIn: target.coinType, coinOut: SUI_TOKEN.coinType, amount: toRawUnits(buy.netTokenToDex, target.decimals) }
}

export function evaluatePath1Quote(input: BuyInput, dexSuiOut: number) {
  return evaluatePath1({ ...input, dexSuiOut })
}

export function evaluatePath2Quote(input: Omit<Path2Input, 'tokenOutDex'>, tokenOutDex: number) {
  return evaluatePath2({ ...input, tokenOutDex })
}

export function evaluateQuote(input: Context, target: Target, path: 1 | 2, raw: bigint) {
  const result = path === 1 ? evaluatePath1Quote(input, Number(raw) / 1e9)
    : evaluatePath2Quote(input, Number(raw) / 10 ** target.decimals)
  if (result.status !== 'ok') return null
  const price = Number((path === 1 ? input.asks : input.bids)[0][0])
  const slippageBps = ('kucoinBidVwap' in result ? 1 - result.kucoinBidVwap / price : result.kucoinAskVwap / price - 1) * 10000
  const edge = 'netProfitBpsRaw' in result ? result.netProfitBpsRaw : result.netProfitUsdRoundTripUsdt / input.tradeSizeUsd * 10000
  const scanEdge = 'netProfitBpsRaw' in result || input.suiBids !== undefined ? edge : result.netProfitBpsRoundTripUsdt
  const executable = 'executable' in result ? result.executable : true
  if ('suiBidVwap' in result && result.suiBidVwap !== undefined && input.suiBids) {
    const suiSellPrice = Number(input.suiBids[0][0])
    const suiSellSlippageBps = (1 - result.suiBidVwap / suiSellPrice) * 10000
    return { price, slippageBps, edge, scanEdge, executable, suiSellPrice, suiSellSlippageBps }
  }
  return { price, slippageBps, edge, scanEdge, executable, ...('netProceedsUsd' in result ? { netProceedsUsd: result.netProceedsUsd } : {}) }
}
