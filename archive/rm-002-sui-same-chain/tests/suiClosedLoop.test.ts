import {dryPaths} from './dryPaths.ts'
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, writeFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Transaction } from '@mysten/sui/transactions'
import type { SuiGraphQLClient } from '@mysten/sui/graphql'
import { buildSuiAddressBalancePtb as build, simulateAddressBalancePtb as simulate } from '../src/execution/sui/ptbBuilder.ts'
import { preflightSuiPlan as check } from '../src/execution/sui/executor.ts'
import { loadWalletsConfig } from '../src/execution/sui/walletKey.ts'
import { Ledger } from '../src/ledger/accounting.ts'
import { runClosedLoopCycle as cycle, runWatchLoop } from '../src/scanners/sui/closedLoop.ts'
import { SUI, USDC, DEEP } from '../src/scanners/sui/tokensAndSpec.ts'
import * as sui from '../src/strategies/sui-ptb-sui-base/index.ts'
import * as usdc from '../src/strategies/sui-ptb-usdc-base/index.ts'

const input = { sender: '0x1', baseCoinType: '0x2::sui::SUI', coinTypes: [SUI.coinType], amountBase: 0.001 }
test('withdraw, redeem, wrap and return without gas coin inputs', () => {
  const { tx, metadata } = build({ ...input, appendArbitrageLegs(ctx) {
    assert.equal(ctx.amountRaw, 1000000n)
    return ctx.workingCoin
  } })
  assert.ok(tx instanceof Transaction)
  assert.equal(metadata.baseCoinType, SUI.coinType)
  assert.equal(metadata.fundingMode, 'address_balance')
  assert.equal(metadata.usesGasSplit, false)
  const data = tx.getData()
  assert.equal(data.inputs[0].$kind, 'FundsWithdrawal')
  assert.deepEqual(data.commands.map(c => c.MoveCall?.function), ['redeem_funds','from_balance','into_balance','send_funds'])
  assert.doesNotMatch(JSON.stringify(data), /GasCoin|SplitCoins/)
  for (const amountBase of [0, -1, Infinity, NaN, 1e-12]) assert.throws(() => build({ ...input, amountBase }))
  for (const coinTypes of [[], [USDC.coinType], [...input.coinTypes, 'SUI']]) assert.throws(() => build({ ...input, coinTypes }))
  assert.throws(() => build({ ...input, appendArbitrageLegs({ tx }) {
    const data = tx.getData()
    data.commands.push({ $kind: 'SplitCoins', SplitCoins: { coin: { $kind: 'GasCoin', GasCoin: true }, amounts: [] } })
    tx.getData = () => data
  } }), /address_balance_required/)
  assert.throws(() => build({ ...input, sender: 'bad' }))
  assert.throws(() => build({ ...input, fundingMode: 'coin_object' as never }), /address_balance_required/)
})

test('plugins pin base and strategy', () => {
  for (const [plugin, other] of [[sui, usdc], [usdc, sui]]) {
    const baseCoinType = plugin.baseAsset.coinType
    const args = { ...input, baseCoinType, coinTypes: [baseCoinType, other.baseAsset.coinType] }
    const built = plugin.buildArbitragePtb({ ...args, routeSummary: { strategyId: other.id } })
    assert.equal(built.metadata.strategyId, plugin.id)
    assert.equal(built.metadata.amountRaw, plugin === sui ? 1000000n : 1000n)
    assert.throws(() => plugin.buildArbitragePtb({ ...args, baseCoinType: other.baseAsset.coinType }), /mismatch/)
  }
})

test('simulation rejects missing withdrawals and gas splits despite valid metadata', async () => {
  const built = build(input)
  await assert.rejects(simulate({ ...built, tx: new Transaction() }), /address_balance_required/)
  built.tx.splitCoins(built.tx.gas, [1])
  await assert.rejects(simulate(built), /address_balance_required/)
})

