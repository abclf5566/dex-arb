import { lstatSync, realpathSync } from 'node:fs'
import { basename, dirname, isAbsolute, resolve, sep } from 'node:path'
import { fileURLToPath } from 'node:url'

import { sui } from '../../adapters/sui.ts'
import * as clients from '../../strategies/kucoin-sui-arb/clients.ts'
import { SUI_TOKEN } from '../../strategies/kucoin-sui-arb/tokens.ts'
import { reservedSui } from './concurrencyGuards.ts'
import { retryContext } from './preSignRetry.ts'
import { execQuoteTimeout, executionQuote } from './execTimeout.ts'
import { primary, bindWithMocks, validateAdapters, type MockExchange } from '../../adapters/index.ts'
import { ledgerFor, inventory, loopPolicy, type Corridor } from '../../core/corridors.ts'
import { tradeId, type LedgerRecord, type Path1State, type Path2State } from '../../core/ledger.ts'
import { proxyFor } from '../../cex/ccxtFactory.ts'
import type { SpotCreditWait } from './engineHelpers.ts'
import { assertLiveAccountBinding, loadPolicy, corridorConfig, liveLimits, type verify } from './riskGuard.ts'
import type { readBalance, readTxReceipt } from './suiSwapAdapter.ts'
import type { ResolvedSuiTarget } from './discovery.ts'
import type { KucoinSuiExecConfig } from './watchTypes.ts'
import type { SuiAdapter } from './suiChecks.ts'

const root = fileURLToPath(new URL('../../../', import.meta.url))

function physicalPath(path: string): string {
    const suffix: string[] = []
    while (!lstatSync(path, { throwIfNoEntry: false })) {
        suffix.unshift(basename(path))
        path = dirname(path)
    }
    // Fail closed on dangling links, including a link at the final filename.
    return resolve(realpathSync.native(path), ...suffix)
}

function inside(path: string, directory: string) {
    return path === directory || path.startsWith(directory + sep)
}

export function assertIsolatedTestLedgerPath(ledgerPath: string, repoRoot = root) {
    const forbidden = Error('production_ledger_forbidden')
    if (typeof ledgerPath !== 'string' || !isAbsolute(ledgerPath)
        || !/^[A-Za-z0-9_-]+\.jsonl$/.test(basename(ledgerPath))) throw forbidden
    try {
        const path = resolve(ledgerPath)
        if (ledgerPath.split(sep).includes('..')) throw forbidden
        const physical = physicalPath(path)
        for (const base of new Set([root, repoRoot, process.cwd()])) {
            const directory = resolve(base, 'ledger')
            const actual = physicalPath(directory)
            if (inside(path, directory) && dirname(path) !== resolve(directory, 'closed-loop')) throw forbidden
            if ((inside(path, directory) || inside(physical, actual)) && dirname(physical) !== resolve(actual, 'closed-loop'))
                throw forbidden
        }
        const existing = lstatSync(path, { throwIfNoEntry: false })
        if (existing && (!existing.isFile() || existing.nlink !== 1)) throw forbidden
    } catch {
        throw forbidden
    }
}

export interface Path1Request {
    returnSuiToCex?: boolean; target?: ResolvedSuiTarget
    symbol: string; usd: number; address?: string; coinType?: string
    dryRun?: boolean; tradeId?: string
}

export type Path1Result = LedgerRecord & { path: 1; state: Path1State }
export type Path2Result = LedgerRecord & { path: 2; state: Path2State }

export interface Dependencies {
    execQuoteTimeoutMs?: number; preSignRetryDelayMs?: number
    corridor?: Corridor; testCapitalCents?: number; sharedWallet?:boolean;
    allowLossTest?: boolean; resumeDeposit?: boolean; testPolicy?: ReturnType<typeof loadPolicy>; config?: Partial<KucoinSuiExecConfig>;
    publicClients?: Parameters<typeof verify>[4]; kucoin?: MockExchange; sui?: SuiAdapter; balance?: typeof readBalance;
    readTx?: typeof readTxReceipt; timeoutMs?: number; intervalMs?: number; spotCredit?: SpotCreditWait;
}

