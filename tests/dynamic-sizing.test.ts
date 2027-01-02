import { withTempDir } from './tempDir.ts'
import test from 'node:test'
import assert from 'node:assert/strict'
import {
  DEFAULT_SIZING_CONFIG,
  fillableDepthUsd,
  filterTiersByDepth,
  generateCandidateTiers,
  passesDepthSafety,
  selectOptimalTier,
  upperBoundEdgeBps,
  validateSizingConfig,
} from '../src/core/dynamicSizing.ts'
import { assertTransfers } from '../src/execution/corridor/transferRecheck.ts'
import { scan } from '../src/execution/corridor/watchScanner.ts'
import { runWatchLoop, type WatchDeps, type WatchOptions } from '../src/execution/corridor/index.ts'
import * as clients from '../src/strategies/kucoin-sui-arb/clients.ts'
import { KUCOIN_SUI_TARGETS, SUI_TOKEN } from '../src/strategies/kucoin-sui-arb/tokens.ts'

const target = KUCOIN_SUI_TARGETS[0] // NAVX (9 decimals)
const baseChain = {
  chainId: 'sui',
  isDepositEnabled: true,
  isWithdrawEnabled: true,
  withdrawalMinFee: '0.01',
  withdrawalMinSize: '1',
}

function makeApi(overrides: Partial<typeof clients> = {}): typeof clients {
  return {
    ...clients,
    fetchKucoinMidPrice: async () => 1,
    fetchKucoinCurrencySui: async (s: string) => ({
      ...baseChain,
      contractAddress: s === 'SUI' ? SUI_TOKEN.coinType : target.coinType,
    }),
    fetchKucoinSymbol: async () => ({
      enableTrading: true,
      feeCategory: 1,
      baseIncrement: '0.0001',
      minFunds: '1',
    }),
    fetchKucoinOrderbook: async () => ({
      asks: [[1, 10000]],
      bids: [[1, 10000]],
    }),
    fetchAftermathQuote: async (_from, _to, amount) => ({
      protocols: ['Cetus'],
      coinOutRaw: amount * 102n / 100n,
    }),
    ...overrides,
  } as typeof clients
}

test('fillableDepthUsd sums only levels within depthBandBps for asks and bids', () => {
  // Asks: bestAsk = 1.00, 150 bps limit = 1.015
  assert.equal(fillableDepthUsd([[1.0, 40], [1.01, 20], [1.02, 500]], 'asks', 150), 40 + 20.2)
  // Bids: bestBid = 1.00, 150 bps limit = 0.985
  assert.equal(fillableDepthUsd([[1.0, 30], [0.99, 20], [0.98, 500]], 'bids', 150), 30 + 19.8)
  // Malformed or unsorted books fail closed with 0 depth
  assert.equal(fillableDepthUsd([], 'asks', 150), 0)
  for (const [case0, case1] of [[1.01, 'asks'], [0.99, 'bids']] as const) assert.equal(fillableDepthUsd([[case0, 100], [1.0, 100]], case1, 150), 0, 'case: ' + [case0, case1].map(String).join(', '))
})

test('generateCandidateTiers produces clean deduplicated tiers respecting floor and cap', () => {
  for (const [case0, case1, case2, case3] of [[100, 25, 50, 75], [50, 12.5, 25, 37.5]] as const) assert.deepEqual(generateCandidateTiers(case0, 5), [case1, case2, case3, case0], 'case: ' + [case0, case1, case2, case3].map(String).join(', '))
  assert.deepEqual(generateCandidateTiers(100, 30), [50, 75, 100])
  assert.deepEqual(generateCandidateTiers(10, 8), [10])
  assert.deepEqual(generateCandidateTiers(4, 5), [])
})

