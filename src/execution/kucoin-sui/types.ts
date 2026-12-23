
export interface KucoinSuiExecConfig {
    atomicDepositPtb?: boolean
    disableCircuitBreaker?: boolean;
    liveTradingEnabled: boolean;
    maxTradeUsd: number;
    minEdgeBps: number;
    maxSlippageBps: number;
    unwindSlippageBps?: number;
    maxDailyLossUsd: number;
    maxConsecutiveFailures: number;
    whitelistedSuiAddress: string;
    kucoinProxyUrl: string;
    ledgerPath: string;
}
type Common = 'planned' | 'sui_swap_submitted' | 'settled' | 'aborted' | 'failed' | 'manual_reconcile_required';
type DepositSale = 'sui_swap_confirmed' | 'kucoin_deposit_credited' | 'kucoin_sell_transfer_pending' | 'kucoin_sell_submitted'
export type Path1State = Common | DepositSale | 'kucoin_transfer_pending'
     | 'kucoin_order_placed' | 'kucoin_order_filled' | 'kucoin_withdraw_transfer_pending' | 'withdrawal_submitted' | 'withdrawal_confirmed_onchain';
export type Path2State = Common | DepositSale | 'sui_deposit_submitted' | 'kucoin_sui_buy_submitted' | 'kucoin_sui_bought' |
    'kucoin_sui_transfer_pending' | 'withdrawal_submitted' | 'withdrawal_confirmed_onchain';

export interface ResolvedSuiTarget { symbol: string; coinType: string; decimals: number; kucoinCurrency: string; kucoinSymbol: string }
export interface Path1Request {
    atomicDepositPtb?: boolean
    target?: ResolvedSuiTarget;
    symbol: string;
    usd: number;
    address?: string;
    coinType?: string;
    dryRun?: boolean;
    tradeId?: string;
    confirmed?: boolean;
}
export type Path2Request = Path1Request;

export interface LedgerRecord {
    tradeId: string;
    path: 1 | 2;
    symbol: string;
    usd: number;
    dryRun: boolean;
    at: number;
    state: Path1State | Path2State;
    reason?: string;
    detail?: string;
    before?:Record<string,string>; after?:Record<string,string>;
    realizedUsd?: number;
    realizedBps?: number;
    suiDeltaRaw?: string;
    reference?: string;
    edgeBps?: number;
}
export type Path1Result = LedgerRecord & {
    path: 1;
    state: Path1State;
};
export type Path2Result = LedgerRecord & {
    path: 2;
    state: Path2State;
};
export type AccountType = 'main' | 'trade';

export interface Order {
    clientOid?: string;
    type?: string;
    timeInForce?: string;
    size?: string;
    funds?: string;
    id: string;
    isActive: boolean;
    dealSize: string;
    dealFunds: string;
    fee: string;
    feeCurrency: string;
    symbol: string;
    side: string;
}

export interface Deposit {
    walletTxId: string;
    status: string;
    amount: string;
    currency: string;
    address: string;
}

export interface Swap {
    completeRoute?: unknown
    kind: 'swap' | 'transfer';
    owner: string;
    recipient: string;
    coinIn: string;
    coinOut: string;
    amountRaw: bigint;
    minOutRaw: bigint;
    funding: 'addressBalance';
    protocols: string[];
    poolId?: string;
}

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
    build: (intent: Swap) => Promise<{
        bytes: Uint8Array;
        onChainMinOutRaw: bigint;
        funding: 'addressBalance';
    }>;
    simulateTransaction: (bytes: Uint8Array) => Promise<Effects>;
    onSubmitted?: (digest: string) => void;
    waitForTransaction?: (digest: string) => Promise<void>;
    signAndExecute: (bytes: Uint8Array) => Promise<Effects>;
}
