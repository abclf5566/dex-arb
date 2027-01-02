import type { SpotExchange } from '../cex/baseExchange.ts'
import type { DexPort, Factory } from '../core/ports.ts'
import { corridors, primary, type Corridor } from '../core/corridors.ts'
import type { kucoin } from '../cex/kucoin.ts'
import { discoverKucoinSuiTargets } from '../execution/corridor/discovery.ts'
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
const exchanges = new Map<string, Adapter>()
for (const exchange of new Set(corridors.map(c => c.exchange))) {
    const mod = await import(`../cex/${exchange}.ts`).catch(() => { throw Error('unsupported_adapter') })
    const create = mod[exchange], key = Object.keys(mod).find(k => k.startsWith('discover'))
    const discover = exchange === 'kucoin' ? discoverKucoinSuiTargets : key && mod[key]
    if (typeof create !== 'function' || typeof discover !== 'function') throw Error('unsupported_adapter')
    exchanges.set(exchange, { create, discover })
}
const chains = new Map<string, Factory<Chain, Connection>>([['sui', sui]])

export const corridorFor = (venue:string, chain='sui') => {
    const c = corridors.find(item => item.exchange === venue && item.chain === chain)
    if (!c) throw Error('unsupported_adapter')
    return c
}
export { primary }
export function validateAdapters(c: Corridor) {
    const adapter = exchanges.get(c.exchange), chain = chains.get(c.chain)
    if (!adapter || !chain) throw Error('unsupported_adapter')
    if (!corridors.includes(c)) throw Error('unknown_corridor')
    return { ...adapter, chain }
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
        exchange: (validateAdapters(profile).create as typeof kucoin)(profile, options, deps.kucoin, api),
        chain: sui(profile, options, deps.sui, deps.balance, api.fetchAftermathQuote)
    } : bind(profile, options)
}
