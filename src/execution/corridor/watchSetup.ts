import { reservedSui, reservedUsdt } from './concurrencyGuards.ts'
import { SUI_TOKEN } from '../../strategies/kucoin-sui-arb/tokens.ts'
import { primary, validateAdapters, type bind } from '../../adapters/index.ts'
import { ledgerFor, inventory, type Corridor } from '../../core/corridors.ts'
import {validateSizingConfig} from '../../core/dynamicSizing.ts'
import {validate} from './discovery.ts'
import { proxyFor } from '../../cex/ccxtFactory.ts'
import { assertLiveAccountBinding, corridorConfig, loadPolicy, liveLimits, availableSuiSwapMist } from './riskGuard.ts'
import type { WatchDeps, WatchOptions } from './watchTypes.ts'

export function watchSetup(o:WatchOptions,d:WatchDeps){
    const {intervalSec=10,cooldownSec=30,refreshTokensMin=20,paths=[1,2],symbols='ALL',
        usd,minEdgeBps,maxSlippageBps,live,ledgerPath,maxTicks,disableCircuitBreaker}=o
    if(!Number.isFinite(intervalSec)||intervalSec<5) throw Error('invalid_interval')
    if(!Number.isFinite(cooldownSec)||cooldownSec<0) throw Error('invalid_cooldown')
    if(!Number.isFinite(refreshTokensMin)||refreshTokensMin<=0) throw Error('invalid_refresh_interval')
    if(!Array.isArray(paths)||!paths.length||!paths.every(x=>x===1||x===2)) throw Error('invalid_paths')
    validate(symbols)
    if(!Number.isFinite(usd)||usd<=0||usd>100||maxTicks!==undefined&&(!Number.isSafeInteger(maxTicks)||maxTicks<1)) throw Error('invalid_arguments')
    const profile = d.corridor ?? primary
    const adapter = validateAdapters(profile)
    if(live&&ledgerPath!==ledgerFor(profile)) throw Error('live_ledger_override_forbidden')
    const funding = live ? (d.loadPolicy ?? loadPolicy)(undefined, profile) : undefined
    if (funding) assertLiveAccountBinding(profile, funding.owner)
    const { limit, source } = funding ? liveLimits(profile, funding, usd) : { limit: Infinity, source: undefined }
    const proxyUrl = proxyFor(profile.exchange,o.proxyUrl)
    const sizing=validateSizingConfig({depthSafetyMultiplier:o.depthSafetyMultiplier,depthBandBps:o.depthBandBps})
    const config={...corridorConfig(profile),watchUsd:usd,proxyUrl,returnSuiToCex:o.returnSuiToCex===true,liveTradingEnabled:live,
        minEdgeBps,maxSlippageBps,...sizing,ledgerPath,disableCircuitBreaker}
    return {intervalSec,cooldownSec,refreshTokensMin,paths,symbols,usd,minEdgeBps,live,ledgerPath,maxTicks,disableCircuitBreaker,
        profile,adapter,funding,source,limit,proxyUrl,sizing,config}
}

type Bound = ReturnType<typeof bind>
export function watchLevels(d:WatchDeps,profile:Corridor,funding:ReturnType<typeof loadPolicy>|undefined,
    {exchange,chain}:Bound,log:(event:string,data:object)=>void){
    async function levels() {
        if (!funding || d.getPoolAvailableUsd) return
        const [balance, accounts] = await Promise.all([chain.balance(funding.owner, SUI_TOKEN.coinType), exchange.getAccounts('USDT')])
        const native = inventory(profile, balance, funding.reserve, reservedSui(funding.owner))
        const rawCash = accounts.filter(a=>a.currency==='USDT'&&['main','trade'].includes(a.type))
            .reduce((n,a)=>n+Number(a.available),0)
        const usedUsdt = Number(reservedUsdt(profile.exchange, profile.account)) / 1e18
        const cash = Math.max(0, rawCash - usedUsdt)
        if (cash <= 0 || native.retain) log('low_inventory', {cashLow:cash <= 0, nativeLow:native.low, retainNative:native.retain})
        return {cash, native, accounts, balance, owner: funding.owner, swap: availableSuiSwapMist(native.free,native.floor)}
    }
    return levels
}