test('filterTiersByDepth and validateSizingConfig enforce safety multiplier bounds', () => {
  const tiers = [25, 50, 75, 100]
  // $60 depth at 1.5x => max safe = $40 => only $25 passes
  const stepped = filterTiersByDepth(tiers, [[1.0, 60], [1.05, 500]], 1, DEFAULT_SIZING_CONFIG)
  assert.equal(stepped.availableDepthUsd, 60)
  assert.equal(stepped.maxSafeUsd, 40)
  assert.deepEqual(stepped.passingTiers, [25])
  assert.deepEqual(stepped.rejectedTiers, [50, 75, 100])
  assert.equal(stepped.blockReason, undefined)

  // $30 depth at 1.5x => max safe = $20 => none of [25,50,75,100] pass
  const blocked = filterTiersByDepth(tiers, [[1.0, 30], [1.05, 500]], 1, DEFAULT_SIZING_CONFIG)
  assert.deepEqual(blocked.passingTiers, [])
  assert.equal(blocked.blockReason, 'insufficient_depth_safety')
  for (const [case0, case1] of [[37.5, true], [37.4, false]] as const) assert.equal(passesDepthSafety(case0, 25, 1.5), case1, 'case: ' + [case0, case1].map(String).join(', '))

  assert.throws(() => validateSizingConfig({ depthSafetyMultiplier: 0.9 }), /invalid_depth_safety_multiplier/)
  assert.throws(() => validateSizingConfig({ depthBandBps: 0 }), /invalid_depth_band_bps/)
  assert.throws(() => validateSizingConfig({ tierFractions: [] }), /invalid_tier_fractions/)
})

test('selectOptimalTier short-circuits clearly unprofitable tokens in 1 call and honors fixed-fee amortization', async () => {
  const calls1: number[] = []
  const unprofitable = await selectOptimalTier({
    passingTiers: [25, 50, 75, 100],
    minEdgeBps: 50,
    fixedCostUsd: 0.05,
    evaluate: async usd => {
      calls1.push(usd)
      return { choice: { asset: 'a', path: 1, usd, profit: -0.01 * usd, edge: -100, legs: [] } }
    },
  })
  assert.deepEqual(calls1, [25])
  assert.equal(unprofitable.shortCircuited, true)
  assert.equal(unprofitable.winner, undefined)

  // Amortizing $0.50 from $25 to $100 adds 150 bps to the probe, plus the 25 bps margin.
  assert.equal(upperBoundEdgeBps(-80, 25, 100, 0.5), 95)
  const calls2: number[] = []
  const amortized = await selectOptimalTier({
    passingTiers: [25, 50, 75, 100],
    minEdgeBps: 50,
    fixedCostUsd: 0.5,
    evaluate: async usd => {
      calls2.push(usd)
      const edge = 120 - (0.5 / usd) * 10000
      return { choice: { asset: 'a', path: 2, usd, profit: edge * usd / 10000, edge, legs: [] } }
    },
  })
  assert.deepEqual(calls2, [25, 50, 75, 100])
  assert.equal(amortized.shortCircuited, false)
  assert.equal(amortized.winner?.usd, 100)
})

test('thin-book Path 1: large tiers blocked by depth safety, steps down to $25 positive netUsd in 1 DEX call', async () => {
  let dexCalls = 0
  const api = makeApi({
    fetchKucoinOrderbook: async s => s === 'SUI-USDT'
      ? { asks: [[1, 10000]], bids: [[1, 10000]] }
      // Only $60 depth within 150 bps; $500 sits 500 bps away
      : { asks: [[1.0, 60], [1.05, 500]], bids: [[0.99, 10000]] },
    fetchAftermathQuote: async (_from, _to, amount) => {
      dexCalls++
      return { protocols: ['Cetus'], coinOutRaw: amount * 103n / 100n }
    },
  })
  const report = await scan([target], [1], 100, 50, api, new AbortController().signal, new Map(), 1)
  assert.equal(dexCalls, 1)
  assert.equal(report.winnerByPath[1]?.usd, 25)
  assert.ok((report.winnerByPath[1]?.profit ?? 0) > 0)
  assert.ok((report.winnerByPath[1]?.edge ?? 0) >= 50)
})

test('thin DEX pool (Path 1 & Path 2): large tier negative from price impact, selects profitable smaller tier', async () => {
  const api = makeApi({
    fetchAftermathQuote: async (_from, _to, amount) => {
      // Price impact model: small swaps (<30) get +2.5% edge, mid (~50) get +0.9%, large (>=75) get -1.5%
      const tokens = Number(amount) / 1e9
      const mult = tokens <= 30 ? 1025n : tokens <= 55 ? 1009n : 985n
      return { protocols: ['Cetus'], coinOutRaw: amount * mult / 1000n }
    },
  })
  const report = await scan([target], [1, 2], 100, 50, api, new AbortController().signal, new Map(), 1)
  assert.equal(report.winnerByPath[1]?.usd, 25)
  assert.ok((report.winnerByPath[1]?.profit ?? 0) > 0)
  assert.equal(report.winnerByPath[2]?.usd, 25)
  assert.ok((report.winnerByPath[2]?.profit ?? 0) > 0)
})

