import type * as calc from './calculator.ts'
export type { NetworkStatus as KucoinChainStatus, MarketRules as KucoinSymbolInfo, Levels } from '../../cex/baseExchange.ts'
import type { Levels } from '../../cex/baseExchange.ts'
export interface AftermathQuote { completeRoute?: unknown; poolId?: string; coinOutRaw: bigint; protocols: string[] }
export type GateResult = { ok: true; takerFeeBps: number } | { ok: false; blockReason: string }
export interface TradeInput { dexProtocols?: string[]; token: string; tradeSizeUsd: number; suiPriceUsd: number; gate: GateResult }
export interface Path2Input extends TradeInput {
  bids: Levels
  tokenOutDex: number
  minEdgeBps?: number
  // Live return leg: the venue SUI-USDT taker fee and its live SUI withdrawal fee, in SUI.
  suiBuybackTakerFeeBps?: number
  suiWithdrawalFeeSui?: number
}
export interface BuyInput extends TradeInput {
  asks: Levels
  withdrawalMinFeeTokens: number
  withdrawalMinSize: number
  suiBids?: Levels
  suiTakerFeeBps?: number
}
export type Path2Evaluation = ReturnType<typeof calc.evaluatePath2>
export type Path1Evaluation = ReturnType<typeof calc.evaluatePath1>
export type PaperSignalRecord = Path2Evaluation & { signalId: string; checkedAt: string }
export type PaperLatencyCheck = ReturnType<typeof calc.evaluatePath2Settlement> & { signalId?: string }
export interface ScanRoundResult {
  suiPriceUsd: number | null
  usdcPriceUsd: number | null
  path2: PaperSignalRecord[]
  path1: Path1Evaluation[]
}
export interface MonitorOptions {
  rounds?: number
  intervalSec?: number
  delaySec?: number[]
  sizes?: number[]
  minEdgeBps?: number
  ledgerPath?: string
  onRound?: (round: ScanRoundResult) => void
  onSettlement?: (check: PaperLatencyCheck) => void
}
