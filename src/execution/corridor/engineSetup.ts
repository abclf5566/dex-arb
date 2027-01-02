import { sui } from '../../adapters/sui.ts'
import { loopPolicy, MIN_LIVE_LOOP_USD } from '../../core/closedLoopCaps.ts'
import * as clients from '../../strategies/kucoin-sui-arb/clients.ts'
import { SUI_TOKEN } from '../../strategies/kucoin-sui-arb/tokens.ts'
import { reservedSui } from './concurrencyGuards.ts'
import { retryContext } from './preSignRetry.ts'
import { execQuoteTimeout, executionQuote } from './execTimeout.ts'
import { primary, bindWithMocks, validateAdapters, type MockExchange } from '../../adapters/index.ts'
import { ledgerFor, exposure, inventory, type Corridor } from '../../core/corridors.ts'
import { tradeId, loadRecords, type LedgerRecord, type Path1State, type Path2State } from '../../core/ledger.ts'
import { proxyFor } from '../../cex/ccxtFactory.ts'
import { assertClosedLoopPlan, consumeClosedLoopCapability, type ClosedLoopCapability } from './closedLoopCapability.ts'
import { assertStage } from '../../core/rollout.ts'
import type { SpotCreditWait } from './engineHelpers.ts'
import { loadPolicy, corridorConfig, liveLimits, type verify } from './riskGuard.ts'
import type { readBalance, readTxReceipt } from './suiSwapAdapter.ts'
import type { ResolvedSuiTarget } from './discovery.ts'
import type { KucoinSuiExecConfig } from './watchTypes.ts'
import type { SuiAdapter } from './suiChecks.ts'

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

export interface Dependencies {
    execQuoteTimeoutMs?: number
    preSignRetryDelayMs?: number
    corridor?: Corridor; testCapitalCents?: number; sharedWallet?:boolean;
    closedLoop?: ClosedLoopCapability; resumeDeposit?: boolean; testPolicy?: ReturnType<typeof loadPolicy>; config?: Partial<KucoinSuiExecConfig>;
    publicClients?: Parameters<typeof verify>[4]; kucoin?: MockExchange; sui?: SuiAdapter; balance?: typeof readBalance;
    readTx?: typeof readTxReceipt; timeoutMs?: number; intervalMs?: number; spotCredit?: SpotCreditWait;
}

export function engineSetup(path: 1 | 2, r: Path1Request, deps: Dependencies) {
    const execQuoteTimeoutMs = execQuoteTimeout(deps.execQuoteTimeoutMs)
    const profile = deps.corridor ?? primary
    const c = corridorConfig(profile, deps.config)
    const returnSuiToCex=r.returnSuiToCex??c.returnSuiToCex===true
    const dryRun = c.liveTradingEnabled !== true || r.dryRun === true;
    const start = Date.now();
    const file = c.ledgerPath;
    if(deps.testPolicy&&(!deps.kucoin||!deps.sui||!deps.balance||deps.corridor && deps.corridor!==primary))throw Error('test_requires_mocks')
    const cap = deps.closedLoop
    if (cap !== undefined) consumeClosedLoopCapability(cap, path, r, file, profile.id)
    else if (!dryRun && !deps.testPolicy && file !== ledgerFor(profile)) throw Error('live_ledger_override_forbidden')
    c.proxyUrl = proxyFor(profile.exchange,deps.config?.proxyUrl)
    const policy = dryRun ? undefined : deps.testPolicy ?? loadPolicy(undefined, profile)
    if(!dryRun){
        if(!policy?.enabled||policy.owner!==c.whitelistedSuiAddress) throw Error('live_switches_disabled')
    }
    const profileId = profile.id
    const bucketKey = profileId === primary.id ? r.symbol : profileId + ':' + r.symbol
    const id = cap?.tradeId ?? r.tradeId ?? tradeId(path, bucketKey, r.usd, Math.floor(start/60000))
    const context = retryContext.getStore()
    if (context) context.trade = { tradeId:id, path, corridor:profileId, venue:profile.exchange }
    const assertPlan = cap ? (plan: { amount: bigint; mid: number }) => assertClosedLoopPlan(cap, plan) : undefined
    const allowLossTest = cap?.allowLossTest === true
    return { c, execQuoteTimeoutMs, returnSuiToCex, dryRun, start, file, allowLossTest, assertPlan, policy, id }
}

export function session(c: KucoinSuiExecConfig, deps: Dependencies, path: 1 | 2, r: Path1Request,
    dry: boolean, policy?: ReturnType<typeof loadPolicy>) {
    const owner = policy?.owner ?? c.whitelistedSuiAddress
    const profile = deps.corridor ?? primary
    validateAdapters(profile)
    const live = !dry && !deps.testPolicy
    const requested = deps.closedLoop?.totalUsd ?? c.watchUsd ?? r.usd
    let limit = deps.testCapitalCents ?? Infinity
    if (live) {
        if (deps.closedLoop) {
            assertStage(profile, 'contract', policy!.owner)
            limit = Math.round(requested * 100)
        } else limit = liveLimits(profile, policy!, requested).limit
    }
    if (live && deps.closedLoop) {
        if (r.usd < MIN_LIVE_LOOP_USD || deps.closedLoop.totalUsd > loopPolicy(profile.id).totalUsd) throw Error('invalid_live_loop')
        if (exposure(loadRecords(ledgerFor(profile)), profile.id).used) throw Error('unresolved_production_trade')
    }
    const api = { ...clients, ...deps.publicClients }
    const options = { owner, proxyUrl: c.proxyUrl, live }
    let { exchange, chain } = bindWithMocks(profile, options, deps, api)
    if (profile !== primary && (deps.sui || deps.balance || deps.publicClients)) {
        chain = sui(profile, options, deps.sui, deps.balance, api.fetchAftermathQuote)
    }
    const fetchAftermathQuote = deps.resumeDeposit ? chain.quote : executionQuote(chain.quote, deps.execQuoteTimeoutMs)
    const marketData = {
        ...api, fetchKucoinOrderbook: exchange.orderbook, fetchAftermathQuote, fetchKucoinSymbol: exchange.market,
        fetchKucoinCurrencySui: exchange.network, fetchKucoinMidPrice: exchange.mid
    }
    const reserve = policy?.reserve ?? 0n
    const floor = path === 1 ? reserve : inventory(profile, 0n, reserve).floor
    const retain = async () => !deps.closedLoop &&
        inventory(profile, await chain.balance(owner, SUI_TOKEN.coinType), reserve, reservedSui(owner)).retain
    return { profile, exchange, chain, marketData, backend: chain.backend, limit, floor, retain }
}
