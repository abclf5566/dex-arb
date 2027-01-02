import type { Levels } from './ports.ts'
import type { Choice } from './routing.ts'

export interface SizingConfig {
  depthSafetyMultiplier: number
  depthBandBps: number
  tierFractions?: readonly number[]
}

export const DEFAULT_SIZING_CONFIG: Required<SizingConfig> = {
  depthSafetyMultiplier: 1.5,
  depthBandBps: 150,
  tierFractions: [0.25, 0.5, 0.75, 1],
}

const positive = (n: number) => Number.isFinite(n) && n > 0
export const floorCents = (n: number) => Math.floor(n * 100 + 1e-9) / 100

export function validateSizingConfig(config?: Partial<SizingConfig>): Required<SizingConfig> {
  const depthSafetyMultiplier = config?.depthSafetyMultiplier ?? DEFAULT_SIZING_CONFIG.depthSafetyMultiplier
  const depthBandBps = config?.depthBandBps ?? DEFAULT_SIZING_CONFIG.depthBandBps
  const tierFractions = config?.tierFractions ?? DEFAULT_SIZING_CONFIG.tierFractions
  if (!Number.isFinite(depthSafetyMultiplier) || depthSafetyMultiplier < 1 || depthSafetyMultiplier > 20) {
    throw Error('invalid_depth_safety_multiplier')
  }
  if (!Number.isFinite(depthBandBps) || depthBandBps < 1 || depthBandBps > 2000) {
    throw Error('invalid_depth_band_bps')
  }
  if (!Array.isArray(tierFractions) || !tierFractions.length || !tierFractions.every(f => Number.isFinite(f) && f > 0 && f <= 1)) {
    throw Error('invalid_tier_fractions')
  }
  return { depthSafetyMultiplier, depthBandBps, tierFractions }
}

/**
 * Compute fillable quote (USD) depth within `bandBps` from top-of-book.
 * - Path 1 ('asks'): price <= bestAsk * (1 + bandBps / 10000)
 * - Path 2 ('bids'): price >= bestBid * (1 - bandBps / 10000)
 */
export function fillableDepthUsd(levels: Levels, side: 'asks' | 'bids', bandBps: number): number {
  if (!Array.isArray(levels) || !levels.length || !Number.isFinite(bandBps) || bandBps < 0) return 0
  const first = levels[0]
  if (!Array.isArray(first) || first.length !== 2) return 0
  const bestPrice = Number(first[0])
  if (!positive(bestPrice)) return 0
  const limit = side === 'asks' ? bestPrice * (1 + bandBps / 10000) : bestPrice * (1 - bandBps / 10000)
  let depthUsd = 0
  let last = side === 'asks' ? 0 : Infinity
  for (const level of levels) {
    if (!Array.isArray(level) || level.length !== 2) return 0
    const price = Number(level[0])
    const size = Number(level[1])
    if (!positive(price) || !positive(size)) return 0
    if (side === 'asks' ? price < last : price > last) return 0
    last = price
    if (side === 'asks' ? price > limit : price < limit) break
    depthUsd += price * size
  }
  return depthUsd
}

export function passesDepthSafety(availableDepthUsd: number, candidateUsd: number, multiplier: number): boolean {
  if (!positive(candidateUsd) || !Number.isFinite(multiplier) || multiplier <= 0) return false
  return Number.isFinite(availableDepthUsd) && availableDepthUsd >= candidateUsd * multiplier - 1e-9
}

function maxSafeTradeUsd(availableDepthUsd: number, multiplier: number): number {
  if (!positive(availableDepthUsd) || !positive(multiplier)) return 0
  return floorCents(availableDepthUsd / multiplier)
}

