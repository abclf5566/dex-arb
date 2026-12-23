import type * as clients from '../../strategies/kucoin-sui-arb/clients.ts'
import { kucoinTakerFeeBpsFromCategory } from '../../strategies/kucoin-sui-arb/calculator.ts'
import { evaluateQuote } from '../../strategies/kucoin-sui-arb/evaluator.ts'
import { SUI_TOKEN, toRawUnits } from '../../strategies/kucoin-sui-arb/tokens.ts'
import type { KucoinChainStatus, KucoinSymbolInfo } from '../../strategies/kucoin-sui-arb/types.ts'
import { baseLot, baseMinSizeRaw, planOutput } from './amounts.ts'
import { estimateReplenish, type ReplenishMarket } from './suiReplenishPlan.ts'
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
    replenish?: ReplenishMarket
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
    const quoted = evaluateQuote(context, target, path, output.sellableRaw)
    if (!quoted) throw Error('quote')
    const replenish = path === 2 ? quote.replenish : undefined
    if (path === 2 && !replenish) throw Error('sui_replenish_unavailable')
    const loopEdge = (sellableRaw: bigint) => {
        const evaluated = evaluateQuote(context, target, 2, sellableRaw)
        const proceeds = evaluated && 'netProceedsUsd' in evaluated ? evaluated.netProceedsUsd : undefined
        if (proceeds === undefined || !replenish) throw Error('quote')
        return estimateReplenish(replenish, proceeds, input.tradeSizeUsd / input.suiPriceUsd).edge
    }
    const result = replenish ? { ...quoted, edge: loopEdge(output.sellableRaw), scanEdge: loopEdge(output.sellableRaw) } : quoted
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
    const relaxed = relaxedOutputFloor({ path, context, target, outputRaw, output, receiving, chain: path === 2 ? chain : sui?.chain, minEdge, floor, edge,
        replenish, loopEdge,
        limitPrice: suiSell?.limitPrice ?? dynamic.kucoinLimitPrice,
        dexSlippageBps: dynamic.dexSlippageBps })
    return { ...rules, ...output, ...dynamic, ...result, suiSell, requiredOutputRaw: relaxed }
}

interface RelaxInput {
    path: 1 | 2
    context: Parameters<typeof evaluateQuote>[0]
    target: MarketQuote['target']
    outputRaw: bigint
    output: ReturnType<typeof planOutput>
    receiving: MarketQuote['rules']
    chain: KucoinChainStatus | null | undefined
    minEdge: number
    floor: number
    edge: number
    limitPrice: number
    dexSlippageBps: number
    replenish?: ReplenishMarket
    loopEdge: (sellableRaw: bigint) => number
}

// The quoted lot boundary is kept only while the next lower lot would fall below the edge threshold.
function relaxedOutputFloor(q: RelaxInput) {
    const { output, receiving: rules, floor } = q
    const required = output.requiredOutputRaw
    if (required <= 0n) return required
    // Loss-test closed loops keep the full DEX slippage budget; only the minimum sellable output is enforced.
    if (floor > 0) return output.minimumOutputRaw < required ? output.minimumOutputRaw : required
    const bps = Math.min(9999, Math.max(0, Math.floor(q.dexSlippageBps)))
    const slippageMin = q.outputRaw * BigInt(10000 - bps) / 10000n
    if (slippageMin >= required || !(q.edge >= q.minEdge)) return required
    const decimals = q.path === 1 ? SUI_TOKEN.decimals : q.target.decimals
    let lowest = required
    const creditFloor = (sellable: bigint) => planOutput(q.path, sellable, decimals, rules.lot, q.chain, rules.minSize)
    const target = slippageMin > output.minimumOutputRaw ? slippageMin : output.minimumOutputRaw
    const profitable = (sellable: bigint) => {
        let candidate: ReturnType<typeof planOutput>
        try { candidate = creditFloor(sellable) }
        catch { return undefined }
        const evaluated = evaluateQuote(q.context, q.target, q.path, candidate.sellableRaw)
        if (!evaluated) return undefined
        let candidateEdge = evaluated.edge
        if (q.replenish) {
            try { candidateEdge = q.loopEdge(candidate.sellableRaw) }
            catch { return undefined }
        }
        if (!(candidateEdge >= q.minEdge)) return undefined
        try { checkSellFunds(candidate.sellableRaw, decimals, q.limitPrice, rules.minFunds) }
        catch { return undefined }
        return candidate
    }
    // Smallest lot count whose approved credit boundary drops to the slippage floor.
    let span = 0n
    let probe = output.sellableRaw
    while (span <= 4096n && probe - rules.lot >= rules.lot && probe - rules.lot >= rules.minSize) {
        probe -= rules.lot
        span++
        let candidate: ReturnType<typeof planOutput>
        try { candidate = creditFloor(probe) }
        catch { break }
        if (candidate.requiredOutputRaw <= target) break
    }
    // Edge need not be monotonic in size, so scan downward only while every lower lot stays profitable.
    if (span <= 4096n) {
        for (let sellable = output.sellableRaw - rules.lot; span > 0n; sellable -= rules.lot, span--) {
            const candidate = profitable(sellable)
            if (!candidate) break
            lowest = candidate.requiredOutputRaw
            if (lowest <= target) break
        }
    }
    return lowest < output.minimumOutputRaw ? output.minimumOutputRaw : lowest
}
