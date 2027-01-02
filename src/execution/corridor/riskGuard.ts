import { loopPolicy } from '../../core/closedLoopCaps.ts'
import { assertStage, rolloutMode } from '../../core/rollout.ts'
import { corridorOwner, loadWalletsConfig, normalizeSuiHexAddress, registeredWallet } from '../../core/walletAddress.ts'
import { primary, budget, type Corridor } from '../../core/corridors.ts'
import { LOCAL_SOCKS } from '../../cex/ccxtFactory.ts'
import { fetchSuiMarket, marketRules, planMarketQuote } from './marketPlan.ts'
import { fetchSuiReplenishMarket } from './suiReplenishPlan.ts'
import { unwindSlippageBps } from './unwindSlippage.ts'
import { withRedactedErrors } from '../../cex/errors.ts';
import * as clients from '../../strategies/kucoin-sui-arb/clients.ts';
import { normalizeSuiCoinType, KUCOIN_SUI_TARGETS, canonicalCoinTypeMatches, toRawUnits } from '../../strategies/kucoin-sui-arb/tokens.ts';
import { validateTokenGate, prepareQuote } from '../../strategies/kucoin-sui-arb/calculator.ts'
import { defaultLedger, hasManualReconcile,riskStats } from '../../core/ledger.ts';
import { DEFAULT_SIZING_CONFIG } from '../../core/dynamicSizing.ts';
import type { KucoinSuiExecConfig } from './watchTypes.ts'
import type { Path1Request } from './engineSetup.ts'
import type { LedgerRecord } from '../../core/ledger.ts'
const defaults = Object.freeze({
    returnSuiToCex:false, disableCircuitBreaker: false, liveTradingEnabled: false, maxTradeUsd: 100, minEdgeBps: 50,
            maxSlippageBps: 50, maxDailyLossUsd: 5, maxConsecutiveFailures: 2,
            depthSafetyMultiplier: DEFAULT_SIZING_CONFIG.depthSafetyMultiplier, depthBandBps: DEFAULT_SIZING_CONFIG.depthBandBps,
    proxyUrl: LOCAL_SOCKS, ledgerPath: defaultLedger
});

export function corridorConfig(profile: Corridor = primary, overrides?: Partial<KucoinSuiExecConfig>): KucoinSuiExecConfig {
    return { ...defaults, ...overrides, whitelistedSuiAddress: corridorOwner(profile) }
}

export const DEFAULT_KUCOIN_SUI_EXEC_CONFIG: KucoinSuiExecConfig = Object.freeze({
    ...defaults, get whitelistedSuiAddress() { return corridorOwner(primary) }
})

export const EXCLUDED_BASE_SYMBOLS = Object.freeze(['SUI', 'USDC'] as const);
export function guard(r: Path1Request, c: KucoinSuiExecConfig, rows: LedgerRecord[],path?:1|2) {
    if(hasManualReconcile(rows))throw Error("manual_reconcile_required")
    if (EXCLUDED_BASE_SYMBOLS.some(symbol => symbol === r.symbol)) throw Error('unsupported_live_symbol');
    if (![r.usd, c.maxTradeUsd, c.maxDailyLossUsd, c.maxConsecutiveFailures].every(x => Number.isFinite(x) &&
            x > 0) || r.usd > Math.min(100, c.maxTradeUsd) || !Number.isFinite(c.minEdgeBps) || c.minEdgeBps < 10 ||
            !Number.isInteger(c.maxSlippageBps) || c.maxSlippageBps < 1 || c.maxSlippageBps > 200 || c.minEdgeBps > 10000)
        throw Error('invalid_limits');
    unwindSlippageBps(c)
    if (c.disableCircuitBreaker !== true) {
        const { dailyPnl, failures } = riskStats(rows,Date.now(),{path});
        if (dailyPnl <= -c.maxDailyLossUsd || failures >= c.maxConsecutiveFailures) throw Error('breaker');
    }
    const owner = normalizeSuiHexAddress(c.whitelistedSuiAddress);
    if (r.address !== undefined && normalizeSuiHexAddress(r.address) !== owner)
        throw Error('destination');
    const target = r.target ?? KUCOIN_SUI_TARGETS.find(t => t.symbol === r.symbol);
    if (!target || target.symbol !== r.symbol || !/^[A-Z0-9]+$/.test(r.symbol) || target.kucoinCurrency !== r.symbol ||
            target.kucoinSymbol !== r.symbol + '-USDT' ||
        !Number.isInteger(target.decimals) || target.decimals < 0 || target.decimals > 18 ||
        normalizeSuiCoinType(target.coinType) !== target.coinType ||
        !verifyTokenIdentity("sui", target, {...target, coinType:r.coinType ?? target.coinType}).ok ||
            !canonicalCoinTypeMatches(r.coinType ?? target.coinType, target.coinType))
        throw Error('identity');
    return { target, owner };
}

