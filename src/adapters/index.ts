import { supportedVenue, type Venue } from '../cex/registry.ts'
import type { SpotExchange } from '../cex/baseExchange.ts'
import type { DexPort, Factory } from '../core/ports.ts'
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
type Adapter = { create: Factory<SpotExchange, Connection>; discover: typeof discoverKucoinSuiTargets }
const exchanges: Record<Venue, Adapter> = {
    kucoin: { create: kucoin, discover: discoverKucoinSuiTargets },
    gate: { create: gate, discover: discoverGate },
    bybit: { create: bybit, discover: discoverBybit },
}
const chains = new Map<string, Factory<Chain, Connection>>([['sui', sui]])

export const corridorFor = (venue:string, chain='sui') => {
    const c = corridors.find(item => item.exchange === venue && item.chain === chain)
    if (!c) throw Error('unknown_venue')
    return c
}
export const primary = corridors.find(c => c.id === 'kucoin-sui')!
export function validateAdapters(c: Corridor) {
    if (!corridors.includes(c)) throw Error('unknown_corridor')
    const chain = chains.get(c.chain)
    if (!supportedVenue(c.exchange) || !chain) throw Error('unsupported_adapter')
    return { ...exchanges[c.exchange], chain }
}
export function bind(c: Corridor, options: Connection) {
    const { create, chain } = validateAdapters(c)
    return { exchange: create(c, options), chain: chain(c, options) }
}
