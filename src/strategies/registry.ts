import * as solana from "./solana-cross-dex-usdc-base/index.ts"
import type { StrategyPlugin } from './contract.ts'
import * as usdc from './sui-ptb-usdc-base/index.ts'
import * as sui from './sui-ptb-sui-base/index.ts'

const solanaPlugins = [solana] as const satisfies readonly StrategyPlugin[]
const plugins = [usdc, sui] as const satisfies readonly Required<StrategyPlugin>[]
export const getSuiStrategyPlugins = () => plugins.filter(plugin => plugin.chain === 'sui')
export const getStrategyPluginById = (id: string) => [...plugins, ...solanaPlugins].find(plugin => plugin.id === id)
export const getSolanaStrategyPlugins = () => [...solanaPlugins]
