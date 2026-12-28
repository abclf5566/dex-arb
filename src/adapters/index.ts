import { supportedVenue } from '../cex/ccxtFactory.ts'
import type { SpotExchange } from '../cex/baseExchange.ts'
import { compose, type DexPort, type Factory } from '../core/ports.ts'
import { corridors, type Corridor } from '../core/corridors.ts'
import { bybit, discoverBybit } from '../cex/bybit.ts'
import { gate, discoverGate } from '../cex/gate.ts'
import { discoverKucoinSuiTargets } from '../execution/kucoin-sui/discovery.ts'
import { kucoin } from '../cex/kucoin.ts'
import { sui } from './sui.ts'

export type Connection = {
    owner:string
    proxyUrl:string
    live:boolean
    onLookupMiss?:(status:number,code:string)=>void
    onAddressCreated?:()=>void
}
// The current execution recipe requires the extra market data and finality capabilities defined here.
type Chain = Omit<DexPort, 'quote' | 'buildAtomic'> & Pick<ReturnType<typeof sui>, 'backend' | 'quote' | 'buildAtomic'>
const exchanges = new Map<string, Factory<SpotExchange, Connection>>([['kucoin', kucoin], ['gate', gate], ['bybit', bybit]])
const chains = new Map<string, Factory<Chain, Connection>>([['sui', sui]])

export const discoveries = new Map([['kucoin',discoverKucoinSuiTargets],['gate',discoverGate],['bybit',discoverBybit]])
export const corridorFor = (venue:string) => {
    const c = corridors.find(item => item.exchange === venue && item.chain === 'sui')
    if (!c) throw Error('unknown_venue')
    return c
}
export const primary = corridors.find(c => c.id === 'kucoin-sui')!
export function validateAdapters(c: Corridor) {
    if (!corridors.includes(c)) throw Error('unknown_corridor')
    if (!supportedVenue(c.exchange) || !exchanges.has(c.exchange) || !discoveries.has(c.exchange) || !chains.has(c.chain))
        throw Error('unsupported_adapter')
}
export function bind(c: Corridor, options: Connection) {
    validateAdapters(c)
    return compose(c, exchanges, chains, options)
}
