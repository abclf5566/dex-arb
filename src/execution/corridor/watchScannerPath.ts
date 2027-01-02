import { filterTiersByDepth, generateCandidateTiers, passesDepthSafety, selectOptimalTier, type SizingConfig } from '../../core/dynamicSizing.ts'
import { ladder, single, type Choice, type Estimate } from '../../core/routing.ts'
import { prepareBuyQuote, prepareQuote } from '../../strategies/kucoin-sui-arb/calculator.ts'
import { SUI_GAS_SUI, toRawUnits } from '../../strategies/kucoin-sui-arb/tokens.ts'
import type { KucoinSymbolInfo } from '../../strategies/kucoin-sui-arb/types.ts'
import { marketRules, planMarketQuote } from './marketPlan.ts'
import { requiredSuiMist } from './concurrencyGuards.ts'
import { belowWithdrawMinimum } from './path1PartialFill.ts'
import { assertGasReserve, withdrawalUnit } from './riskGuard.ts'
import type { Route, ScanWallet } from './watchScanner.ts'

type Path = 1 | 2
type Market = Pick<Parameters<typeof planMarketQuote>[0], 'chain' | 'sui' | 'replenish' | 'input'>
type PathContext = Market & {
    target: Route['target']
    venue: string
    info: KucoinSymbolInfo
    returnSuiToCex: boolean
    threshold: number
    sizing: SizingConfig
    cash?: number
    nativeMist?: bigint
    wallet: () => ScanWallet | undefined
    compare?: boolean
    limited: boolean
    signal: AbortSignal
    cacheInfo: () => void
    swap: (path: Path, amount: bigint) => Promise<bigint>
    unavailable: (error: unknown) => undefined
}
type PathResult = {
    route?: Route
    trials: Choice[]
    display?: Choice
    winner?: Choice
    depthBlocked: number
    skippedNoRoute: number
    preSkipped: { gas_reserve: number; min_withdraw: number }
}

// Sequential scans publish each route and batch of trials as soon as they are available.
type Publisher = { route: (route: Route) => void; trials: (trials: Choice[]) => void }