test('simulation handles both GraphQL variants and clamps rebates', async () => {
  const built = build(input)
  for (const success of [true, false]) {
    const kind = success ? 'Transaction' : 'FailedTransaction'
    const client = { simulateTransaction: async () => ({ $kind: kind, [kind]: {
      status: { success, error: success ? null : { message: 'abort' } },
      effects: { gasUsed: { computationCost: '5', storageCost: '7', storageRebate: success ? '3' : '15' } },
      balanceChanges: []
    } }) } as unknown as Pick<SuiGraphQLClient, 'simulateTransaction'>
    const result = await simulate(built, { client })
    assert.equal(result.ok, success)
    assert.equal(result.statusError, success ? null : 'abort')
    assert.equal(result.gasCostSui, success ? 9e-9 : 0)
  }
  await assert.rejects(simulate({ ...built, metadata: { ...built.metadata, usesGasSplit: true as never } }))
})

const config = loadWalletsConfig()
const request = { walletId: 'sui-test-01', strategyId: sui.id, baseCoinType: SUI.coinType,
  coinTypes: [SUI.coinType, USDC.coinType], amountUsdt: 2, plannedSuiSpend: 1, estimatedGasSui: 0.001,
  contractAddresses: config.verifiedContracts.filter(c => c.chain === 'sui').map(c => c.address) }
const deps = { ledger: new Ledger(), usdtPerBase: { SUI: 2 } }
function losses() {
  const ledger = new Ledger()
  for (let i = 0; i < 3; i++) ledger.record({ walletId: request.walletId, strategyId: sui.id, chain: 'sui',
    baseAsset: 'SUI', txHash: String(i), balanceBefore: 2, balanceAfter: 1 })
  return ledger
}

test('preflight separates switches from risk checks', () => {
  const result = check(request, deps,dryPaths())
  assert.equal(result.dryRunApproved, true)
  assert.equal(result.liveTradingAllowed, false)
  assert.deepEqual(result.liveBlockReasons, ['live_trading_disabled'])
  assert.equal(result.liveApproved, false)
  assert.ok(check(request, { ...deps, ledger: losses() }).reasons.includes('circuit_breaker_tripped'))
  assert.ok(check(request, { ledger: new Ledger() }).reasons.includes('missing_usdt_per_base'))
  assert.ok(check(request, { ledger: {} as Ledger }).reasons.includes('ledger_required'))
  for (const patch of [{ amountUsdt: 11 }, { amountUsdt: 0 }, { coinTypes: [] }, { coinTypes: ['SUI'] },
    { coinTypes: [SUI.coinType, DEEP.coinType] }, { contractAddresses: ['0x1'] }, { baseCoinType: USDC.coinType }])
    assert.equal(check({ ...request, ...patch }, deps).ok, false)
  const large = check({ ...request, amountUsdt: 21 }, deps)
  assert.ok(large.reasons.includes('trade_size_exceeded'))
  assert.ok(large.reasons.includes('awaiting_user_confirmation_over_20_usdt'))
  assert.ok(check({ ...request, strategyId: usdc.id }, deps).reasons.includes('strategy_not_active'))
})

test('alert only config blocks dry run', t => {
  const dir = mkdtempSync(join(tmpdir(), 'risk-'))
  t.after(() => rmSync(dir, { recursive: true }))
  const wallets = join(dir, 'wallets.json')
  const copy = structuredClone(config)
  copy.strategies.find(s => s.strategyId === sui.id)!.status = 'alert_only'
  writeFileSync(wallets, JSON.stringify(copy))
  const result = check(request, deps, { wallets, rules: 'config/rules.json', executor: 'src/bots/executor/bot.config.json' })
  assert.deepEqual(result.reasons, ['strategy_not_active'])
})

function evaluation(plugin = sui as typeof sui | typeof usdc) {
  const tokenIn = plugin.baseAsset
  const tokenOut = plugin === sui ? USDC : SUI
  return { strategyId: plugin.id, ...plugin.evaluate({
    leg1: { venue: 'A', tokenIn, tokenOut, amountIn: 1, amountOut: 2, spotRate: 2 },
    leg2: { venue: 'B', tokenIn: tokenOut, tokenOut: tokenIn, amountIn: 2, amountOut: 1.1, spotRate: 0.55 },
    gasCostSui: 0.001, suiPriceInBase: 1, usdtPerBase: 2
  }) }
}
const scanWith = (...evaluations: ReturnType<typeof evaluation>[]) => async () =>
  ({ timestamp: new Date(0).toISOString(), errors: [], evaluations, suiPriceInUsdc: 2 })
