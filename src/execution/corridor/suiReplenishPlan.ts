import type * as clients from '../../strategies/kucoin-sui-arb/clients.ts'
import { walkOrderbookBuyQuote } from '../../core/orderbook.ts'
import { takerBps } from '../../strategies/kucoin-sui-arb/calculator.ts'
import { SUI_GAS_SUI, SUI_TOKEN } from '../../strategies/kucoin-sui-arb/tokens.ts'
import type { Levels } from '../../strategies/kucoin-sui-arb/types.ts'
import { baseLot, floorToLot } from './amounts.ts'

export interface ReplenishMarket {
    asks: Levels
    entryAsk: number
    takerFeeBps: number
    minFunds: number
    lot: bigint
    quoteIncrement: bigint
    withdrawFeeMist: bigint
    withdrawMinMist: bigint
    withdrawUnit: bigint
}

const positiveNumber = (value: unknown) => {
    const n = Number(value)
    return (typeof value === 'number' || typeof value === 'string' && value.trim() !== '') && Number.isFinite(n) && n >= 0
}

// KuCoin SUI withdrawal settings and the SUI-USDT ask book price the Path 2 leg that buys SUI back and returns it on chain.
export async function fetchSuiReplenishMarket(api: typeof clients): Promise<ReplenishMarket> {
    const [chain, info, book] = await Promise.all([
        api.fetchKucoinCurrencySui('SUI'), api.fetchKucoinSymbol('SUI-USDT'), api.fetchKucoinOrderbook('SUI-USDT')
    ])
    if (!chain || chain.chainId?.toLowerCase() !== 'sui') throw Error('sui_withdraw_disabled')
    if (chain.isWithdrawEnabled !== true) throw Error('sui_withdraw_disabled')
    if (info?.enableTrading !== true) throw Error('sui_trading_disabled')
    const takerFeeBps = takerBps(info)
    if (takerFeeBps === null) throw Error('sui_trading_disabled')
    if (![chain.withdrawalMinFee, chain.withdrawalMinSize].every(positiveNumber)) throw Error('invalid_metadata')
    const asks = book?.asks
    const entryAsk = Number(asks?.[0]?.[0])
    if (!Array.isArray(asks) || !asks.length || !(entryAsk > 0)) throw Error('quote')
    const precision = chain.withdrawPrecision
    const places = Number.isInteger(precision) && precision! >= 0 && precision! <= 9 ? precision! : 8
    return {
        asks, entryAsk, takerFeeBps, lot: baseLot(info.baseIncrement, SUI_TOKEN.decimals),
        minFunds: Math.max(Number(info.minFunds ?? 0) || 0, Number(info.quoteMinSize ?? 0) || 0),
        quoteIncrement: baseLot(info.quoteIncrement ?? '0.0001', 18),
        withdrawFeeMist: BigInt(Math.ceil(Number(chain.withdrawalMinFee) * 1e9 - 1e-6)),
        withdrawMinMist: BigInt(Math.ceil(Number(chain.withdrawalMinSize) * 1e9 - 1e-6)),
        withdrawUnit: 10n ** BigInt(9 - places),
    }
}

export function assertSuiWithdrawal(withdrawRaw: bigint, minMist: bigint, feeMist: bigint) {
    if (withdrawRaw < minMist || withdrawRaw <= feeMist) throw Error('sui_withdraw_below_min_size')
}

// Net USDT proceeds buy SUI on the ask book; taker fee, withdrawal fee and 8-decimal truncation reduce the SUI returned.
export function estimateReplenishEdge(market: ReplenishMarket, netProceedsUsd: number, spentSui: number, scanOnly = false) {
    if (!(netProceedsUsd >= market.minFunds) || !(netProceedsUsd > 0)) throw Error('sui_buyback_below_min_funds')
    const buy = walkOrderbookBuyQuote(market.asks, netProceedsUsd)
    if (!buy.ok) throw Error('quote')
    const gross = BigInt(Math.floor(buy.baseGross * 1e9))
    const boughtSuiMist = gross * BigInt(10000 - market.takerFeeBps) / 10000n / market.lot * market.lot
    if (scanOnly) assertSuiWithdrawal(floorToLot(boughtSuiMist, market.withdrawUnit), market.withdrawMinMist, market.withdrawFeeMist)
    else if (boughtSuiMist < market.withdrawMinMist || boughtSuiMist < market.withdrawUnit) throw Error('sui_withdraw_below_min_size')
    const receivedSuiMist = (boughtSuiMist - market.withdrawFeeMist) / market.withdrawUnit * market.withdrawUnit
    if (receivedSuiMist <= 0n) throw Error('sui_withdraw_fee_exceeds_balance')
    const receivedSui = Number(receivedSuiMist) / 1e9
    if (!(spentSui > 0)) throw Error('quote')
    return (receivedSui - spentSui - SUI_GAS_SUI) / spentSui * 10000
}
