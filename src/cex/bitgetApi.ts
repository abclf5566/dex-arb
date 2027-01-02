import { depth, midpoint, pairFor, tradingFee } from './unified.ts'
import { tradeRate, type CurrencyNetwork } from './feeManager.ts'
import { endpoint, type ClientOptions } from './ccxtFactory.ts'
import type { NetworkStatus, MarketRules } from './baseExchange.ts'
import { SUI_TOKEN } from '../strategies/kucoin-sui-arb/tokens.ts'
import { isDecimal } from '../core/amounts.ts'
import { serialize } from '../core/concurrency.ts'
import type { OrderRequest } from '../core/ports.ts'

type BitgetMode = 'public' | 'read' | 'lookup' | 'write'
type BitgetClient = InstanceType<typeof import('ccxt').bitget>
export type BitgetInvoke = <T>(mode: BitgetMode, send: (api: BitgetClient) => Promise<T>) => Promise<T>

// CCXT probes /api/v3/account/settings and routes a unified account to the v3 API.
// The account mode is deliberately not pinned here, so the routing stays CCXT's decision.
export function bitgetApi(live: boolean, request?: typeof fetch, options: ClientOptions = {}): BitgetInvoke {
    return endpoint('bitget', live, request, options) as BitgetInvoke
}

export const bitgetPair = pairFor('bitget')

// Bitget publishes decimal places, not increments.
export function stepOf(places: string | undefined) {
    if (typeof places !== 'string' || !/^\d{1,2}$/.test(places) || Number(places) > 18) throw Error('bitget_invalid_pair')
    return Number(places) === 0 ? '1' : '0.' + '0'.repeat(Number(places) - 1) + '1'
}

type BitgetSymbol = {
    symbol: string; baseCoin: string; quoteCoin: string; status: string
    pricePrecision: string; quantityPrecision: string; quotePrecision: string
    minTradeUSDT?: string; minOrderAmount?: string; takerFeeRate?: string
}
type BitgetChain = {
    chain: string; withdrawable: string; rechargeable: string
    withdrawFee: string; extraWithdrawFee?: string; minDepositAmount?: string; minWithdrawAmount: string
    contractAddress: string; withdrawMinScale: string
}
type BitgetCoin = { coin: string; chains?: BitgetChain[] }

const MARKET_TTL_MS = 10 * 60_000
type MarketCache = { at: number; reload: boolean; markets?: ReturnType<BitgetClient['loadMarkets']>; currencies?: BitgetCoin[] }
const caches = new WeakMap<object, MarketCache>()

function cacheOf(api: BitgetClient) {
    let cache = caches.get(api)
    if (!cache || Date.now() - cache.at > MARKET_TTL_MS) {
        cache = { at: Date.now(), reload: cache !== undefined }
        caches.set(api, cache)
    }
    return cache
}

// fetchCurrencies is CCXT's unified coin list; its raw info keeps extraWithdrawFee, withdrawMinScale and contractAddress.
async function coins(invoke: BitgetInvoke): Promise<BitgetCoin[]> {
    return invoke('public', async api => {
        const cache = cacheOf(api)
        if (!cache.currencies) {
            const all = await api.fetchCurrencies()
            cache.currencies = Object.values(all ?? {}).map(c => c.info as BitgetCoin).filter(c => typeof c?.coin === 'string')
        }
        return cache.currencies
    })
}

export async function bitgetCurrencies(invoke: BitgetInvoke): Promise<CurrencyNetwork[]> {
    return (await coins(invoke)).map(c => ({
        currency: c.coin,
        chains: c.chains?.filter(x => x.chain === 'SUI').map(x => ({
            chainId: 'sui', contractAddress: x.contractAddress,
            isDepositEnabled: x.rechargeable === 'true', isWithdrawEnabled: x.withdrawable === 'true',
        })),
    }))
}

async function bitgetNetwork(invoke: BitgetInvoke, currency: string): Promise<NetworkStatus | null> {
    const chain = (await coins(invoke)).find(x => x.coin === currency)?.chains?.find(x => x.chain === 'SUI')
    if (!chain) return null
    // A burn fee on withdrawal would change the credited amount; refuse to quote it as a fixed fee.
    if (chain.extraWithdrawFee !== undefined && !/^0(?:\.0+)?$/.test(chain.extraWithdrawFee)) throw Error('bitget_extra_withdraw_fee')
    const places = Number(chain.withdrawMinScale)
    if (!/^\d+$/.test(chain.withdrawMinScale) || places > 18) throw Error('bitget_precision_missing')
    const fee = isDecimal(chain.withdrawFee) ? chain.withdrawFee : ''
    return {
        withdrawalSource: fee ? 'public' : 'missing', chainId: 'sui',
        contractAddress: currency === 'SUI' && !chain.contractAddress ? SUI_TOKEN.coinType : chain.contractAddress,
        precision: places, withdrawPrecision: places,
        depositMinSize: chain.minDepositAmount ?? null,
        isDepositEnabled: chain.rechargeable === 'true', isWithdrawEnabled: chain.withdrawable === 'true',
        withdrawalMinFee: fee, withdrawalMinSize: isDecimal(chain.minWithdrawAmount) ? chain.minWithdrawAmount : '',
    }
}

