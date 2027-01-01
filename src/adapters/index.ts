import { supportedVenue, type Venue } from '../cex/registry.ts'
import type { SpotExchange } from '../cex/baseExchange.ts'
import type { DexPort, Factory } from '../core/ports.ts'
import { corridors, type Corridor } from '../core/corridors.ts'
import { bybit, discoverBybit } from '../cex/bybit.ts'
import { bitget, discoverBitget } from '../cex/bitget.ts'
import { mexc, discoverMexc } from '../cex/mexc.ts'
import { gate, discoverGate } from '../cex/gate.ts'
import { discoverKucoinSuiTargets } from '../execution/corridor/discovery.ts'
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
    mexc: { create: mexc, discover: discoverMexc },
    gate: { create: gate, discover: discoverGate },
    bybit: { create: bybit, discover: discoverBybit },
    bitget: { create: bitget, discover: discoverBitget },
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
export type MockExchange = NonNullable<Parameters<typeof kucoin>[2]>
type Mocks = { kucoin?: MockExchange; sui?: Parameters<typeof sui>[2]; publicClients?: object; balance?: Parameters<typeof sui>[3] }
// Injected doubles are honored only on the primary corridor.
export function bindWithMocks(profile: Corridor, options: Connection, deps: Mocks,
    api: NonNullable<Parameters<typeof kucoin>[3]> & { fetchAftermathQuote: NonNullable<Parameters<typeof sui>[4]> }) {
    return profile === primary && (deps.kucoin || deps.sui || deps.publicClients || deps.balance) ? {
        exchange: kucoin(profile, options, deps.kucoin, api),
        chain: sui(profile, options, deps.sui, deps.balance, api.fetchAftermathQuote)
    } : bind(profile, options)
}
