import test from 'node:test'
import assert from 'node:assert/strict'
import * as arb from '../src/strategies/kucoin-sui-arb/index.ts'
import { estimateReplenishEdge, fetchSuiReplenishMarket } from '../src/execution/kucoin-sui/suiReplenishPlan.ts'
import { planMarketQuote, marketRules } from '../src/execution/kucoin-sui/marketPlan.ts'

const target = arb.KUCOIN_SUI_TARGETS[0]
const gate = arb.validateTokenGate(target, {
  chainId: 'SUI', contractAddress: target.coinType, isDepositEnabled: true, isWithdrawEnabled: true,
  withdrawalMinFee: '1', withdrawFeeRate: '0', withdrawalMinSize: '2'
}, { enableTrading: true, feeCategory: 1 })
const suiPriceUsd = 0.54
const near = (actual: number, expected: number, eps = 1e-6) =>
  assert.ok(Math.abs(actual - expected) < eps, actual + ' vs ' + expected)

// Bid book deep enough that the sale VWAP is exactly the bid.
function spread(tradeSizeUsd: number, preReturnBps: number, fees: { buy: number; withdrawSui: number }) {
  const gas = 0.0035 * suiPriceUsd
  const proceeds = tradeSizeUsd * (1 + preReturnBps / 10000) + gas
  const quoteGross = proceeds / 0.999
  return arb.evaluatePath2({
    token: 'TURBOS', gate, tradeSizeUsd, suiPriceUsd, tokenOutDex: 100, bids: [[quoteGross / 100, 1000]],
    suiBuybackTakerFeeBps: fees.buy, suiWithdrawalFeeSui: fees.withdrawSui
  })
}

test('Path 2 $42 with +72 bps before the return leg is rejected after KuCoin 0.5 SUI withdrawal and buy-back fee', () => {
  const t = spread(42, 72, { buy: 10, withdrawSui: 0.5 })
  assert.equal(t.status, 'ok')
  if (t.status !== 'ok') return
  near(t.suiWithdrawalFeeUsd, 0.27)
  near(t.suiWithdrawalFeeUsd / 42 * 10000, 64.2857, 1e-3)
  near(t.returnLegCostBps, (t.suiBuybackFeeUsd + 0.27) / 42 * 10000)
  assert.ok(t.suiBuybackFeeUsd / 42 * 10000 > 9.9 && t.suiBuybackFeeUsd / 42 * 10000 < 10.2)
  near(t.netProfitBpsRaw, 72 - t.returnLegCostBps, 1e-6)
  assert.ok(t.netProfitBpsRaw < 0, String(t.netProfitBpsRaw))
  assert.equal(t.triggered, false)
})

test('Path 2 same +72 bps spread on $100 or on Gate 0.0896 SUI deducts the exact proportional return cost', () => {
  const big = spread(100, 72, { buy: 10, withdrawSui: 0.5 })
  const gateCase = spread(42, 72, { buy: 10, withdrawSui: 0.0896 })
  assert.ok(big.status === 'ok' && gateCase.status === 'ok')
  if (big.status !== 'ok' || gateCase.status !== 'ok') return
  near(big.suiWithdrawalFeeUsd, 0.27)
  near(big.suiWithdrawalFeeUsd / 100 * 10000, 27)
  near(big.netProfitBpsRaw, 72 - big.returnLegCostBps)
  assert.ok(big.netProfitBpsRaw > 30 && big.netProfitBpsRaw < 36, String(big.netProfitBpsRaw))
  near(gateCase.suiWithdrawalFeeUsd, 0.0896 * suiPriceUsd)
  near(gateCase.suiWithdrawalFeeUsd / 42 * 10000, 11.52, 1e-9)
  near(gateCase.netProfitBpsRaw, 72 - gateCase.returnLegCostBps)
  assert.ok(gateCase.netProfitBpsRaw > 50, String(gateCase.netProfitBpsRaw))
  assert.equal(gateCase.triggered, true)
})