async function markets(invoke: BitgetInvoke) {
    return invoke('public', async api => {
        const cache = cacheOf(api)
        if (!cache.markets) {
            cache.markets = api.loadMarkets(cache.reload).catch(error => {
                cache.reload = true
                delete cache.markets
                throw error
            })
        }
        await cache.markets
        return api
    })
}

export async function bitgetSpotPairs(invoke: BitgetInvoke) {
    const api = await markets(invoke)
    const pairs: string[] = []
    for (const symbol of api.symbols) {
        const m = api.markets![symbol]
        if (m?.spot && m.info?.quoteCoin === 'USDT' && m.info?.status === 'online') pairs.push(m.info.baseCoin + '-USDT')
    }
    return pairs
}

async function symbolInfo(invoke: BitgetInvoke, symbol: string) {
    const id = bitgetPair(symbol)
    const api = await markets(invoke)
    const item = api.markets_by_id?.[id]?.find(m => m?.spot)?.info as BitgetSymbol | undefined
    const min = item?.minOrderAmount ?? item?.minTradeUSDT
    if (!item || item.quoteCoin !== 'USDT' || !isDecimal(min)) throw Error('bitget_invalid_pair')
    return { item, min: min! }
}

export function bitgetMarkets(invoke: BitgetInvoke, authenticated: boolean) {
    const network = (currency: string) => bitgetNetwork(invoke, currency)
    async function market(symbol: string): Promise<MarketRules> {
        const { item, min } = await symbolInfo(invoke, symbol)
        const fees = authenticated ? await invoke<ReturnType<typeof tradeRate>>('read', async api => {
            const info = await tradingFee(api, bitgetPair(symbol)) as { makerFeeRate: string; takerFeeRate: string }
            return tradeRate(info.makerFeeRate, info.takerFeeRate)
        }) : undefined
        const pub = item.takerFeeRate
        return {
            ...(fees ?? { tradeSource: 'public' as const, takerFeeRate: pub, takerFeeBps: Math.ceil(Number(pub) * 10000) }),
            enableTrading: item.status === 'online', feeCategory: 0,
            baseIncrement: stepOf(item.quantityPrecision), quoteIncrement: stepOf(item.quotePrecision),
            priceIncrement: stepOf(item.pricePrecision), minFunds: min,
        }
    }
    const orderbook = (symbol: string) => invoke('public', api => depth(api, bitgetPair(symbol), 100))
    const mid = async (symbol: string) => midpoint(await orderbook(symbol))
    return { market, network, orderbook, mid }
}

// createOrder formats qty with the base step. A UTA market buy sends the quote amount in qty, so pin the quote step.
export function bitgetPlace(invoke: BitgetInvoke, order: OrderRequest, quoteIncrement: string | undefined) {
    return invoke('write', api => serialize('spot:bitget:' + order.symbol, async () => {
        const id = bitgetPair(order.symbol)
        const symbol = id.slice(0, -4) + '/USDT'
        // A lookup may have registered a symbol without precision before discovery.
        if (api.markets?.[symbol]?.precision?.amount === undefined || api.markets?.[symbol]?.precision?.price === undefined)
            await api.loadMarkets(api.markets !== undefined)
        const market = api.markets?.[symbol]
        if (market?.id !== id || !market.spot || market.precision?.amount === undefined || market.precision.price === undefined)
            throw Error('bitget_invalid_pair')
        const byFunds = order.type === 'market' && order.side === 'buy'
        // Give this buy a private view of just its symbol. Never patch shared precision or limits.
        const client: BitgetClient = byFunds ? Object.create(api) : api
        if (byFunds) {
            client.markets = Object.create(api.markets!)
            client.markets![symbol] = { ...market, precision: { ...market.precision, amount: quoteIncrement } }
            // Passing the flag in params would copy it into the UTA request body.
            client.options = Object.create(api.options)
            client.options.createOrder = { ...api.options.createOrder, createMarketBuyOrderRequiresPrice: false }
        }
        const params = {
            clientOid: order.clientOid,
            ...(order.type === 'limit' ? { timeInForce: 'IOC' } : {}),
        }
        const amount = Number(byFunds ? order.funds : order.size)
        const placed = await client.createOrder(symbol, order.type, order.side, amount,
            order.type === 'limit' ? Number(order.price) : undefined, params)
        return placed.id
    }))
}
