import { endpoint, type ClientOptions } from './ccxtFactory.ts'
import { cachedRead, type CurrencyNetwork } from './feeManager.ts'
import { depth, midpoint } from './unified.ts'
import { decimal, isDecimal, raw } from '../core/amounts.ts'
import type { MarketRules, NetworkStatus } from './baseExchange.ts'
import type { OrderRequest } from '../core/ports.ts'
import { SUI_TOKEN } from '../strategies/kucoin-sui-arb/tokens.ts'

export const MEXC_SUI_NETWORK = 'SUI'
export const MEXC_STAGE2_PENDING = Object.freeze({ suiNetwork: false, missCodes: false })
export const mexcPair = (symbol: string) => symbol.replace('-', '').toUpperCase()

type Client = InstanceType<typeof import('ccxt').mexc>
export type MexcInvoke = <T>(mode: 'public' | 'read' | 'lookup' | 'write', send: (api: Client) => Promise<T>) => Promise<T>
type Network = {
    network?: string; netWork?: string; contract?: string; depositEnable?: boolean; withdrawEnable?: boolean
    withdrawFee?: string; withdrawMin?: string
}
type Coin = { coin: string; networkList?: Network[] }
type Pair = {
    symbol: string; baseAsset: string; quoteAsset: string; status: string; isSpotTradingAllowed: boolean
    baseAssetPrecision: string | number; quoteAssetPrecision: string | number
    quoteAmountPrecisionMarket?: string; quoteAmountPrecision?: string; baseSizePrecision?: string
    makerCommission?: string; takerCommission?: string
}

// Cache full lists on the client, including the implicit reads made by CCXT loadMarkets().
const configured = new WeakSet<Client>()
function cachedList<P extends object, T>(fetchList: (params?: P) => Promise<T>) {
    const all = cachedRead(10 * 60_000, () => fetchList())
    return (params?: P) => params && Object.keys(params).length ? fetchList(params) : all('all')
}

export function mexcApi(live: boolean, request?: typeof fetch, options: ClientOptions = {}): MexcInvoke {
    const invoke = endpoint('mexc', live, request, options) as MexcInvoke
    return (mode, send) => invoke(mode, api => {
        if (!configured.has(api)) {
            api.fetchSpotMarkets = cachedList(api.fetchSpotMarkets.bind(api))
            // raw-endpoint: share the private coin configuration snapshot with CCXT's currency loader.
            api.spotPrivateGetCapitalConfigGetall = cachedList(api.spotPrivateGetCapitalConfigGetall.bind(api))
            configured.add(api)
        }
        return send(api)
    })
}

async function pairs(invoke: MexcInvoke) {
    const markets = await invoke('public', api => api.fetchSpotMarkets())
    return markets.filter(m => m && m.spot !== false).map(m => m!.info as Pair)
}

async function coins(invoke: MexcInvoke): Promise<Coin[]> {
    // raw-endpoint: coin config needs raw contract, depositEnable, withdrawEnable, withdrawFee, withdrawMin and netWork/network.
    const rows = await invoke('read', api => api.spotPrivateGetCapitalConfigGetall())
    if (!Array.isArray(rows)) throw Error('mexc_invalid_currencies')
    return rows
}

const suiRows = (c: Coin) => c.networkList?.filter(n => (n.netWork ?? n.network)?.toUpperCase() === MEXC_SUI_NETWORK) ?? []
const active = (p: Pair) => p.status === '1' && p.isSpotTradingAllowed === true

function chain(currency: string, n: Network) {
    return {
        chainId: 'sui', contractAddress: n.contract || (currency === 'SUI' ? SUI_TOKEN.coinType : ''),
        isDepositEnabled: n.depositEnable === true, isWithdrawEnabled: n.withdrawEnable === true,
    }
}

export async function mexcCurrencies(invoke: MexcInvoke): Promise<CurrencyNetwork[]> {
    return (await coins(invoke)).map(c => ({ currency: c.coin, chains: suiRows(c).map(n => chain(c.coin, n)) }))
}

