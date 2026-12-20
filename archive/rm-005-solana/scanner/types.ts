
export interface SolanaToken {
  symbol: string;
  canonicalId: string;
  decimals: number;
}

export interface SolanaPairConfig {
  baseAsset: SolanaToken;
  target: SolanaToken;
}
export type SolanaVenue = 'Raydium' | 'Orca' | 'Meteora' | 'Jupiter';

export interface SolanaVenueQuote {
  venue: SolanaVenue;
  poolId?: string;
  tokenIn: SolanaToken;
  tokenOut: SolanaToken;
  amountIn: number;
  amountOut: number;
  spotRate?: number;
  feeBps: number;
  priceImpactBps?: number;
  tvlUsd?: number;
}

export interface SolanaNetProfitBreakdown {
  baseAssetSymbol: string;
  baseCanonicalId: string;
  startingBase: number;
  expectedEndingBase: number;
  grossSpreadBps: number | null;
  venueAFeeBase: number;
  venueBFeeBase: number;
  priceImpactBase: number | null;
  txFeeSol: number;
  txFeeBase: number;
  slippageBufferBase: number;
  totalCostBase: number;
  netProfitBase: number;
  netProfitBps: number;
  profitable: boolean;
  approvalGate: 'auto_execute' | 'requires_user_confirmation';
}

export interface SolanaVenuePairEvaluation extends SolanaPairConfig {
  strategyId?: string;
  leg1: SolanaVenueQuote;
  leg2: SolanaVenueQuote;
  reasons: string[];
  breakdown?: SolanaNetProfitBreakdown;
}

export interface SolanaVenueStatus {
  venue: SolanaVenue;
  status: 'ok' | 'degraded' | 'auth_required' | 'error';
  poolsLoaded: number;
  quotesSucceeded: number;
  errors: number;
  lastHttpStatus?: number;
  note?: string;
}

export interface SolanaScanCycleReport {
  timestamp: string;
  durationMs: number;
  solPriceInUsdc?: number;
  minTvlUsd: number;
  poolsFetched: number;
  pathsEvaluated: number;
  positiveCount: number;
  bestSpreadBps: number | null;
  bestNetProfitBps: number | null;
  venueStatus: SolanaVenueStatus[];
  skippedPools: string[];
  errors: string[];
  evaluations: SolanaVenuePairEvaluation[];
}
