import { walkOrderbookBuyQuote, walkOrderbookSellBase } from '../../core/orderbook.ts'
import { canonicalCoinTypeMatches, SUI_GAS_SUI, REBALANCE_AMORTIZATION_BPS, SUI_USDT_TAKER_FEE_BPS, SUI_TOKEN, toRawUnits } from './tokens.ts'
import type { KucoinChainStatus, KucoinSymbolInfo, Levels,
     GateResult, BuyInput, Path2Input, Path2Evaluation, PaperLatencyCheck, Path1Evaluation } from './types.ts'

export function kucoinTakerFeeBpsFromCategory(category: number) {
  return [1, 2, 3].includes(category) ? category * 10 : null
}
export function takerBps(info: KucoinSymbolInfo) {
  if (info.takerFeeBps === undefined) return kucoinTakerFeeBpsFromCategory(info.feeCategory)
  return Number.isInteger(info.takerFeeBps) && info.takerFeeBps > 0 && info.takerFeeBps <= 1000 ? info.takerFeeBps : null
}
export function validateTokenGate(target: { coinType: string }, chain: KucoinChainStatus | null, info: KucoinSymbolInfo | null): GateResult {
  if (typeof chain?.chainId !== 'string' || chain.chainId.toLowerCase() !== 'sui') return { ok: false, blockReason: 'missing_sui_chain' }
  if (chain.isDepositEnabled !== true) return { ok: false, blockReason: 'deposit_disabled' }
  if (chain.isWithdrawEnabled !== true) return { ok: false, blockReason: 'withdraw_disabled' }
  if (!canonicalCoinTypeMatches(chain.contractAddress, target.coinType)) return { ok: false, blockReason: 'contract_mismatch' }
  if (info?.enableTrading !== true) return { ok: false, blockReason: 'trading_disabled' }
  const takerFeeBps = takerBps(info)
  return takerFeeBps ? { ok: true, takerFeeBps } : { ok: false, blockReason: 'unknown_fee_category' }
}
const positive = (n: number) => Number.isFinite(n) && n > 0
const afterFee = (value: number, bps: number) => value * (1 - bps / 10000)
function profit(quoteGross: number, takerFeeBps: number, tradeSizeUsd: number, suiGasUsd: number) {
  const netProceedsUsd = afterFee(quoteGross, takerFeeBps)
  const totalCostUsd = tradeSizeUsd + suiGasUsd
  const rebalanceCostUsd = tradeSizeUsd * REBALANCE_AMORTIZATION_BPS / 10000
  const netProfitUsdRaw = netProceedsUsd - totalCostUsd
  const netProfitUsdWithRebalance = netProfitUsdRaw - rebalanceCostUsd
  return {
    quoteGross,
    netProceedsUsd,
    totalCostUsd,
    rebalanceCostUsd,
    netProfitUsdRaw,
    netProfitUsdWithRebalance,

    netProfitBpsRaw: netProfitUsdRaw / tradeSizeUsd * 10000,
    netProfitBpsWithRebalance: netProfitUsdWithRebalance / tradeSizeUsd * 10000
  }
}
const feeOk = (n: unknown): n is number => typeof n === 'number' && Number.isFinite(n) && n >= 0
// Path 2 returns SUI by buying it back with the sale proceeds and withdrawing it, so both return-leg costs are deducted.
function returnLeg(proceeds: number, size: number, buybackBps: number, withdrawalUsd: number) {
  const suiBuybackFeeUsd = proceeds * buybackBps / 10000
  const returnLegCostUsd = suiBuybackFeeUsd + withdrawalUsd
  return { suiBuybackFeeUsd, suiWithdrawalFeeUsd: withdrawalUsd, returnLegCostUsd,
    returnLegCostBps: returnLegCostUsd / size * 10000 }
}
function deductReturn<T extends { netProfitUsdRaw: number; netProfitUsdWithRebalance: number }>(p: T, cost: number, size: number) {
  const netProfitUsdRaw = p.netProfitUsdRaw - cost
  const netProfitUsdWithRebalance = p.netProfitUsdWithRebalance - cost
  return { ...p, netProfitUsdRaw, netProfitUsdWithRebalance,
    netProfitBpsRaw: netProfitUsdRaw / size * 10000, netProfitBpsWithRebalance: netProfitUsdWithRebalance / size * 10000 }
}
export function evaluatePath2({ token, gate, bids, tradeSizeUsd, suiPriceUsd, tokenOutDex, dexProtocols = [], minEdgeBps = 50,
  suiBuybackTakerFeeBps, suiWithdrawalFeeSui }: Path2Input) {
  const common = { token, tradeSizeUsd, tokenOutDex, dexProtocols }
  const blocked = (blockReason: string) => ({ ...common, status: 'blocked', triggered: false, blockReason } as const)
  if (!gate.ok) return blocked(gate.blockReason)
  if (!positive(suiPriceUsd) || !positive(tradeSizeUsd) || !positive(tokenOutDex)) return blocked('invalid_quote')
  if (!feeOk(suiBuybackTakerFeeBps) || !feeOk(suiWithdrawalFeeSui)) return blocked('return_cost_unavailable')
  const sale = walkOrderbookSellBase(bids, tokenOutDex)
  if (!sale.ok) return blocked(sale.blockReason)
  const suiGasUsd = SUI_GAS_SUI * suiPriceUsd
  const gross = profit(sale.quoteGross, gate.takerFeeBps, tradeSizeUsd, suiGasUsd)
  const leg = returnLeg(gross.netProceedsUsd, tradeSizeUsd, suiBuybackTakerFeeBps, suiWithdrawalFeeSui * suiPriceUsd)
  const result = deductReturn(gross, leg.returnLegCostUsd, tradeSizeUsd)
  return {
    ...common,
    ...result,
    ...leg,
    status: 'ok' as const,
    suiGasUsd,
    takerFeeBps: gate.takerFeeBps,
    suiBuybackTakerFeeBps,
    kucoinBidVwap: sale.vwapPrice,
    triggered: result.netProfitBpsRaw >= minEdgeBps
  }
}
export function evaluatePath2Settlement(t: Path2Evaluation, bids: Levels, delaySec: number, checkedAt: string) {
  const common = { token: t.token, tradeSizeUsd: t.tradeSizeUsd, delaySec, checkedAt }
  const blocked = (blockReason: string) => ({ ...common, status: 'blocked', blockReason, wonRaw: false, wonWithRebalance: false } as const)
  if (t.status === 'blocked') return blocked(t.blockReason)
  const sale = walkOrderbookSellBase(bids, t.tokenOutDex)
  if (!sale.ok) return blocked(sale.blockReason)
  const gross = profit(sale.quoteGross, t.takerFeeBps, t.tradeSizeUsd, t.suiGasUsd)
  const leg = returnLeg(gross.netProceedsUsd, t.tradeSizeUsd, t.suiBuybackTakerFeeBps, t.suiWithdrawalFeeUsd)
  const p = deductReturn(gross, leg.returnLegCostUsd, t.tradeSizeUsd)
  return {
    ...common,
    status: 'ok' as const,
    realizedNetProfitUsdRaw: p.netProfitUsdRaw,
    realizedNetProfitUsdWithRebalance: p.netProfitUsdWithRebalance,

    realizedNetProfitBpsRaw: p.netProfitBpsRaw,
    realizedNetProfitBpsWithRebalance: p.netProfitBpsWithRebalance,

    slippageDriftBps: p.netProfitBpsRaw - t.netProfitBpsRaw,
    wonRaw: p.netProfitUsdRaw > 0,
    wonWithRebalance: p.netProfitUsdWithRebalance > 0
  }
}