export async function mexcSpotPairs(invoke: MexcInvoke) {
    return (await pairs(invoke)).filter(p => active(p) && p.quoteAsset === 'USDT').map(p => p.baseAsset + '-USDT')
}

function increment(places: number | string) {
    if (!/^\d{1,2}$/.test(String(places)) || Number(places) > 18) throw Error('mexc_invalid_precision')
    return decimal(1n, Number(places))
}

export function mexcMarkets(invoke: MexcInvoke, _authenticated: boolean) {
    async function network(currency: string): Promise<NetworkStatus | null> {
        const coin = (await coins(invoke)).find(c => c.coin === currency)
        const row = coin && suiRows(coin)[0]
        if (!row) return null
        const fee = isDecimal(row.withdrawFee) ? row.withdrawFee : ''
        return {
            ...chain(currency, row), withdrawalSource: fee ? 'account' : 'missing',
            withdrawalMinFee: fee, withdrawalMinSize: isDecimal(row.withdrawMin) ? row.withdrawMin : '',
        }
    }

    async function market(symbol: string): Promise<MarketRules> {
        const item = (await pairs(invoke)).find(p => p.symbol === mexcPair(symbol) && p.quoteAsset === 'USDT')
        if (!item) throw Error('mexc_invalid_pair')
        const priceIncrement = increment(item.quoteAssetPrecision)
        const baseMinSize = String(item.baseSizePrecision ?? '')
        const takerFeeRate = item.takerCommission == null ? undefined : String(item.takerCommission)
        return {
            enableTrading: active(item), feeCategory: 0, tradeSource: 'public',
            baseIncrement: increment(item.baseAssetPrecision), priceIncrement, quoteIncrement: priceIncrement,
            minFunds: String(item.quoteAmountPrecisionMarket || item.quoteAmountPrecision || '1'),
            baseMinSize: !baseMinSize || /^0+(?:\.0+)?$/.test(baseMinSize) ? undefined : baseMinSize,
            makerFeeRate: item.makerCommission == null ? undefined : String(item.makerCommission), takerFeeRate,
            takerFeeBps: isDecimal(takerFeeRate) ? Math.ceil(Number(takerFeeRate) * 10000) : undefined,
        }
    }
    const orderbook = (symbol: string) => invoke('public', api => depth(api, mexcPair(symbol), 100))
    const mid = async (symbol: string) => midpoint(await orderbook(symbol))
    return { network, market, orderbook, mid }
}

// The order was floored against the planning snapshot. Reject further rounding by CCXT.
export function mexcPlace(invoke: MexcInvoke, order: OrderRequest) {
    return invoke('write', async api => {
        const { type, side, size, price, funds, clientOid } = order
        const symbol = order.symbol.replace('-', '/')
        if (!clientOid || !/^[A-Z0-9]+\/USDT$/.test(symbol) || type === 'limit' && order.timeInForce !== 'IOC')
            throw Error('invalid_spot_order')
        // A prior lookup may have registered just the symbol without any precision.
        if (api.markets?.[symbol]?.precision?.amount === undefined) await api.loadMarkets(true)
        const byCost = type === 'market' && side === 'buy'
        const amount = Number(byCost ? funds : size)
        const formatted = byCost ? api.costToPrecision(symbol, amount) : api.amountToPrecision(symbol, amount)
        if (raw(formatted!, 18) !== raw((byCost ? funds : size)!, 18) ||
            price && raw(api.priceToPrecision(symbol, Number(price))!, 18) !== raw(price, 18)) throw Error('spot_precision_changed')
        const params = { clientOrderId: clientOid, ...(type === 'limit' ? { timeInForce: 'IOC' } : {}), ...(byCost ? { cost: amount } : {}) }
        const placed = await api.createOrder(symbol, type, side, amount, price === undefined ? undefined : Number(price), params)
        return placed.id
    })
}