export function withdrawalUnit(decimals: number, withdrawPrecision?: number) {
    const precision = withdrawPrecision ?? decimals
    if (!Number.isInteger(precision) || precision < 0 || precision > 18) throw Error('invalid_withdraw_precision')
    return 10n ** BigInt(Math.max(decimals - precision, 0))
}

export const verify = withRedactedErrors(async function verify(path: 1 | 2, r: Path1Request, c: KucoinSuiExecConfig,
            rows: LedgerRecord[], overrides: Partial<typeof clients> = {}, allowNegativeEdge = false, skipEntryEdge = false) {
    const { target: t, owner } = guard(r, c, rows,path);
    const api = { ...clients, ...overrides };
    const depositSui = path === 1 && (r.returnSuiToCex ?? c.returnSuiToCex)
    const [chain, info, book, mid, sui, replenish] = await Promise.all([
        api.fetchKucoinCurrencySui(t.kucoinCurrency), api.fetchKucoinSymbol(t.kucoinSymbol),
        api.fetchKucoinOrderbook(t.kucoinSymbol), api.fetchKucoinMidPrice('SUI-USDT'),
        depositSui ? fetchSuiMarket(api) : undefined,
        path === 2 ? fetchSuiReplenishMarket(api) : undefined
    ]);
    const gate = validateTokenGate(t, chain, info);
    if (!chain || !gate.ok || !verifyTokenIdentity('sui',t,{...t,coinType:chain.contractAddress}).ok)
        throw Error('token_gate');
    const min = Number(chain.withdrawalMinSize), fee = Number(chain.withdrawalMinFee);
    if (path===1 && (![chain.withdrawalMinSize, chain.withdrawalMinFee].every(x =>
        typeof x === 'number' || typeof x === 'string' && x.trim().length)
        || ![min, fee].every(x => Number.isFinite(x) && x >= 0)))
        throw Error('invalid_metadata');
    const withdrawUnit = withdrawalUnit(t.decimals, chain.withdrawPrecision)
    const rules = marketRules(info, t.decimals, path === 2)
    if (path===1 && r.usd < Math.max(Number(info.minFunds??0),Number(info.quoteMinSize??0))) throw Error('buy_below_minimum')
    const input = {
        asks: book.asks, bids: book.bids, gate, token: t.symbol, tradeSizeUsd: r.usd, suiPriceUsd: mid,
        withdrawalMinFeeTokens: fee, withdrawalMinSize: min
    };
    const request = prepareQuote(input, t, path);
    if (!request) throw Error('withdrawal_min');
    const { coinIn, coinOut, amount } = request;
    const quote = await api.fetchAftermathQuote(coinIn, coinOut, amount);
    const market = planMarketQuote({
        path, input, target: t, outputRaw: quote.coinOutRaw, rules, chain, sui,
        replenish,
        minEdge: allowNegativeEdge === true || skipEntryEdge === true ? -Infinity : c.minEdgeBps,
        floor: allowNegativeEdge === true ? c.maxSlippageBps : 0
    })
    return { withdrawUnit, takerFeeBps: gate.takerFeeBps, t, owner, mid, min, fee, amount, coinIn, coinOut, quote, replenish, ...market }
});

