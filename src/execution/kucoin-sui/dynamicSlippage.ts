export * from '../../core/dynamicSlippage.ts'
import { computeDynamicSlippage as compute } from '../../core/dynamicSlippage.ts'

// Preserve names used by earlier KuCoin reports.
export function computeDynamicSlippage(...args: Parameters<typeof compute>) {
    const { cexLimitPrice, cexExtraBps, cexLimitSlippageBps, ...rest } = compute(...args)
    return { ...rest, kucoinLimitPrice: cexLimitPrice, kucoinExtraBps: cexExtraBps, kucoinLimitSlippageBps: cexLimitSlippageBps }
}
