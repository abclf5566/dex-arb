import type { PriorityLimiter } from '../../core/priorityLimiter.ts'
import type { streamCoordinator } from './streamCoordinator.ts'
import type { Corridor } from '../../core/corridors.ts'
import type { coordinator } from './coordinator.ts'
import type * as clients from '../../strategies/kucoin-sui-arb/clients.ts'
import type { executePath1, executePath2 } from './engine.ts'
import type { createSuiAdapter } from './suiSwapAdapter.ts'
import type { loadPolicy } from './riskGuard.ts'
import type { ResolvedSuiTarget as Target } from './discovery.ts'

export interface KucoinSuiExecConfig {
    watchUsd?: number // original watch amount before balance or exposure resizing
    returnSuiToCex?: boolean
    disableCircuitBreaker?: boolean;
    liveTradingEnabled: boolean;
    maxTradeUsd: number;
    minEdgeBps: number;
    maxSlippageBps: number;
    unwindSlippageBps?: number;
    depthSafetyMultiplier?: number;
    depthBandBps?: number;
    maxDailyLossUsd: number;
    maxConsecutiveFailures: number;
    whitelistedSuiAddress: string;
    proxyUrl: string;
    ledgerPath: string;
}

type Symbols = 'ALL' | string[]
type Path = 1 | 2
export interface WatchOptions {
    preflight?: boolean
    proxyUrl?: string
    concurrency?:number
    tickTimeoutMs?:number
    streamDispatch?: boolean
    aftermathConcurrency?: number
    scanQuoteTimeoutMs?: number
    execQuoteTimeoutMs?: number
    coordinatorWaitMs?: number
    returnSuiToCex?: boolean
    intervalSec?: number
    cooldownSec?: number
    refreshTokensMin?: number
    maxTicks?: number
    paths?: Path[]
    symbols?: Symbols
    usd: number
    minEdgeBps: number
    maxSlippageBps: number
    depthSafetyMultiplier?: number
    depthBandBps?: number
    live: boolean
    disableCircuitBreaker: boolean
    ledgerPath: string
}
export interface WatchDeps {
    execQuoteTimeoutMs?: number
    latency?: false | ReturnType<typeof import('../../core/latencyLog.ts').latencyLogger>
    router?: ReturnType<typeof coordinator>
    streamRouter?: ReturnType<typeof streamCoordinator>
    limiter?: PriorityLimiter
    returnSuiToCex?: boolean
    corridor?: Corridor
    lockPath?:string
    getPoolAvailableUsd?:(path:Path,price:number)=>Promise<number>
    discoverTargets?: (symbols: Symbols) => Promise<Target[]>
    publicClients?: Partial<typeof clients>
    loadPolicy?: typeof loadPolicy
    executePath1?: typeof executePath1
    executePath2?: typeof executePath2
    createSuiAdapter?: typeof createSuiAdapter
    sleep?: (ms:number, signal:AbortSignal) => Promise<void>
    log?: (line:string) => void
    now?: () => number
    registerSignals?: (stop:()=>void) => void | (()=>void)
}
export type Slot={active?:Promise<void>;tradeId?:string;symbol?:string;reservedUsd:number;cooldownUntil:number}
