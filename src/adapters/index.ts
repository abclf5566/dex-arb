import { compose, type ExchangePort, type DexPort, type Factory } from '../core/ports.ts'
import { corridors, type Corridor } from '../core/corridors.ts'
import { kucoin } from './kucoin.ts'
import { sui } from './sui.ts'

export type Connection = { owner: string; proxyUrl: string; live: boolean }
// The current execution recipe requires the extra market data and finality capabilities defined here.
type Exchange = Omit<ExchangePort, 'market'> & Pick<ReturnType<typeof kucoin>, 'network' | 'mid' | 'market'>
type Chain = Omit<DexPort, 'quote' | 'buildAtomic'> & Pick<ReturnType<typeof sui>, 'backend' | 'quote' | 'buildAtomic'>
const exchanges = new Map<string, Factory<Exchange, Connection>>([['kucoin', kucoin]])
const chains = new Map<string, Factory<Chain, Connection>>([['sui', sui]])

export const primary = corridors.find(c => c.id === 'kucoin-sui')!
export function validateAdapters(c: Corridor) {
    if (!corridors.includes(c)) throw Error('unknown_corridor')
    if (!exchanges.has(c.exchange) || !chains.has(c.chain)) throw Error('unsupported_adapter')
}
export function bind(c: Corridor, options: Connection) {
    validateAdapters(c)
    return compose(c, exchanges, chains, options)
}
