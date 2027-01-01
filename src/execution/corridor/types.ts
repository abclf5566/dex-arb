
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
import type { LedgerRecord, Path1State, Path2State } from '../../core/ledger.ts'
export type { LedgerRecord, Path1State, Path2State }

export interface ResolvedSuiTarget { symbol: string; coinType: string; decimals: number; kucoinCurrency: string; kucoinSymbol: string }
export interface Path1Request {
    returnSuiToCex?: boolean
    target?: ResolvedSuiTarget;
    symbol: string;
    usd: number;
    address?: string;
    coinType?: string;
    dryRun?: boolean;
    tradeId?: string;
}

export type Path1Result = LedgerRecord & {
    path: 1;
    state: Path1State;
};
export type Path2Result = LedgerRecord & {
    path: 2;
    state: Path2State;
};

import type { fetchAftermathQuote } from '../../strategies/kucoin-sui-arb/clients.ts'
import type { AtomicIntent } from '../../core/ports.ts'
export type { Order } from '../../core/ports.ts'
export interface Swap extends AtomicIntent { funding: 'addressBalance' }

export interface Effects {
    success: boolean;
    digest?: string;
    gasEffects: {
        /** Signed net gas in MIST, negative when storage rebates exceed costs. */
        netRaw: bigint;
        computationCost?: bigint;
        storageCost?: bigint;
        storageRebate?: bigint;
    };
    balanceChanges: {
        owner: string;
        coinType: string;
        amount: bigint;
    }[];
}

export interface SuiAdapter {
    build: (intent: Swap, quote?: typeof fetchAftermathQuote) => Promise<{
        bytes: Uint8Array;
        onChainMinOutRaw: bigint;
        completeRoute?: unknown;
        digest?: string;
        funding: 'addressBalance';
    }>;
    simulateTransaction: (bytes: Uint8Array, signal?: AbortSignal) => Promise<Effects>;
    onSubmitted?: (digest: string) => void;
    waitForTransaction?: (digest: string) => Promise<void>;
    signAndExecute: (bytes: Uint8Array) => Promise<Effects>;
}
