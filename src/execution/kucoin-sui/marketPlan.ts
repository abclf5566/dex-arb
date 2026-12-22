import type * as clients from '../../strategies/kucoin-sui-arb/clients.ts'
import { kucoinTakerFeeBpsFromCategory } from '../../strategies/kucoin-sui-arb/calculator.ts'
import { evaluateQuote } from '../../strategies/kucoin-sui-arb/evaluator.ts'
import { SUI_TOKEN, toRawUnits } from '../../strategies/kucoin-sui-arb/tokens.ts'
import type { KucoinChainStatus, KucoinSymbolInfo } from '../../strategies/kucoin-sui-arb/types.ts'
import { baseLot, baseMinSizeRaw, planOutput } from './amounts.ts'
import { computeDynamicSlippage, formatExecutionDiagnostics, HARD_EXEC_LEG_SLIPPAGE_CAP_BPS, MAX_ORDERBOOK_SLIPPAGE_BPS } from './dynamicSlippage.ts'

export function marketRules(info: KucoinSymbolInfo, decimals: number, sell: boolean) {
    const tick = toRawUnits(Number(info.priceIncrement ?? '0.0000000001'), 10)
    if (tick <= 0n) throw Error('invalid_increment')
    const lot = baseLot(info.baseIncrement, decimals)
    const minSize = sell ? baseMinSizeRaw(info.baseMinSize, decimals, lot) : lot
    const minFunds = sell ? Math.max(Number(info.minFunds ?? 0), Number(info.quoteMinSize ?? 0)) : 0
    return { tick, lot, minSize, minFunds }
}

export async function fetchSuiMarket(api: typeof clients) {
    const [chain, info, book] = await Promise.all([
        api.fetchKucoinCurrencySui('SUI'), api.fetchKucoinSymbol('SUI-USDT'), api.fetchKucoinOrderbook('SUI-USDT')
    ])
    if (chain?.isDepositEnabled !== true) throw Error('sui_deposit_disabled')
    if (info?.enableTrading !== true) throw Error('sui_trading_disabled')
    const takerFeeBps = kucoinTakerFeeBpsFromCategory(info.feeCategory)
    if (takerFeeBps === null) throw Error('sui_trading_disabled')
    if (!Array.isArray(book?.bids) || !book.bids.length) throw Error('quote')
    return { chain, bids: book.bids, rules: { ...marketRules(info, SUI_TOKEN.decimals, true), takerFeeBps } }
}

function checkedLimit(path: 1 | 2, price: number, slip: number, edge: number, tick: bigint, floor: number, minEdge: number) {
    const dynamic = computeDynamicSlippage(path, price, slip, edge, tick, floor)
    const limit = MAX_ORDERBOOK_SLIPPAGE_BPS + HARD_EXEC_LEG_SLIPPAGE_CAP_BPS + Number(tick) / 1e10 / price * 10000
    if (!Number.isFinite(edge) || edge < minEdge || !Number.isFinite(slip) || slip > MAX_ORDERBOOK_SLIPPAGE_BPS ||
        !(price > 0) || !(dynamic.kucoinLimitPrice > 0) || !(dynamic.kucoinLimitSlippageBps <= limit))
        throw Error('edge_or_slippage' + formatExecutionDiagnostics({ ...dynamic, edgeBps: edge, slippageBps: slip }))
    return dynamic
}

export function checkSellFunds(size: bigint, decimals: number, price: number, minFunds: number) {
    if (Number.isFinite(minFunds) && minFunds > 0 && Number(size) / 10 ** decimals * price < minFunds)
        throw Error('sell_size_below_min_funds')
}

interface MarketQuote {
    path: 1 | 2
    input: Parameters<typeof evaluateQuote>[0]
    target: Parameters<typeof evaluateQuote>[1]
    outputRaw: bigint
    rules: ReturnType<typeof marketRules>
    chain: KucoinChainStatus
    sui?: Awaited<ReturnType<typeof fetchSuiMarket>>
    minEdge?: number
    floor?: number
}

// The scanner ranks all viable quotes. Execution also enforces its edge threshold and any authorized slippage floor.
export function planMarketQuote(quote: MarketQuote) {
    const { path, input, target, outputRaw, rules, chain, minEdge = -Infinity, floor = 0 } = quote
    const sui = path === 1 ? quote.sui : undefined
    const receiving = sui?.rules ?? rules
    const output = planOutput(path, outputRaw, target.decimals, receiving.lot, path === 2 ? chain : sui?.chain, receiving.minSize)
    const context = sui ? { ...input, suiBids: sui.bids, suiTakerFeeBps: sui.rules.takerFeeBps } : input
    const result = evaluateQuote(context, target, path, output.sellableRaw)
    if (!result) throw Error('quote')
    const { edge, price, slippageBps, suiSellPrice, suiSellSlippageBps } = result
    const dynamic = checkedLimit(path, price, slippageBps, edge, rules.tick, floor, minEdge)
    let suiSell
    if (sui) {
        if (suiSellPrice === undefined || suiSellSlippageBps === undefined) throw Error('quote')
        const limit = checkedLimit(2, suiSellPrice, suiSellSlippageBps, edge, sui.rules.tick, floor, minEdge)
        checkSellFunds(output.sellableRaw, SUI_TOKEN.decimals, limit.kucoinLimitPrice, sui.rules.minFunds)
        suiSell = { ...sui.rules, limitPrice: limit.kucoinLimitPrice, slippageBps: suiSellSlippageBps }
    } else if (path === 2) {
        checkSellFunds(output.sellableRaw, target.decimals, dynamic.kucoinLimitPrice, rules.minFunds)
    }
    return { ...rules, ...output, ...dynamic, ...result, suiSell }
}