export function swapMinOut(plan: Awaited<ReturnType<typeof verify>>, input: bigint) {
    const denominator = plan.amount * 10000n
    const scaled = plan.quote.coinOutRaw * input * BigInt(10000 - plan.dexSlippageBps)
    const slippageMin = (scaled + denominator - 1n) / denominator
    // Path 1 swaps the actual receipt (capped at bought), which can differ from the planned net input in either direction.
    const scaledRequired = (plan.requiredOutputRaw * input + plan.amount - 1n) / plan.amount
    return slippageMin > scaledRequired ? slippageMin : scaledRequired
}

import {readFileSync} from 'node:fs'
import {verifyTokenIdentity} from '../../rules/validation.ts'
type PolicyPaths = { wallets: string; executor: string; rules: string }

export function liveSwitches(w: ReturnType<typeof loadWalletsConfig>, paths?: PolicyPaths) {
    const read = (path: string) => JSON.parse(readFileSync(paths ? path : new URL(path, import.meta.url), 'utf8'))
    const b = read(paths?.executor ?? '../../bots/executor/bot.config.json')
    const r = read(paths?.rules ?? '../../../config/rules.json')
    return [w, b, r].every(x => x.liveTradingEnabled === true) && w.mode === 'live' && b.mode === 'live'
}

export function loadPolicy(paths?: PolicyPaths, profile: Corridor = primary) {
    const registry = loadWalletsConfig(paths?.wallets)
    const { publicAddress: owner, gasReserveSui } = registeredWallet(profile, registry)
    const reserve = gasReserveSui ?? 0.5
    if (!Number.isFinite(reserve) || reserve < 0.5) throw Error('invalid_reserve')
    return { enabled: liveSwitches(registry, paths), owner, reserve: BigInt(Math.ceil(reserve * 1e9)) }
}
export function assertGasReserve(balance:bigint,spend:bigint,reserve=loadPolicy().reserve){
    if(balance<reserve+spend) throw Error('insufficient_sui_gas_reserve')
}
export function assertValidLiveDepositAddress(address:string, owner:string){
    if(typeof address !== 'string'||!/^0x[\da-f]{1,64}$/i.test(address)) throw Error('invalid_deposit_address')
    const normalized = normalizeSuiHexAddress(address)
    if(BigInt(normalized)===0n || normalized===normalizeSuiHexAddress(owner)) throw Error('invalid_deposit_address')
    return normalized
}

export const SUI_GAS_BUFFER_MIST = 100_000_000n
export function path2GasBuffer() {
    return 2n * SUI_GAS_BUFFER_MIST
}
export function availableSuiSwapMist(balanceMist: bigint, reserveMist: bigint): bigint {
    const available = balanceMist - reserveMist - path2GasBuffer()
    return available > 0n ? available : 0n
}

export function liveLimits(c: Corridor, policy: ReturnType<typeof loadPolicy>, usd: number, closedLoop = false) {
    if (policy?.enabled !== true || policy.owner !== corridorOwner(c))
        throw Error('live_switches_disabled')
    if (closedLoop) assertStage(c, 'contract', policy.owner)
    const rollout = closedLoop ? 'contract' : rolloutMode(c, policy.owner)
    const allocated = process.env.ARB_TOTAL_USD_CENTS !== undefined
    const normalLimit = allocated ? budget(c) : Number(toRawUnits(usd, 2))
    if (!allocated && (usd > defaults.maxTradeUsd || normalLimit < 1 || usd !== normalLimit / 100)) throw Error('invalid_watch_budget')
    const limit = rollout === 'canary' ? Math.min(normalLimit, Number(toRawUnits(loopPolicy(c.id).legUsd, 2))) : normalLimit
    return { limit, normalLimit, source: allocated ? 'allocation' : 'watch_usd', rollout } as const
}
