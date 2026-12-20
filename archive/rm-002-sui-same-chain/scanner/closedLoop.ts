import { appendFile, mkdir, rename, writeFile } from 'node:fs/promises'
import { dirname } from 'node:path'
import { setTimeout as sleep } from 'node:timers/promises'
import { Ledger } from '../../ledger/accounting.ts'
import { redactSensitiveData, safeStringify } from '../../rules/ironRules.ts'
import { preflightSuiPlan, type PreflightResult } from '../../execution/sui/executor.ts'
import { assertAddressBalance, simulateAddressBalancePtb, type SuiSimulationResult } from '../../execution/sui/ptbBuilder.ts'
import { loadWalletsConfig } from '../../execution/sui/walletKey.ts'
import { resolveVerifiedSuiToken } from '../../execution/sui/tokenRegistry.ts'
import { SUI } from './tokensAndSpec.ts'
import { getStrategyPluginById, getSuiStrategyPlugins } from '../../strategies/registry.ts'
import { isStrategyStatusActive } from '../../strategies/contract.ts'
import { scan } from './scanner.ts'
import type { ScanCycleReport, VenuePairEvaluation } from './types.ts'

export interface ClosedLoopOptions {
  configPaths?: Parameters<typeof preflightSuiPlan>[2]
  scanFn?: typeof scan
  simulateFn?: typeof simulateAddressBalancePtb
  minTvlUsd?: number
  baseFilter?: ScanCycleReport['baseFilter']
  maxSimulationsPerCycle?: number
  verifyPtbOnEmpty?: boolean
  ledger?: Ledger
  ledgerPath?: string
}

export interface CandidateVerificationResult {
  strategyId: string
  probe: boolean
  simulationScope: 'funding_only'
  simulation?: SuiSimulationResult
  preflight?: PreflightResult
  dryRunApproved: boolean
  liveApproved: false
  reasons: string[]
}

export interface ClosedLoopCycleRecord {
  cycleFailed?: boolean
  timestamp: string
  pathsScanned: number
  positiveEvaluations: number
  bestSpreadBps: number | null
  bestNetProfitBps: number | null
  candidates: CandidateVerificationResult[]
  errors: string[]
}

