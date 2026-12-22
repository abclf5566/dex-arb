export const MAX_ORDERBOOK_SLIPPAGE_BPS = 1000
export const HARD_EXEC_SLIPPAGE_CAP_BPS = 300
export const HARD_EXEC_LEG_SLIPPAGE_CAP_BPS = 150

export function computeDynamicSlippage(path:1|2, bestPrice:number, orderbookSlippageBps:number, edgeBps:number, tick:bigint, minLegBps = 0) {
    const budget = Math.min(HARD_EXEC_SLIPPAGE_CAP_BPS, Math.max(0, Math.floor(edgeBps * 0.7)))
    const half = Math.floor(budget / 2)
    const floor = minLegBps > 0 ? Math.min(HARD_EXEC_LEG_SLIPPAGE_CAP_BPS, Math.floor(minLegBps)) : 0
    const kucoinExtraBps = Math.max(floor, Math.min(HARD_EXEC_LEG_SLIPPAGE_CAP_BPS, half))
    const dexSlippageBps = Math.max(floor, Math.min(HARD_EXEC_LEG_SLIPPAGE_CAP_BPS, budget - half))
    const extraBudgetBps = Math.min(HARD_EXEC_SLIPPAGE_CAP_BPS, kucoinExtraBps + dexSlippageBps)
    const slippageBps = Math.max(0, orderbookSlippageBps)
    const sign = path === 1 ? 1 : -1
    const vwap = bestPrice * (1 + sign * slippageBps / 10000)
    const scaled = vwap * (1 + sign * kucoinExtraBps / 10000) * 1e10
    const epsilon = Math.abs(scaled) * Number.EPSILON * 4
    let kucoinLimitPrice = NaN
    if (Number.isFinite(scaled) && tick > 0n) {
        const units = BigInt(path === 1 ? Math.ceil(scaled - epsilon) : Math.floor(scaled + epsilon))
        const ticks = (units + (path === 1 ? tick - 1n : 0n)) / tick
        kucoinLimitPrice = Number(ticks * tick) / 1e10
    }
    const kucoinLimitSlippageBps = sign * (kucoinLimitPrice / bestPrice - 1) * 10000
    return { slippageBps, extraBudgetBps, kucoinExtraBps, dexSlippageBps, kucoinLimitPrice,
        kucoinLimitSlippageBps, effectiveSlippageBps: kucoinLimitSlippageBps }
}

const keys = ['edgeBps','slippageBps','effectiveSlippageBps'] as const
export function formatExecutionDiagnostics(d:Record<typeof keys[number],number>) {
    return keys.map(k => ' '+k+'='+(Number.isFinite(d[k]) ? d[k].toFixed(2) : 'null')).join('')
}

export function parseExecutionDiagnostics(message:string) {
    const read = (key:string) => {
        const value = Number(message.match(new RegExp('(?:^|\\s)'+key+'=(\\S+)'))?.[1])
        return Number.isFinite(value) ? value : null
    }
    return {edgeBps:read(keys[0]), slippageBps:read(keys[1]), effectiveSlippageBps:read(keys[2])}
}