export function prepareBuy({ token, gate, tradeSizeUsd, suiPriceUsd, asks, withdrawalMinFeeTokens, withdrawalMinSize }: BuyInput) {
  const common = { token, tradeSizeUsd }
  const blocked = (blockReason: string) => ({ ...common, status: 'blocked', executable: false, blockReason } as const)
  if (!gate.ok) return blocked(gate.blockReason)
  if (!positive(suiPriceUsd) || ![withdrawalMinFeeTokens, withdrawalMinSize].every(n => Number.isFinite(n) && n >= 0)) return blocked('invalid_metadata')
  const buy = walkOrderbookBuyQuote(asks, tradeSizeUsd)
  if (!buy.ok) return blocked(buy.blockReason)
  const tokenBoughtKuCoin = afterFee(buy.baseGross, gate.takerFeeBps)
  if (tokenBoughtKuCoin < withdrawalMinSize) return blocked('below_withdrawal_min_size')
  const netTokenToDex = tokenBoughtKuCoin - withdrawalMinFeeTokens
  if (netTokenToDex <= 0) return blocked('withdrawal_fee_exceeds_balance')
  const withdrawalFeeUsd = withdrawalMinFeeTokens * buy.vwapPrice
  const withdrawalFeeBps = withdrawalFeeUsd / tradeSizeUsd * 10000
  const breakevenSpreadBps = gate.takerFeeBps + withdrawalFeeBps + SUI_GAS_SUI * suiPriceUsd / tradeSizeUsd * 10000
  return {
    ...common,
    status: 'ok' as const,
    tokenBoughtKuCoin,
    netTokenToDex,
    withdrawalMinFeeTokens,
    kucoinAskVwap: buy.vwapPrice,
    withdrawalFeeUsd,
    withdrawalFeeBps,
    breakevenSpreadBps,
    breakevenSpreadRoundTripBps: breakevenSpreadBps + SUI_USDT_TAKER_FEE_BPS
  }
}
export function evaluatePath1(input: BuyInput & { dexSuiOut: number }) {
  const buy = { ...prepareBuy(input), dexProtocols: input.dexProtocols ?? [] }
  if (buy.status === 'blocked') return buy
  const { dexSuiOut, suiPriceUsd, tradeSizeUsd } = input
  if (!positive(dexSuiOut)) return { ...buy, status: 'blocked', blockReason: 'invalid_quote', executable: false } as const
  const suiNetOut = dexSuiOut - SUI_GAS_SUI
  const keepSuiValueUsd = suiNetOut * suiPriceUsd
  const sell = input.suiBids === undefined ? undefined : walkOrderbookSellBase(input.suiBids, dexSuiOut)
  if (sell && !sell.ok) return { ...buy, status: 'blocked', blockReason: sell.blockReason, executable: false } as const
  const suiFee = input.suiTakerFeeBps ?? SUI_USDT_TAKER_FEE_BPS
  // Gas comes from the wallet reserve, so the full credited lot reaches the bid book.
  const roundTripUsdtValueUsd = sell
    ? afterFee(sell.quoteGross, suiFee) - SUI_GAS_SUI * suiPriceUsd
    : afterFee(keepSuiValueUsd, SUI_USDT_TAKER_FEE_BPS)
  const netProfitUsdKeepSui = keepSuiValueUsd - tradeSizeUsd
  const netProfitUsdRoundTripUsdt = roundTripUsdtValueUsd - tradeSizeUsd
  return {
    ...buy,
    ...(sell && { suiBidVwap: sell.vwapPrice, breakevenSpreadRoundTripBps: buy.breakevenSpreadBps + suiFee }),
    dexSuiOut,
    suiNetOut,
    keepSuiValueUsd,
    roundTripUsdtValueUsd,
    netProfitUsdKeepSui,
    netProfitUsdRoundTripUsdt,

    netProfitBpsKeepSui: netProfitUsdKeepSui / tradeSizeUsd * 10000,
    netProfitBpsRoundTripUsdt: netProfitUsdRoundTripUsdt / tradeSizeUsd * 10000,
    executable: (sell ? netProfitUsdRoundTripUsdt : netProfitUsdKeepSui) > 0
  }
}

