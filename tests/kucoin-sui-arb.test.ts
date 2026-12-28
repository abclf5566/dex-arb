import { walkOrderbookBuyQuote, walkOrderbookSellBase } from '../src/core/orderbook.ts'
import test from 'node:test'
import assert from 'node:assert/strict'
import * as arb from '../src/strategies/kucoin-sui-arb/index.ts'
import { validateStrategyModule } from '../src/strategies/contract.ts'

const target = arb.KUCOIN_SUI_TARGETS[0]
const chain = {
  chainId: 'SUI',
  contractAddress: target.coinType,
  isDepositEnabled: true,
  isWithdrawEnabled: true,
  withdrawalMinFee: '1',
  withdrawFeeRate: '0',
  withdrawalMinSize: '2'
}
const info = { enableTrading: true, feeCategory: 1 }
const gate = arb.validateTokenGate(target, chain, info)
const input = { token: 'NAVX', gate, tradeSizeUsd: 100, suiPriceUsd: 2, tokenOutDex: 100, bids: [[1.01, 100]],
  suiBuybackTakerFeeBps: 0, suiWithdrawalFeeSui: 0 }
function near(actual: number, expected: number) { assert.ok(Math.abs(actual - expected) < 1e-8, actual + ' vs ' + expected) }

test('alert only and canonical gates', () => {
  assert.deepEqual(validateStrategyModule(arb, 'kucoin-sui-arb'), { ok: true, errors: [] })
  assert.equal(arb.liveTradingEnabled, false)
  assert.ok(arb.canonicalCoinTypeMatches('0x2::sui::SUI', arb.SUI_TOKEN.coinType))
  assert.ok(!arb.canonicalCoinTypeMatches('bad', 'bad'))
  for (const t of arb.KUCOIN_SUI_TARGETS) assert.equal(arb.normalizeSuiCoinType(t.coinType), t.coinType)
  assert.deepEqual([1, 2, 3, 4].map(arb.kucoinTakerFeeBpsFromCategory), [10, 20, 30, null])
  for (const change of [{ chainId: 'eth' }, { isDepositEnabled: false }, { isWithdrawEnabled: false }, { contractAddress: '0x2::sui::SUI' }])
    assert.equal(arb.validateTokenGate(target, { ...chain, ...change }, info).ok, false)
  for (const change of [{ enableTrading: false }, { feeCategory: 0 }])
    assert.equal(arb.validateTokenGate(target, chain, { ...info, ...change }).ok, false)
})
test('depth and VWAP', () => {
  assert.deepEqual(walkOrderbookBuyQuote([[1, 1], [2, 2]], 3), { ok: true, baseGross: 2, vwapPrice: 1.5, levelsUsed: 2 })
  const sale = walkOrderbookSellBase([[2, 1], [1, 2]], 2)
  assert.ok(sale.ok && sale.quoteGross === 3)
  assert.equal(walkOrderbookBuyQuote([[0, 1]], 1).ok, false)
  assert.equal(arb.evaluatePath2({ ...input, bids: [[2, 1]] }).triggered, false)
})
test('locked settlement and latency statistics', () => {
  const t = arb.evaluatePath2(input)
  assert.ok(t.triggered)
  near(t.netProfitUsdRaw, .892)
  near(t.netProfitBpsWithRebalance, 64.2)
  const check = (price: number, d = 30) => arb.evaluatePath2Settlement(t, [[price, 100]], d, 'time')
  const a = check(1.002), b = check(.998), c = check(1.01, 60)
  assert.ok(a.wonRaw && !a.wonWithRebalance)
  near(a.slippageDriftBps, -79.92)
  assert.equal(arb.evaluatePath2Settlement(t, [], 30, 'time').status, 'blocked')
  const summary = arb.aggregatePaperLatencySummary([t], [a, b, c], [])
  assert.equal(summary.byDelay[30].winRateRaw, .5)
  assert.equal(summary.byDelay[30].winRateWithRebalance, 0)
  near(summary.byDelay[30].medianNetBpsRaw!, -10.7)
  near(summary.byToken.NAVX[60].totalPaperUsdWithRebalance, .642)
})
test('withdrawal limits, breakeven and losses', () => {
  for (const tradeSizeUsd of [20, 50, 100]) {
    const buy = { ...input, tradeSizeUsd, asks: [[2, 100]], withdrawalMinFeeTokens: 1, withdrawalMinSize: 1, dexSuiOut: 60 }
    const p = arb.evaluatePath1(buy)
    assert.ok(p.executable)
    near(p.netTokenToDex, tradeSizeUsd / 2 * .999 - 1)
    near(p.withdrawalFeeUsd, 2)
    near(p.breakevenSpreadBps, 10 + 20070 / tradeSizeUsd)
    near(p.breakevenSpreadRoundTripBps, p.breakevenSpreadBps + 10)
    near(p.roundTripUsdtValueUsd, 119.993 * .999)
    const blocked = arb.evaluatePath1({ ...buy, withdrawalMinSize: 100 })
    assert.ok(blocked.status === 'blocked' && blocked.blockReason === 'below_withdrawal_min_size')
    for (const change of [{ withdrawalMinFeeTokens: 100 }, { dexSuiOut: 1 }, { asks: [] }])
      assert.equal(arb.evaluatePath1({ ...buy, ...change }).executable, false)
  }
})

import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

test('public scan skips mismatches and drains pending checks', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'rm012b-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const ledgerPath = join(dir, 'paper.jsonl')
  const amounts: string[] = []
  t.mock.method(globalThis, 'fetch', async (url: string, options: RequestInit) => {
    if (url.includes('trade-route')) {
      const body = JSON.parse(String(options.body))
      amounts.push(body.coinInAmount)
      return Response.json({ routes: [{ paths: [{ protocolName: 'Cetus' }] }], coinOut: { amount: '21000000000n' } })
    }
    const data = url.includes('currencies/SUI') ? { chains: [{ ...chain, withdrawalMinFee: '0.01' }] }
      : url.includes('currencies') ? { chains: [chain] } : url.includes('symbols') ? info : { asks: [['1', '100']], bids: [['1', '100']] }
    return Response.json({ code: '200000', data })
  })
  const result = await arb.runPaperMonitor({ sizes: [20], delaySec: [0], ledgerPath })
  assert.deepEqual(amounts, ['20000000000n', '18980000000n'])
  assert.equal(result.summary.signalCount, 1)
  assert.equal(result.settlements.length, 1)
  const lines = readFileSync(ledgerPath, 'utf8').trim().split('\n')
  assert.equal(lines.length, 12)
  assert.equal(JSON.parse(lines.at(-1)!).kind, 'run_summary')
  for (const path of [result.rounds[0].path1, result.rounds[0].path2]) {
    assert.deepEqual(path.find(row => row.token === target.symbol)?.dexProtocols, ['Cetus'])
  }
})

test('raw units truncate fractions and support large TURBOS quantities', () => {
  assert.equal(arb.toRawUnits(12345678.1234567, 9), 12345678123456700n)
  assert.equal(arb.toRawUnits(1.239, 2), 123n)
  assert.equal(arb.toRawUnits(1e-9, 9), 1n)
  for (const amount of [0, -1, NaN, Infinity]) assert.equal(arb.toRawUnits(amount, 9), 0n)
})
