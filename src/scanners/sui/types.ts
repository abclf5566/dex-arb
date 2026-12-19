export interface SuiToken {
    symbol: string;
    coinType: string;
    decimals: number;
}
export interface SuiPairConfig {
    baseAsset: SuiToken;
    target: SuiToken;
}
export interface SuiPoolSnapshot {
    id: string;
    type: string;
    sqrtPriceX64: bigint;
    liquidity: bigint;
    feePpm: number;
    paused: boolean;
    coinA: unknown;
    coinB: unknown;
}
export interface VenueQuote {
    venue: string;
    tokenIn: SuiToken;
    tokenOut: SuiToken;
    amountIn: number;
    amountOut: number;
    spotRate?: number;
    feeBps?: number;
}
export interface ArbitrageLeg extends VenueQuote {
}
export interface NetProfitBreakdown {
    baseAssetSymbol?: string;
    baseCoinType?: string;
    usdtPerBase?: number;
    startingUsdt?: number;
    netProfitUsdt?: number;
    startingBase: number;
    expectedEndingBase: number;
    grossSpreadBps: number | null;
    venueAFeeBase: number | null;
    venueBFeeBase: number | null;
    priceImpactBase: number | null;
    flashLoanFeeBase: number;
    gasCostSui: number;
    gasCostBase: number;
    slippageBufferBase: number;
    totalCostBase: number | null;
    netProfitBase: number;
    netProfitBps: number;
    profitable: boolean;
    approvalGate: 'auto_execute' | 'requires_user_confirmation';
}
export interface VenuePairEvaluation {
    baseAsset?: SuiToken;
    strategyId?: string;
    leg1: ArbitrageLeg;
    leg2: ArbitrageLeg;
    reasons: string[];
    breakdown?: NetProfitBreakdown;
}
export interface ScanCycleReport {
    baseFilter?: "usdc" | "sui" | "all";
    suiPriceInUsdc?: number;
    timestamp: string;
    errors: string[];
    skippedPools?: string[];
    evaluations: VenuePairEvaluation[];
    network?: {
        gasCostSui: number;
        checkpoint: unknown;
        epoch: unknown;
    };
    suiPriceInBase?: number;
}
export interface SuiPtbFlashLoanSpec {
    fundingModes: ["address_balance", "coin_object"];
    fundingSupport: string;
    deepBook: {
        originalPackageId: string;
        latestPackageId: string;
        version: number;
        flashLoanFunctions: string[];
        flashLoanFeeBps: number;
        swapFunctions: string[];
    };
    cetus: {
        originalPackageId: string;
        latestPackageId: string;
        version: number;
        flashSwapFunctions: string[];
        extraFlashLoanFeeBps: number;
    };
    turbos: {
        originalPackageId: string;
    };
    invariant: string;
}