export function generateCandidateTiers(
  maxUsd: number,
  minFloorUsd: number,
  fractions: readonly number[] = DEFAULT_SIZING_CONFIG.tierFractions,
): number[] {
  const cap = floorCents(maxUsd)
  const floor = Number.isFinite(minFloorUsd) && minFloorUsd > 0 ? minFloorUsd : 0
  if (!positive(cap) || cap + 1e-9 < floor) return []
  const unique = new Set<number>()
  for (const f of fractions) {
    if (!Number.isFinite(f) || f <= 0 || f > 1) continue
    const tier = floorCents(cap * f)
    if (positive(tier) && tier + 1e-9 >= floor && tier <= cap) unique.add(tier)
  }
  if (!unique.size && cap + 1e-9 >= floor) unique.add(cap)
  return [...unique].sort((a, b) => a - b)
}

export function filterTiersByDepth(
  tiers: readonly number[],
  levels: Levels,
  path: 1 | 2,
  config: SizingConfig = DEFAULT_SIZING_CONFIG,
) {
  const side = path === 1 ? 'asks' : 'bids'
  const availableDepthUsd = fillableDepthUsd(levels, side, config.depthBandBps)
  const maxSafeUsd = maxSafeTradeUsd(availableDepthUsd, config.depthSafetyMultiplier)
  const passingTiers: number[] = []
  const rejectedTiers: number[] = []
  for (const tier of tiers) {
    if (passesDepthSafety(availableDepthUsd, tier, config.depthSafetyMultiplier)) passingTiers.push(tier)
    else rejectedTiers.push(tier)
  }
  return {
    availableDepthUsd, maxSafeUsd, passingTiers, rejectedTiers,
    ...(tiers.length > 0 && passingTiers.length === 0 ? { blockReason: 'insufficient_depth_safety' as const } : {}),
  }
}

// Choice.edge is already net of fixed costs. Undo them at the probe size, then
// charge them once at the largest size, where their per-dollar cost is lowest.
export function upperBoundEdgeBps(probeEdgeBps: number, probeUsd: number, maxTierUsd: number, fixedCostUsd: number): number {
  if (!Number.isFinite(probeEdgeBps) || !positive(probeUsd) || !positive(maxTierUsd) ||
      !Number.isFinite(fixedCostUsd) || fixedCostUsd < 0) return Infinity
  const beforeFixedBps = probeEdgeBps + fixedCostUsd * 10000 / probeUsd
  return beforeFixedBps - fixedCostUsd * 10000 / maxTierUsd
}

export async function selectOptimalTier(params: {
  passingTiers: readonly number[]
  minEdgeBps: number
  fixedCostUsd: number
  evaluate: (usd: number) => Promise<{ choice?: Choice; stop?: boolean }>
}) {
  const { passingTiers, minEdgeBps, fixedCostUsd, evaluate } = params
  const evaluated: Choice[] = []
  let shortCircuited = false
  let best: Choice | undefined, winner: Choice | undefined
  const tiers = passingTiers.some((usd, i) => i > 0 && usd < passingTiers[i - 1])
    ? [...passingTiers].sort((a, b) => a - b) : passingTiers
  const maxUsd = tiers.at(-1)
  for (const usd of tiers) {
    const { choice, stop } = await evaluate(usd)
    if (choice) {
      evaluated.push(choice)
      if (!best || choice.profit > best.profit) best = choice
      if (choice.profit > 0 && choice.edge >= minEdgeBps && betterProfit(choice, winner)) winner = choice
      if (usd === tiers[0] && maxUsd !== undefined && usd < maxUsd) {
        const bound = upperBoundEdgeBps(choice.edge, choice.usd, maxUsd, fixedCostUsd)
        // Profit must be strictly positive, but equality at a positive edge threshold wins.
        const roundoff = 4 * Number.EPSILON * (Math.abs(choice.edge) + fixedCostUsd * 10000 / choice.usd)
        if (bound <= 0 || bound + roundoff < minEdgeBps) {
          shortCircuited = true
          break
        }
      }
    }
    if (stop) break
  }
  return { evaluated, best, winner, shortCircuited,
    blockReason: passingTiers.length ? undefined : 'insufficient_depth_safety' as const }
}

type Profit = Pick<Choice, 'profit' | 'usd'>
export function betterProfit(next: Profit, prev?: Profit) {
  return !prev || next.profit > prev.profit || (next.profit === prev.profit && next.usd < prev.usd)
}