export async function runClosedLoopCycle(options: ClosedLoopOptions = {}): Promise<ClosedLoopCycleRecord> {
  const report = await (options.scanFn ?? scan)(options.minTvlUsd ?? 1000, options.baseFilter ?? 'all')
  const positive = report.evaluations.filter(ev => ev.breakdown?.profitable === true)
  const best = (key: 'grossSpreadBps' | 'netProfitBps') => report.evaluations.reduce<number | null>((max, ev) => {
    const value = ev.breakdown?.[key]
    return value != null && Number.isFinite(value) && (max === null || value > max) ? value : max
  }, null)
  const cycle: ClosedLoopCycleRecord = {
    cycleFailed: report.evaluations.length === 0,
    timestamp: report.timestamp, pathsScanned: report.evaluations.length, positiveEvaluations: positive.length,
    bestSpreadBps: best('grossSpreadBps'), bestNetProfitBps: best('netProfitBps'),
    candidates: [], errors: [...report.errors]
  }
  const config = loadWalletsConfig(options.configPaths?.wallets)
  const wallet = config.wallets.find(w => w.walletId === 'sui-test-01' && w.chain === 'sui')
  if (!wallet) throw new Error('wallet_not_found')
  const { publicAddress, walletId } = wallet
  const ledger = options.ledger ?? new Ledger({ filePath: options.ledgerPath ?? '/workspace/dex-arb/ledger/ledger.json' })
  const contractAddresses = config.verifiedContracts.filter(c => c.chain === 'sui').map(c => c.address)
  const price = report.suiPriceInUsdc ?? 0

  async function verify(strategyId: string, ev?: VenuePairEvaluation) {
    const candidate: CandidateVerificationResult = {
      strategyId, probe: !ev, simulationScope: 'funding_only', dryRunApproved: false, liveApproved: false, reasons: []
    }
    cycle.candidates.push(candidate)
    const plugin = getStrategyPluginById(strategyId)
    if (!plugin || plugin.chain !== "sui" || !getSuiStrategyPlugins().some(p => p.id === strategyId)) {
      candidate.reasons.push('unknown_strategy')
      return
    }
    if (!isStrategyStatusActive(plugin.status)) candidate.reasons.push('strategy_not_active')
    try {
      const baseCoinType = plugin.baseAsset.coinType
      const amountBase = ev ? ev.breakdown?.startingBase ?? 0 : 0.001
      const coinTypes = [baseCoinType]
      if (ev) {
        const [start, middle, next, end] = [ev.leg1.tokenIn, ev.leg1.tokenOut, ev.leg2.tokenIn, ev.leg2.tokenOut]
          .map(t => resolveVerifiedSuiToken(t.coinType)?.coinType)
        if (!middle || middle !== next || start !== baseCoinType || end !== baseCoinType ||
            (ev.baseAsset && resolveVerifiedSuiToken(ev.baseAsset.coinType)?.coinType !== start)) {
          candidate.reasons.push('invalid_route_tokens')
          return
        }
        coinTypes.push(middle)
      }
      const built = plugin.buildArbitragePtb({ sender: publicAddress, baseCoinType, coinTypes, amountBase,
        routeSummary: { strategyId, leg1Venue: ev?.leg1.venue, leg2Venue: ev?.leg2.venue,
          expectedNetProfitBase: ev?.breakdown?.netProfitBase } })
      assertAddressBalance(built)
      const simulation = await (options.simulateFn ?? simulateAddressBalancePtb)(built)
      candidate.simulation = simulation
      if (!simulation.ok) {
        candidate.reasons.push('simulation_failed')
        return
      }
      const isSui = baseCoinType === SUI.coinType
      const preflight = preflightSuiPlan({
        walletId, strategyId, baseCoinType, coinTypes: built.metadata.coinTypes, contractAddresses,
        amountUsdt: amountBase * (isSui ? price : 1), plannedSuiSpend: isSui ? amountBase : 0,
        estimatedGasSui: simulation.gasCostSui ?? 0
      }, { ledger, usdtPerBase: { SUI: price, USDC: 1 } },options.configPaths)
      candidate.preflight = preflight
      candidate.reasons = [...new Set([...candidate.reasons, ...preflight.reasons])]
      candidate.dryRunApproved = preflight.ok && !candidate.reasons.length
    } catch {
      candidate.reasons.push('verification_failed')
      cycle.errors.push('verification_failed')
    }
  }

  for (const ev of positive.slice(0, Math.max(0, options.maxSimulationsPerCycle ?? 3)))
    await verify(ev.strategyId ?? '', ev)
  if (!positive.length && (options.verifyPtbOnEmpty ?? true)) {
    const active = getSuiStrategyPlugins().find(p => isStrategyStatusActive(p.status))
    if (active) await verify(active.id)
    else cycle.errors.push('no_active_strategy')
  }
  return redactSensitiveData(cycle)
}

export interface ClosedLoopSummary {
  updatedAt: string
  totalCycleFailures: number
  bestSpreadBpsEver: number | null
  bestNetProfitBpsEver: number | null
  startedAt: string
  totalCycles: number
  totalErrors: number
  consecutiveErrors: number
  pathsScanned: number
  positiveEvaluations: number
  simulations: number
  dryRunApproved: number
  lastCycle?: ClosedLoopCycleRecord
}

export function createEmptySummary(startedAt: string): ClosedLoopSummary {
  return { startedAt, updatedAt: startedAt, totalCycleFailures: 0,
    bestSpreadBpsEver: null, bestNetProfitBpsEver: null,
    totalCycles: 0, totalErrors: 0, consecutiveErrors: 0, pathsScanned: 0,
    positiveEvaluations: 0, simulations: 0, dryRunApproved: 0 }
}

