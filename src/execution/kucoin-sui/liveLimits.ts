import { budget, type Corridor } from '../../core/corridors.ts'
import { assertStage, hasReceipt } from '../../core/rollout.ts'
import { toRawUnits } from '../../strategies/kucoin-sui-arb/tokens.ts'
import { DEFAULT_KUCOIN_SUI_EXEC_CONFIG as defaults, type loadPolicy } from './riskGuard.ts'

// Only the original account/wallet deployment predates the rollout protocol.
function existingDeployment(c: Corridor) {
    return c.id === 'kucoin-sui' && c.exchange === 'kucoin' && c.chain === 'sui' &&
        c.account === 'main' && c.wallet === 'sui-test-01' && c.adapterRevision === 1
}

export function liveLimits(c: Corridor, policy: ReturnType<typeof loadPolicy>, usd: number, closedLoop = false) {
    if (policy?.enabled !== true || policy.owner !== defaults.whitelistedSuiAddress || !Number.isFinite(policy.cap) || policy.cap <= 0)
        throw Error('live_switches_disabled')
    const existing = existingDeployment(c)
    const stage = closedLoop ? 'contract' : 'loop'
    const rollout = existing && !closedLoop && !hasReceipt(c) ? 'existing' : stage
    if (rollout !== 'existing') assertStage(c, rollout, policy.owner)

    if (process.env.ARB_TOTAL_USD_CENTS !== undefined || !existing)
        return { limit: budget(c), source: 'allocation', rollout }
    const limit = Number(toRawUnits(usd, 2))
    if (usd > defaults.maxTradeUsd || limit < 1 || usd !== limit / 100) throw Error('invalid_watch_budget')
    return { limit, source: 'watch_usd', rollout }
}