function stats(rows: PaperLatencyCheck[]) {
  const valid = rows.filter(r => r.status === 'ok')
  const raw = valid.map(r => r.realizedNetProfitBpsRaw).sort((a, b) => a - b)
  const n = valid.length
  const sum = (values: number[]) => values.reduce((a, b) => a + b, 0)
  const avg = (values: number[]) => n ? sum(values) / n : null
  return {
    count: rows.length,
    blocked: rows.length - n,

    winRateRaw: rows.length ? rows.filter(r => r.wonRaw).length / rows.length : null,

    winRateWithRebalance: rows.length ? rows.filter(r => r.wonWithRebalance).length / rows.length : null,

    avgNetBpsRaw: avg(raw),
    medianNetBpsRaw: n ? (raw[Math.floor((n - 1) / 2)] + raw[Math.floor(n / 2)]) / 2 : null,

    avgNetBpsWithRebalance: avg(valid.map(r => r.realizedNetProfitBpsWithRebalance)),

    avgSlippageDriftBps: avg(valid.map(r => r.slippageDriftBps)),

    totalPaperUsdRaw: sum(valid.map(r => r.realizedNetProfitUsdRaw)),

    totalPaperUsdWithRebalance: sum(valid.map(r => r.realizedNetProfitUsdWithRebalance))
  }
}
function byDelay(rows: PaperLatencyCheck[]) {
  return Object.fromEntries([...new Set(rows.map(r => r.delaySec))].map(d => [d, stats(rows.filter(r => r.delaySec === d))]))
}
export function aggregatePaperLatencySummary(signals: Path2Evaluation[], settlements: PaperLatencyCheck[], path1Signals: Path1Evaluation[]) {
  const tokens = new Set([...signals, ...settlements, ...path1Signals].map(r => r.token))
  return {
    signalCount: signals.filter(s => s.triggered).length,
    settlementCount: settlements.length,
    path1Count: path1Signals.length,
    path1Executable: path1Signals.filter(s => s.executable).length,

    byDelay: byDelay(settlements),
    byToken: Object.fromEntries([...tokens].map(token => [token, byDelay(settlements.filter(r => r.token === token))]))
  }
}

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

