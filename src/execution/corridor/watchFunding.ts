import type { bind } from '../../adapters/index.ts'
import { inventory, type Corridor } from '../../core/corridors.ts'
import { reservedSui } from './concurrencyGuards.ts'
import { SUI_TOKEN } from '../../strategies/kucoin-sui-arb/tokens.ts'
import { availableSuiSwapMist, type loadPolicy } from './riskGuard.ts'
import type { WatchDeps } from './watchTypes.ts'

type Bound = ReturnType<typeof bind>
export function watchLevels(d:WatchDeps,profile:Corridor,funding:ReturnType<typeof loadPolicy>|undefined,
    {exchange,chain}:Bound,config:{atomicDepositPtb:boolean},log:(event:string,data:object)=>void){
    async function levels() {
        if (!funding || d.getPoolAvailableUsd) return
        const [balance, accounts] = await Promise.all([chain.balance(funding.owner, SUI_TOKEN.coinType), exchange.getAccounts('USDT')])
        const native = inventory(profile, balance, funding.reserve, reservedSui(funding.owner))
        const cash = accounts.filter(a=>a.currency==='USDT'&&['main','trade'].includes(a.type))
            .reduce((n,a)=>n+Number(a.available),0)
        if (cash <= 0 || native.retain) log('low_inventory', {cashLow:cash <= 0, nativeLow:native.low, retainNative:native.retain})
        return {cash, native, swap: availableSuiSwapMist(native.free,native.floor,config.atomicDepositPtb)}
    }
    return levels
}