test('thick-book token (Path 1 & Path 2): selects $100 highest netUsd even when $25 has slightly higher edgeBps', async () => {
  const api = makeApi({
    fetchAftermathQuote: async (_from, _to, amount) => {
      const tokens = Number(amount) / 1e9
      // $25 gets +150 bps ($0.375), $100 gets +130 bps ($1.30) -> $100 wins on netUsd
      const mult = tokens <= 30 ? 1015n : tokens <= 55 ? 1014n : tokens <= 80 ? 10135n : 1013n
      const denom = mult > 10000n ? 10000n : 1000n
      return { protocols: ['Cetus'], coinOutRaw: amount * mult / denom }
    },
  })
  const report = await scan([target], [1, 2], 100, 50, api, new AbortController().signal, new Map(), 1)
  for (const caseValue of [1, 2] as const) assert.equal(report.winnerByPath[caseValue]?.usd, 100, 'case: ' + String(caseValue))
  for (const caseValue of [1, 2] as const) assert.ok((report.winnerByPath[caseValue]?.profit ?? 0) > 0.8, 'case: ' + String(caseValue))
})

test('insufficient depth safety across all tiers rejects cleanly with 0 DEX calls (Path 1 & Path 2)', async () => {
  let dexCalls = 0
  const api = makeApi({
    fetchKucoinOrderbook: async s => s === 'SUI-USDT'
      ? { asks: [[1, 10000]], bids: [[1, 10000]] }
      // Only $20 depth within 150 bps; smallest tier $25 needs $37.5 at 1.5x
      : { asks: [[1.0, 20], [1.05, 500]], bids: [[1.0, 20], [0.95, 500]] },
    fetchAftermathQuote: async (_from, _to, amount) => {
      dexCalls++
      return { protocols: ['Cetus'], coinOutRaw: amount * 110n / 100n }
    },
  })
  const report = await scan([target], [1, 2], 100, 50, api, new AbortController().signal, new Map(), 1)
  assert.equal(dexCalls, 0)
  assert.equal(report.depthBlocked, 2)
  for (const caseValue of [1, 2] as const) assert.equal(report.winnerByPath[caseValue], undefined, 'case: ' + String(caseValue))
})

test('Path 2 return-leg SUI withdrawal fee amortizes on larger tier without false short-circuit', async () => {
  const api = makeApi({
    fetchKucoinMidPrice: async () => 2,
    fetchKucoinCurrencySui: async s => s === 'SUI'
      // 0.25 SUI withdrawal fee * $2 = $0.50 fixed return-leg cost
      ? { ...baseChain, contractAddress: SUI_TOKEN.coinType, withdrawalMinFee: '0.25', withdrawalMinSize: '0.5' }
      : { ...baseChain, contractAddress: target.coinType },
    fetchKucoinOrderbook: async s => s === 'SUI-USDT'
      ? { asks: [[2, 10000]], bids: [[2, 10000]] }
      : { asks: [[1, 10000]], bids: [[1, 10000]] },
    fetchAftermathQuote: async (_from, _to, amount) => {
      // Input is SUI ($2 each), output is token ($1 each) with +1.5% gross spread -> 2.03 tokens per SUI
      // At $25: +1.5% gross ($0.375) - $0.50 SUI withdrawal fee - taker fees < 0
      // At $100: +1.5% gross ($1.50) - $0.50 SUI withdrawal fee - taker fees (~$0.20) = ~$0.80 (~80 bps >= 50)
      return { protocols: ['Cetus'], coinOutRaw: amount * 203n / 100n }
    },
  })
  const report = await scan([target], [2], 100, 50, api, new AbortController().signal, new Map(), 1)
  assert.equal(report.winnerByPath[2]?.usd, 100)
  assert.ok((report.winnerByPath[2]?.edge ?? 0) >= 50)
})

