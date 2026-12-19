export type StrategyChain = 'sui' | 'kaspa' | 'solana'
export type PtbFundingMode = 'address_balance' | 'coin_object'
export type StrategyBaseAsset = { symbol: string; coinType?: string; canonicalId?: string; decimals: number }

export interface StrategyPlugin<Pair = unknown, Input = unknown, Result = unknown> {
  id: string
  chain: StrategyChain
  baseAsset: StrategyBaseAsset
  status: string
  dexes: string[]
  pairs: Pair[]
  tradeSizes: number[]
  ptbFundingSource?: PtbFundingMode
  dryRunQuote(input: Input): Result
  buildPlan(input: Input): unknown
  evaluate?(input: Input): Result
  buildPtbSpec?(): unknown
  buildArbitragePtb?(input: unknown): unknown
}

export const ACTIVE_STRATEGY_STATUSES = new Set(['active', 'active_small_test'])
export function isStrategyStatusActive(status: unknown): boolean {
  return typeof status === 'string' && ACTIVE_STRATEGY_STATUSES.has(status)
}

const nonempty = (value: unknown): value is string => typeof value === 'string' && !!value.trim()
const list = (value: unknown): value is unknown[] => Array.isArray(value) && value.length > 0

export function validateStrategyModule(mod: unknown, folderName: string): { ok: boolean; errors: string[] } {
  if (!mod || typeof mod !== 'object') return { ok: false, errors: ['Invalid module'] }
  const m = mod as Record<string, unknown>
  const errors: string[] = []
  if (m.id !== folderName || !/^[a-z0-9]+(-[a-z0-9]+)*$/.test(folderName)) errors.push('Invalid id')
  if (!['sui', 'kaspa', 'solana'].some(chain => chain === m.chain)) errors.push('Invalid chain')
  const asset = m.baseAsset as Partial<StrategyBaseAsset> | undefined
  if (!nonempty(asset?.symbol) || typeof asset?.decimals !== 'number' ||
      !Number.isInteger(asset.decimals) || asset.decimals < 0 || asset.decimals > 255) errors.push('Invalid baseAsset')
  if (!nonempty(m.status)) errors.push('Invalid status')
  if (!list(m.dexes) || !Array.from(m.dexes).every(nonempty)) errors.push('Invalid dexes')
  if (!list(m.pairs)) errors.push('Invalid pairs')
  if (!list(m.tradeSizes) || !Array.from(m.tradeSizes).every(n => typeof n === 'number' && Number.isFinite(n) && n > 0))
    errors.push('Invalid tradeSizes')
  const methods = ['dryRunQuote', 'buildPlan']
  if (m.chain === 'sui') {
    if (m.ptbFundingSource !== 'address_balance' && m.ptbFundingSource !== 'coin_object') errors.push('Invalid ptbFundingSource')
    methods.push('evaluate', 'buildPtbSpec', 'buildArbitragePtb')
  }
  for (const key of methods) if (typeof m[key] !== 'function') errors.push('Missing ' + key)
  return { ok: !errors.length, errors }
}
