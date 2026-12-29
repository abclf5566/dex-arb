import { bind, primary, validateAdapters } from '../../adapters/index.ts'
import { exposure, ledgerFor, inventory } from '../../core/corridors.ts'
import { loadRecords } from '../../core/ledger.ts'
import { liveLimits } from './liveLimits.ts'
import { loopPolicy, MIN_LIVE_LOOP_USD } from '../../core/closedLoopCaps.ts'
import * as clients from '../../strategies/kucoin-sui-arb/clients.ts'
import { SUI_TOKEN } from '../../strategies/kucoin-sui-arb/tokens.ts'
import { kucoin } from '../../cex/kucoin.ts'
import { sui } from '../../adapters/sui.ts'
import { reservedSui } from './concurrencyGuards.ts'
import type { loadPolicy } from './riskGuard.ts'
import type { KucoinSuiExecConfig, Path1Request } from './types.ts'
import type { Dependencies } from './engine.ts'

export type MockExchange = NonNullable<Parameters<typeof kucoin>[2]>
export function session(c: KucoinSuiExecConfig, deps: Dependencies, path: 1 | 2, r: Path1Request,
    dry: boolean, policy?: ReturnType<typeof loadPolicy>) {
    const { whitelistedSuiAddress: owner } = c
    const profile = deps.corridor ?? primary
    validateAdapters(profile)
    const live = !dry && !deps.testPolicy
    const requested = deps.closedLoop?.totalUsd ?? c.watchUsd ?? r.usd
    const limit = live ? liveLimits(profile, policy!, requested, !!deps.closedLoop).limit : deps.testCapitalCents ?? Infinity
    if (live && deps.closedLoop) {
        if (r.usd < MIN_LIVE_LOOP_USD || deps.closedLoop.totalUsd > loopPolicy(profile.id).totalUsd) throw Error('invalid_live_loop')
        if (exposure(loadRecords(ledgerFor(profile)), profile.id).used) throw Error('unresolved_production_trade')
    }
    const api = { ...clients, ...deps.publicClients }
    const options = { owner, proxyUrl: c.proxyUrl, live }
    const { exchange, chain } = profile === primary && (deps.kucoin || deps.sui || deps.publicClients || deps.balance) ? {
        exchange: kucoin(profile, options, deps.kucoin, api),
        chain: sui(profile, options, deps.sui, deps.balance, api.fetchAftermathQuote)
    } : bind(profile, options)
    const marketData = {
        ...api, fetchKucoinOrderbook: exchange.orderbook, fetchAftermathQuote: chain.quote, fetchKucoinSymbol: exchange.market,
        fetchKucoinCurrencySui: exchange.network, fetchKucoinMidPrice: exchange.mid
    }
    const reserve = policy?.reserve ?? 0n
    const floor = path === 1 ? reserve : inventory(profile, 0n, reserve).floor
    const retain = async () => !deps.closedLoop &&
        inventory(profile, await chain.balance(owner, SUI_TOKEN.coinType), reserve, reservedSui(owner)).retain
    return { profile, exchange, chain, marketData, backend: chain.backend, limit, floor, retain }
}