test('routine unprofitable scan short-circuits to 1 DEX call per (token, path)', async () => {
  const fiveTargets = KUCOIN_SUI_TARGETS.slice(0, 5)
  let dexCalls = 0
  const api = makeApi({
    fetchKucoinCurrencySui: async s => ({
      ...baseChain,
      contractAddress: s === 'SUI' ? SUI_TOKEN.coinType : fiveTargets.find(t => t.symbol === s)!.coinType,
    }),
    fetchAftermathQuote: async (from, to, amount) => {
      dexCalls++
      const dec = (coin: string) => coin === SUI_TOKEN.coinType ? 9 : fiveTargets.find(t => t.coinType === coin)!.decimals
      const scale = 10n ** BigInt(Math.abs(dec(to) - dec(from)))
      const base = dec(to) >= dec(from) ? amount * scale : amount / scale
      // Clearly unprofitable (-2% spread)
      return { protocols: ['Cetus'], coinOutRaw: base * 98n / 100n }
    },
  })
  const report = await scan(fiveTargets, [1, 2], 100, 50, api, new AbortController().signal, new Map(), 2)
  assert.equal(dexCalls, fiveTargets.length * 2)
  for (const caseValue of [1, 2] as const) assert.equal(report.winnerByPath[caseValue], undefined, 'case: ' + String(caseValue))
})

test('runWatchLoop dispatches stepped-down optimal size and logs bestUsd + depthBlocked', async () => {
  const logs: string[] = []
  const dispatched: number[] = []
  const o: WatchOptions = {
    ledgerPath: withTempDir('watch-sizing-') + '/ledger',
    maxTicks: 1,
    paths: [1],
    usd: 100,
    minEdgeBps: 50,
    maxSlippageBps: 50,
    depthSafetyMultiplier: 1.5,
    depthBandBps: 150,
    live: false,
    disableCircuitBreaker: false,
  }
  const d: WatchDeps = {
    discoverTargets: async () => [target],
    publicClients: {
      fetchKucoinCurrencySui: async s => ({
        ...baseChain,
        contractAddress: s === 'SUI' ? SUI_TOKEN.coinType : target.coinType,
      }),
      fetchKucoinSymbol: async () => ({ enableTrading: true, feeCategory: 1, baseIncrement: '0.0001', minFunds: '1' }),
      fetchKucoinOrderbook: async () => ({ asks: [[1.0, 60], [1.05, 500]], bids: [[0.99, 10000]] }),
      fetchKucoinMidPrice: async () => 1,
      fetchAftermathQuote: async (_from, _to, amount) => ({ protocols: ['Cetus'], coinOutRaw: amount * 103n / 100n }),
    },
    executePath1: async r => {
      dispatched.push(r.usd)
      return { tradeId: r.tradeId!, path: 1, symbol: r.symbol, usd: r.usd, dryRun: true, at: Date.now(), state: 'planned' }
    },
    sleep: async () => {},
    log: s => logs.push(s),
  }
  await runWatchLoop(o, d)
  assert.deepEqual(dispatched, [25])
  const tick = logs.map(s => JSON.parse(s)).find(e => e.event === 'watch_tick')
  assert.equal(tick.bestUsd, 25)
  assert.equal(tick.depthBlocked, 0)
})

test('scan caches native and token status for 30s, while transfer checks always read live', async () => {
  const cache = new Map()
  let now = 0, enabled = true, calls = 0
  const api = makeApi({
    fetchKucoinCurrencySui: async symbol => {
      calls++
      return { ...baseChain, isDepositEnabled: enabled, contractAddress: symbol === 'SUI' ? SUI_TOKEN.coinType : target.coinType }
    },
  })
  const tick = () => scan([target], [1, 2], 100, 50, api, new AbortController().signal, cache, 2, true, { now: () => now })
  assert.ok((await tick()).winnerByPath[2])
  enabled = false
  now = 29_999
  assert.ok((await tick()).winnerByPath[2])
  assert.equal(calls, 2)
  await assert.rejects(assertTransfers(api, target, 2, false), /token_transfer_disabled/)
  assert.equal(calls, 4)
  now++
  assert.deepEqual((await tick()).suspended, [target.symbol])
  enabled = true
  assert.deepEqual((await tick()).suspended, [target.symbol])
  assert.equal(calls, 6)
  now += 30_000
  assert.ok((await tick()).winnerByPath[2])
})

test('failed or missing network reads are retried on the next scan', async () => {
  let calls = 0
  const api = makeApi({
    fetchKucoinCurrencySui: async () => {
      if (++calls === 1) throw Error('unavailable')
      if (calls === 2) return null
      return { ...baseChain, contractAddress: target.coinType }
    },
  })
  const cache = new Map()
  const tick = () => scan([target], [1], 100, 50, api, new AbortController().signal, cache, 1)
  assert.equal((await tick()).failedAssets, 1)
  assert.equal((await tick()).winnerByPath[1], undefined)
  assert.ok((await tick()).winnerByPath[1])
  assert.ok((await tick()).winnerByPath[1])
  assert.equal(calls, 3)
})