test('Path 2 without live return-leg fees fails closed and Path 1 math is unchanged', () => {
  const missing = arb.evaluatePath2({ token: 'TURBOS', gate, tradeSizeUsd: 42, suiPriceUsd, tokenOutDex: 100, bids: [[1, 1000]] })
  assert.ok(missing.status === 'blocked' && missing.blockReason === 'return_cost_unavailable' && !missing.triggered)
  const buy = { token: 'NAVX', gate, tradeSizeUsd: 50, suiPriceUsd: 2, asks: [[2, 100]], withdrawalMinFeeTokens: 1,
    withdrawalMinSize: 1, dexSuiOut: 30 }
  const p1 = arb.evaluatePath1(buy)
  assert.ok(p1.status === 'ok')
  if (p1.status !== 'ok') return
  near(p1.netTokenToDex, 50 / 2 * 0.999 - 1)
  near(p1.roundTripUsdtValueUsd, (30 - 0.0035) * 2 * 0.999)
})

test('Path 2 settlement applies the same return-leg costs as the signal', () => {
  const t = spread(100, 72, { buy: 10, withdrawSui: 0.5 })
  assert.ok(t.status === 'ok')
  if (t.status !== 'ok') return
  const proceeds = 100 * 1.0072 + 0.0035 * suiPriceUsd
  const settled = arb.evaluatePath2Settlement(t, [[proceeds / 0.999 / 100, 1000]], 30, 'time')
  assert.ok(settled.status === 'ok')
  if (settled.status !== 'ok') return
  near(settled.realizedNetProfitBpsRaw, t.netProfitBpsRaw, 1e-6)
  near(settled.slippageDriftBps, 0, 1e-6)
})

test('live Path 2 plan feeds venue replenishment fees into evaluatePath2 without changing the replenish edge', async () => {
  const api = {
    fetchKucoinCurrencySui: async () => ({ chainId: 'sui', contractAddress: arb.SUI_TOKEN.coinType, precision: 8, withdrawPrecision: 8,
      isDepositEnabled: true, isWithdrawEnabled: true, withdrawalMinFee: '0.5', withdrawalMinSize: '1' }),
    fetchKucoinSymbol: async () => ({ enableTrading: true, feeCategory: 1, baseIncrement: '0.1', quoteIncrement: '0.0001' }),
    fetchKucoinOrderbook: async () => ({ bids: [[0.539, 1e6]], asks: [[0.541, 1e6]] })
  }
  const replenish = await fetchSuiReplenishMarket(api as never)
  assert.equal(replenish.withdrawFeeMist, 500_000_000n)
  const proceeds = 42.3
  const edge = estimateReplenishEdge(replenish, proceeds, 42 / suiPriceUsd)
  assert.ok(Number.isFinite(edge))
  const input = { token: target.symbol, gate, tradeSizeUsd: 42, suiPriceUsd, bids: [[1, 1e6]], asks: [[1, 1e6]],
    withdrawalMinFeeTokens: 1, withdrawalMinSize: 2 }
  const rules = marketRules({ enableTrading: true, feeCategory: 1, baseIncrement: '0.000001' }, target.decimals, true)
  const chain = { chainId: 'sui', isDepositEnabled: true, isWithdrawEnabled: true, withdrawalMinFee: '0', withdrawalMinSize: '0',
    withdrawPrecision: 6 } as never
  const planned = planMarketQuote({ scanOnly: true, path: 2, input, target, outputRaw: 10n ** BigInt(target.decimals) * 50n,
    rules, chain, replenish })
  const evaluated = arb.evaluatePath2({ ...input, tokenOutDex: 50, suiBuybackTakerFeeBps: replenish.takerFeeBps,
    suiWithdrawalFeeSui: Number(replenish.withdrawFeeMist) / 1e9 })
  assert.ok(evaluated.status === 'ok')
  if (evaluated.status !== 'ok') return
  // The execution edge stays the SUI-denominated replenishment estimate, which already prices the same return leg once.
  assert.equal(planned.edge, estimateReplenishEdge(replenish, evaluated.netProceedsUsd, 42 / suiPriceUsd))
  assert.equal(evaluated.suiWithdrawalFeeUsd, 0.27)
  assert.equal(evaluated.suiBuybackTakerFeeBps, replenish.takerFeeBps)
})
