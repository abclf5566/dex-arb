import * as kucoin from './kucoin-sui-arb/index.ts'
import type { StrategyPlugin } from './contract.ts'
import * as usdc from './sui-ptb-usdc-base/index.ts'
import * as sui from './sui-ptb-sui-base/index.ts'

// Only spot PTBs participate in pair discovery and closed-loop probes.
const plugins = [usdc, sui] as const satisfies readonly Required<StrategyPlugin>[]
export const getSuiStrategyPlugins = () => plugins.filter(plugin => plugin.chain === 'sui')
export const getStrategyPluginById = (id: string) => [...plugins, kucoin].find(plugin => plugin.id === id)
export const getSolanaStrategyPlugins = () => []
