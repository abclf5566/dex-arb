import { budget, type Corridor } from '../../core/corridors.ts'
import { assertStage } from '../../core/rollout.ts'
import { toRawUnits } from '../../strategies/kucoin-sui-arb/tokens.ts'
import { DEFAULT_KUCOIN_SUI_EXEC_CONFIG as defaults, type loadPolicy } from './riskGuard.ts'

export function liveLimits(c: Corridor, policy: ReturnType<typeof loadPolicy>, usd: number, closedLoop = false) {
    if (policy?.enabled !== true || policy.owner !== defaults.whitelistedSuiAddress || !Number.isFinite(policy.cap) || policy.cap <= 0)
        throw Error('live_switches_disabled')
    const rollout = closedLoop ? 'contract' : 'loop'
    assertStage(c,rollout,policy.owner)
    const legacyBudget = c.id==='kucoin-sui' && c.exchange==='kucoin' && c.chain==='sui' && c.account==='main' && c.wallet==='sui-test-01'
    if (process.env.ARB_TOTAL_USD_CENTS !== undefined || !legacyBudget)
        return { limit: budget(c), source: 'allocation', rollout }
    const limit = Number(toRawUnits(usd, 2))
    if (usd > defaults.maxTradeUsd || limit < 1 || usd !== limit / 100) throw Error('invalid_watch_budget')
    return { limit, source: 'watch_usd', rollout }
}