const options = { configPaths:dryPaths(),ledger: new Ledger(), scanFn: scanWith(evaluation()), simulateFn: async () => ({
  ok: true, fundingMode: 'address_balance' as const, gasUsedMist: 1n, gasCostSui: 1e-9, statusError: null, balanceChanges: []
}) }

test('cycle verifies positives, caps simulations, blocks failures and probes empty scans', async () => {
  const good = await cycle({ ...options, scanFn: scanWith(...Array(4).fill(evaluation())) })
  assert.equal(good.pathsScanned, 4)
  assert.equal(good.positiveEvaluations, 4)
  assert.equal(good.candidates.length, 3)
  assert.ok(good.bestNetProfitBps! > 0)
  assert.ok(good.candidates.every(c => c.dryRunApproved && !c.liveApproved && !c.preflight?.liveApproved))
  const failed = await cycle({ ...options, simulateFn: async () => ({ ...await options.simulateFn(), ok: false }) })
  assert.equal(failed.candidates[0].preflight, undefined)
  assert.deepEqual(failed.candidates[0].reasons, ['simulation_failed'])
  const paused = await cycle({ ...options, scanFn: scanWith(evaluation(usdc)) })
  assert.deepEqual(paused.candidates[0].reasons, ['strategy_not_active'])
  const blocked = await cycle({ ...options, ledger: losses() })
  assert.ok(blocked.candidates[0].reasons.includes('circuit_breaker_tripped'))
  const empty = { ...options, scanFn: scanWith() }
  const probe = (await cycle(empty)).candidates[0]
  assert.ok(probe.probe && probe.simulation?.ok && probe.dryRunApproved)
  assert.equal((await cycle({ ...empty, verifyPtbOnEmpty: false })).candidates.length, 0)
})

test('watch persists errors, backs off, recovers and honors each stop condition', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'watch-'))
  t.after(() => rmSync(dir, { recursive: true }))
  const outPath = join(dir, 'cycles.jsonl')
  const summaryPath = join(dir, 'summary.json')
  let now = 0
  const delays: number[] = []
  const watch = { outPath, summaryPath, nowFn: () => now, intervalMs: 100,
    sleepFn: async (ms: number) => { delays.push(ms); now += ms }, cycleFn: () => cycle(options) }
  let calls = 0
  const result = await runWatchLoop({ ...watch, maxCycles: 4, cycleFn: async () => {
    if (!calls++) throw new Error('transient')
    if (calls === 2) {
      const empty = await cycle({ ...options, scanFn: scanWith() })
      assert.equal(empty.cycleFailed, true)
      return { ...empty, cycleFailed: undefined }
    }
    return { ...await cycle(options), timestamp: new Date(now).toISOString(),
      errors: ['missing_pool'], bestSpreadBps: -calls, bestNetProfitBps: calls - 10 }
  } })
  assert.deepEqual(delays, [200, 400, 100])
  assert.equal(result.totalErrors, 3)
  assert.equal(result.totalCycleFailures, 2)
  assert.equal(result.bestSpreadBpsEver, -3)
  assert.equal(result.bestNetProfitBpsEver, -6)
  assert.equal(result.updatedAt, new Date(700).toISOString())
  assert.equal(result.consecutiveErrors, 0)
  const lines = readFileSync(outPath, 'utf8').trim().split('\n').map(line => JSON.parse(line))
  assert.equal(lines.length, 4)
  assert.equal(lines[0].cycleFailed, true)
  assert.equal(lines[2].cycleFailed, false)
  assert.deepEqual(lines[0].errors, ['cycle_failed'])
  assert.equal(JSON.parse(readFileSync(summaryPath, 'utf8')).totalCycles, 4)
  assert.equal((await runWatchLoop({ ...watch, once: true })).totalCycles, 1)
  assert.equal((await runWatchLoop({ ...watch, durationHours: 150 / 3600000 })).totalCycles, 2)
  const controller = new AbortController()
  const stopped = await runWatchLoop({ ...watch, signal: controller.signal, onCycle: () => controller.abort() })
  assert.equal(stopped.totalCycles, 1)
})