export function createPathEvaluator(ctx: PathContext, publish?: Publisher) {
    const { chain, info, sui, replenish, input, target, venue, returnSuiToCex, threshold, sizing, signal, unavailable } = ctx
    const { gate, tradeSizeUsd: usd, suiPriceUsd, asks, bids } = input
    const withdrawFeeTokens=Number(chain.withdrawalMinFee)||0
    const bestAsk=Number(asks[0]?.[0]??0)
    const minFunds=Math.max(Number(info.minFunds??0)||0,Number(info.quoteMinSize??0)||0)

    return async function evaluatePath(path: Path): Promise<PathResult> {
        const result: PathResult = { trials: [], depthBlocked: 0, skippedNoRoute: 0,
            preSkipped: { gas_reserve: 0, min_withdraw: 0 } }
        if (signal.aborted || !gate.ok) return result
        if (path === 1 && String(chain.withdrawalMinFee ?? '').trim()==='') return result
        if (path === 1 && returnSuiToCex && !sui) return result
        if (path === 2 && !replenish) return result
        let rules, withdrawUnit
        try {
            rules = marketRules(info, target.decimals, path === 2)
            withdrawUnit = withdrawalUnit(target.decimals, chain.withdrawPrecision)
        } catch { return result }
        ctx.cacheInfo()
        const available = path===1 ? ctx.cash ?? Infinity :
            ctx.nativeMist===undefined ? Infinity : Number(ctx.nativeMist)*suiPriceUsd/1e9
        const maxUsd = Math.min(usd, available)
        // Withdrawal limits apply to the planned token fill or SUI buy-back, not the tier's USD value.
        const minFloorUsd = Math.max(Math.min(5, maxUsd), minFunds, path === 2 ? replenish?.minFunds ?? 0 : 0)
        const candidateTiers = generateCandidateTiers(maxUsd, minFloorUsd, sizing.tierFractions)
        const depth = filterTiersByDepth(candidateTiers, path === 1 ? asks : bids, path, sizing)
        if (!depth.passingTiers.length) {
            if (depth.blockReason === 'insufficient_depth_safety') result.depthBlocked++
            return result
        }
        let lastNoRoute=false, scanning=true
        // Reuse only unadjusted estimates for this route and this scan, never an execution quote.
        const estimates = new Map<number, Promise<Estimate | undefined>>()
        const route:Route = {
            asset:target.coinType,decimals:target.decimals,venue,target,path,
            available:Math.min(available,depth.maxSafeUsd),nativeCapacity:ctx.nativeMist,
            swap: amount => ctx.swap(path, amount),
            price(amount, override) {
                if (override !== undefined || signal.aborted) return estimate(amount, override)
                if (!estimates.has(amount)) estimates.set(amount, estimate(amount))
                return estimates.get(amount)!
            }
        }
        const estimate = async (amount: number, override?: bigint) => {
            if (signal.aborted || path === 1 && amount < minFunds) return
            // Split repricing and the comparison ladder are not additional candidate tiers.
            const skip = (reason: keyof PathResult['preSkipped']): undefined => {
                if (scanning && override === undefined && depth.passingTiers.includes(amount)) result.preSkipped[reason]++
            }
            const context={...input,tradeSizeUsd:amount}
            const purchase = path === 1 ? prepareBuyQuote(context, target) : undefined
            const request = purchase ? purchase.request : prepareQuote(context, target, path)
            if (purchase) {
                const { buy } = purchase
                if (buy.status === 'blocked') {
                    if (buy.blockReason === 'below_withdrawal_min_size' || buy.blockReason === 'withdrawal_fee_exceeds_balance')
                        skip('min_withdraw')
                    return
                }
                if (belowWithdrawMinimum(toRawUnits(buy.tokenBoughtKuCoin, target.decimals), withdrawUnit,
                    input.withdrawalMinFeeTokens, input.withdrawalMinSize, target.decimals)) return skip('min_withdraw')
            }
            if (!request) return
            const wallet = ctx.wallet()
            if (wallet) {
                const floor = path === 1 ? wallet.reserveMist : wallet.path2FloorMist ?? wallet.reserveMist
                try { assertGasReserve(wallet.balanceMist, requiredSuiMist(path, returnSuiToCex, request.amount), floor) }
                catch (error) {
                    if (error instanceof Error && error.message === 'insufficient_sui_gas_reserve') return skip('gas_reserve')
                    throw error
                }
            }
            const output=override ?? await route.swap(request.amount).catch(unavailable) ?? 0n
            if(ctx.limited && signal.aborted) return
            if(output<=0n){
                // Split comparisons may price this curve while other workers are still scanning.
                if(scanning){lastNoRoute=true;result.skippedNoRoute++}
                return
            }
            try {
                const plan=planMarketQuote({scanOnly:true,path,input:context,target,outputRaw:output,rules,chain,sui,replenish})
                const edge=plan.scanEdge
                if (Number.isFinite(edge)) return {usd:amount,profit:edge*amount/10000,edge,input:request.amount,output}
            } catch (error) {
                if (error instanceof Error && error.message === 'sui_withdraw_below_min_size') skip('min_withdraw')
                return
            }
        }
        result.route = route
        publish?.route(route)
        const fixedCostUsd = (path === 1
            ? (withdrawFeeTokens > 0 && bestAsk > 0 ? withdrawFeeTokens * bestAsk * 1.1 : 0)
            : (replenish ? Number(replenish.withdrawFeeMist) / 1e9 * replenish.entryAsk : 0)) + SUI_GAS_SUI * suiPriceUsd
        const selection = await selectOptimalTier({
            passingTiers: depth.passingTiers, minEdgeBps: threshold, fixedCostUsd,
            evaluate: async amount => {
                lastNoRoute = false
                const choice = await single(route, amount)
                return { choice, stop: lastNoRoute || signal.aborted }
            },
        })
        result.trials = selection.evaluated
        publish?.trials(result.trials)
        if (ctx.compare && selection.winner?.usd === 100) {
            const comparison = await ladder(100, async amount => {
                if (signal.aborted || available < amount ||
                    !passesDepthSafety(depth.availableDepthUsd, amount, sizing.depthSafetyMultiplier)) return
                return single(route, amount)
            }, selection.winner)
            const extra = comparison.slice(1)
            result.trials.push(...extra)
            publish?.trials(extra)
        }
        scanning = false
        result.display = selection.winner ?? selection.best
        result.winner = selection.winner
        return result
    }
}