export function updateWatchSummary(prev: ClosedLoopSummary | null, cycle: ClosedLoopCycleRecord, startedAt: string): ClosedLoopSummary {
  const s = prev ?? createEmptySummary(startedAt)
  const failed = cycle.cycleFailed === true || cycle.pathsScanned === 0
  const best = (a: number | null, b: number | null) => a === null ? b : b === null ? a : Math.max(a, b)
  return { startedAt, updatedAt: cycle.timestamp,
    totalCycleFailures: s.totalCycleFailures + (failed ? 1 : 0),
    bestSpreadBpsEver: best(s.bestSpreadBpsEver, cycle.bestSpreadBps),
    bestNetProfitBpsEver: best(s.bestNetProfitBpsEver, cycle.bestNetProfitBps),
    totalCycles: s.totalCycles + 1, totalErrors: s.totalErrors + cycle.errors.length,
    consecutiveErrors: failed ? s.consecutiveErrors + 1 : 0,
    pathsScanned: s.pathsScanned + cycle.pathsScanned, positiveEvaluations: s.positiveEvaluations + cycle.positiveEvaluations,
    simulations: s.simulations + cycle.candidates.filter(c => c.simulation).length,
    dryRunApproved: s.dryRunApproved + cycle.candidates.filter(c => !c.probe && c.dryRunApproved).length,
    lastCycle: cycle }
}

export interface WatchLoopOptions extends ClosedLoopOptions {
  durationHours?: number
  intervalMs?: number
  maxCycles?: number
  once?: boolean
  outPath?: string
  summaryPath?: string
  signal?: AbortSignal
  sleepFn?: (ms: number) => Promise<void>
  nowFn?: () => number
  cycleFn?: typeof runClosedLoopCycle
  onCycle?: (cycle: ClosedLoopCycleRecord) => void
}

export async function runWatchLoop(options: WatchLoopOptions = {}): Promise<ClosedLoopSummary> {
  const { nowFn = Date.now, cycleFn = runClosedLoopCycle, signal, intervalMs = 60000,
    outPath = '/workspace/dex-arb/ledger/sui-watch-loop.jsonl',
    summaryPath = '/workspace/dex-arb/ledger/sui-watch-summary.json' } = options
  const start = nowFn()
  const startedAt = new Date(start).toISOString()
  const deadline = start + (options.durationHours ?? 48) * 3600000
  const limit = options.once ? 1 : options.maxCycles ?? Infinity
  let summary = createEmptySummary(startedAt)
  for (const path of [outPath, summaryPath]) await mkdir(dirname(path), { recursive: true })
  async function flush() {
    const temp = summaryPath + '.' + process.pid + '.tmp'
    await writeFile(temp, safeStringify(summary) + '\n')
    await rename(temp, summaryPath)
  }
  while (!signal?.aborted && summary.totalCycles < limit && nowFn() < deadline) {
    let cycle: ClosedLoopCycleRecord
    try {
      cycle = redactSensitiveData(await cycleFn(options))
    } catch {
      cycle = { cycleFailed: true, timestamp: new Date(nowFn()).toISOString(), pathsScanned: 0, positiveEvaluations: 0,
        bestSpreadBps: null, bestNetProfitBps: null, candidates: [], errors: ['cycle_failed'] }
    }
    summary = updateWatchSummary(summary, cycle, startedAt)
    await appendFile(outPath, safeStringify(cycle) + '\n')
    await flush()
    options.onCycle?.(cycle)
    if (summary.totalCycles >= limit || signal?.aborted) break
    const delay = summary.consecutiveErrors
      ? Math.min(300000, intervalMs * 2 ** Math.min(20, summary.consecutiveErrors)) : intervalMs
    const ms = Math.min(delay, deadline - nowFn())
    if (ms <= 0) break
    try {
      if (options.sleepFn) await options.sleepFn(ms)
      else await sleep(ms, undefined, { signal })
    } catch (error) {
      if (!signal?.aborted) throw error
    }
  }
  await flush()
  return summary
}