export function engineSetup(path: 1 | 2, r: Path1Request, deps: Dependencies) {
    const execQuoteTimeoutMs = execQuoteTimeout(deps.execQuoteTimeoutMs)
    const profile = deps.corridor ?? primary
    const c = corridorConfig(profile, deps.config)
    const returnSuiToCex=r.returnSuiToCex??c.returnSuiToCex===true
    const dryRun = c.liveTradingEnabled !== true || r.dryRun === true;
    const start = Date.now(), file = c.ledgerPath
    if(deps.testPolicy&&(!deps.kucoin||!deps.sui||!deps.balance||deps.corridor && deps.corridor!==primary))throw Error('test_requires_mocks')
    const checkLedger = () => {
        if (dryRun || deps.testPolicy) return
        if (file === ledgerFor(profile)) {
            if (deps.allowLossTest === true) throw Error('live_ledger_override_forbidden')
            return
        }
        if (deps.allowLossTest === undefined || file !== loopPolicy(profile.id).ledger && basename(dirname(file)) !== 'closed-loop')
            throw Error('live_ledger_override_forbidden')
        assertIsolatedTestLedgerPath(file)
    }
    checkLedger()
    c.proxyUrl = proxyFor(profile.exchange,deps.config?.proxyUrl)
    const policy = dryRun ? undefined : deps.testPolicy ?? loadPolicy(undefined, profile)
    if (!dryRun && (!policy?.enabled || policy.owner !== c.whitelistedSuiAddress)) throw Error('live_switches_disabled')
    const profileId = profile.id
    const bucketKey = profileId === primary.id ? r.symbol : profileId + ':' + r.symbol
    const id = r.tradeId ?? tradeId(path, bucketKey, r.usd, Math.floor(start/60000))
    const context = retryContext.getStore()
    if (context) context.trade = { tradeId:id, path, corridor:profileId, venue:profile.exchange }
    const allowLossTest = deps.allowLossTest === true
    return { c, execQuoteTimeoutMs, returnSuiToCex, dryRun, start, file, allowLossTest, checkLedger, policy, id }
}

export function session(c: KucoinSuiExecConfig, deps: Dependencies, path: 1 | 2, r: Path1Request,
    dry: boolean, policy?: ReturnType<typeof loadPolicy>) {
    const owner = policy?.owner ?? c.whitelistedSuiAddress, profile = deps.corridor ?? primary
    validateAdapters(profile)
    const live = !dry && !deps.testPolicy
    const requested = c.watchUsd ?? r.usd
    if (live) assertLiveAccountBinding(profile, owner)
    const limit = live ? liveLimits(profile, policy!, requested).limit : deps.testCapitalCents ?? Infinity
    const api = { ...clients, ...deps.publicClients }, options = { owner, proxyUrl: c.proxyUrl, live }
    let { exchange, chain } = bindWithMocks(profile, options, deps, api)
    if (profile !== primary && (deps.sui || deps.balance || deps.publicClients)) {
        chain = sui(profile, options, deps.sui, deps.balance, api.fetchAftermathQuote)
    }
    const fetchAftermathQuote = deps.resumeDeposit ? chain.quote : executionQuote(chain.quote, deps.execQuoteTimeoutMs)
    const marketData = {
        ...api, fetchKucoinOrderbook: exchange.orderbook, fetchAftermathQuote, fetchKucoinSymbol: exchange.market,
        fetchKucoinCurrencySui: exchange.network, fetchKucoinMidPrice: exchange.mid
    }
    const reserve = policy?.reserve ?? 0n, floor = path === 1 ? reserve : inventory(profile, 0n, reserve).floor
    const retain = async () => deps.allowLossTest === undefined &&
        inventory(profile, await chain.balance(owner, SUI_TOKEN.coinType), reserve, reservedSui(owner)).retain
    return { profile, exchange, chain, marketData, backend: chain.backend, limit, floor, retain }
}