export function evaluateQuote(input: Context, target: Target, path: 1 | 2, raw: bigint) {
  const result = path === 1 ? evaluatePath1({ ...input, dexSuiOut: Number(raw) / 1e9 })
    : evaluatePath2({ ...input, tokenOutDex: Number(raw) / 10 ** target.decimals })
  if (result.status !== 'ok') return null
  const price = Number((path === 1 ? input.asks : input.bids)[0][0])
  const slippageBps = ('kucoinBidVwap' in result ? 1 - result.kucoinBidVwap / price : result.kucoinAskVwap / price - 1) * 10000
  const edge = 'netProfitBpsRaw' in result ? result.netProfitBpsRaw : result.netProfitUsdRoundTripUsdt / input.tradeSizeUsd * 10000
  const scanEdge = 'netProfitBpsRaw' in result || input.suiBids !== undefined ? edge : result.netProfitBpsRoundTripUsdt
  if ('suiBidVwap' in result && result.suiBidVwap !== undefined && input.suiBids) {
    const suiSellPrice = Number(input.suiBids[0][0])
    const suiSellSlippageBps = (1 - result.suiBidVwap / suiSellPrice) * 10000
    return { price, slippageBps, edge, scanEdge, suiSellPrice, suiSellSlippageBps }
  }
  return { price, slippageBps, edge, scanEdge, ...('netProceedsUsd' in result ? { netProceedsUsd: result.netProceedsUsd } : {}) }
}
