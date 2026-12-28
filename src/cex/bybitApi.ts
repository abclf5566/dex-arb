import { depth, midpoint } from './unified.ts'
import { privateApi, publicClient, type ClientOptions } from './ccxtFactory.ts'
import { ExchangeError, OrderNotFoundError } from './errors.ts'
import { runRequest } from './rateLimiter.ts'
import type { NetworkStatus, MarketRules, L2Orderbook } from './baseExchange.ts'
import { SUI_TOKEN } from '../strategies/kucoin-sui-arb/tokens.ts'
import { isDecimal } from '../execution/kucoin-sui/amounts.ts'

export type BybitCall = <T>(path: string, params?: Record<string, string>, privateRead?: boolean, body?: object) => Promise<T>
type Envelope<T> = { retCode?: number; retMsg?: string; result?: T }

// Native v5 CCXT methods are used for order/asset calls so marketUnit (quoteCoin/baseCoin), FUND<->UNIFIED transfers,
// and raw retCode/retMsg stay exact without triggering an account-wide loadMarkets() snapshot.
export function bybitApi(live: boolean, request?: typeof fetch, options: ClientOptions = {}): BybitCall {
    return async <T>(path: string, params: Record<string, string> = {}, privateRead = false, body?: object) => {
        if ((privateRead || body) && !live) throw Error('bybit_private_disabled')
        const api = privateRead || body ? await privateApi('bybit', options.proxyUrl, process.env, options) : await publicClient('bybit', request)
        async function send(): Promise<unknown> {
            if (body) {
                if (path === '/v5/order/create') return unwrap(await api.privatePostV5OrderCreate(body))
                if (path === '/v5/asset/transfer/inter-transfer') return unwrap(await api.privatePostV5AssetTransferInterTransfer(body))
                if (path === '/v5/asset/withdraw/create') return unwrap(await api.privatePostV5AssetWithdrawCreate(body))
            } else if (privateRead) {
                if (path === '/v5/asset/coin/query-info') return unwrap(await api.privateGetV5AssetCoinQueryInfo(params))
                if (path === '/v5/asset/transfer/query-account-coins-balance')
                    return unwrap(await api.privateGetV5AssetTransferQueryAccountCoinsBalance(params))
                if (path === '/v5/account/fee-rate') return unwrap(await api.privateGetV5AccountFeeRate(params))
                if (path === '/v5/order/realtime') return unwrap(await api.privateGetV5OrderRealtime(params))
                if (path === '/v5/order/history') return unwrap(await api.privateGetV5OrderHistory(params))
                if (path === '/v5/asset/deposit/query-address') return unwrap(await api.privateGetV5AssetDepositQueryAddress(params))
                if (path === '/v5/asset/deposit/query-record') return unwrap(await api.privateGetV5AssetDepositQueryRecord(params))
                if (path === '/v5/asset/withdraw/query-record') return unwrap(await api.privateGetV5AssetWithdrawQueryRecord(params))
            } else {
                if (path === '/v5/market/instruments-info') return unwrap(await api.publicGetV5MarketInstrumentsInfo(params))
                if (path === '/v5/market/orderbook') return await depth(api, params.symbol, Number(params.limit))
            }
            throw Error('unsupported_bybit_method')
        }
        try {
            const mode = body ? 'write' : 'read'
            return await runRequest(mode, send, options) as T
        } catch (error) {
            if (error instanceof ExchangeError) {
                if (error.missing && !body && (path === '/v5/order/realtime' || path === '/v5/order/history'))
                    throw new OrderNotFoundError(error)
                throw error
            }
            throw Error('bybit_REQUEST_FAILED')
        }
    }
}

function unwrap<T>(res: Envelope<T> | undefined): T {
    if (!res || res.result === undefined) throw Error('bybit_empty_result')
    return res.result
}

export const bybitPair = (symbol: string) => {
    if (!/^[A-Z0-9]+-USDT$/.test(symbol)) throw Error('invalid_bybit_pair')
    return symbol.replace('-', '')
}

export type BybitInstrument = {
    symbol: string; baseCoin: string; quoteCoin: string; status: string
    lotSizeFilter?: { basePrecision: string; quotePrecision: string; minOrderQty: string; minOrderAmt: string }
    priceFilter?: { tickSize: string }
}
export type BybitCoinRow = {
    coin: string
    chains?: {
        chain: string; contractAddress: string; minAccuracy: string
        chainDeposit: string; chainWithdraw: string; withdrawFee: string; withdrawMin: string
        withdrawPercentageFee?: string; depositMin?: string
    }[]
}

const DEFAULT_SPOT_TAKER_BPS = 10

export function bybitMarkets(call: BybitCall, authenticated: boolean) {
    async function network(currency: string): Promise<NetworkStatus | null> {
        if (!authenticated) return null
        const data = await call<{ rows?: BybitCoinRow[] }>('/v5/asset/coin/query-info', { coin: currency }, true)
        const row = data.rows?.find(x => x.coin === currency)
        const chain = row?.chains?.find(x => x.chain === 'SUI')
        if (!chain) return null
        const places = Number(chain.minAccuracy)
        if (!/^\d+$/.test(chain.minAccuracy) || places > 18) throw Error('bybit_precision_missing')
        const fee = isDecimal(chain.withdrawFee) ? chain.withdrawFee : ''
        const min = isDecimal(chain.withdrawMin) ? chain.withdrawMin : ''
        const rate = isDecimal(chain.withdrawPercentageFee) && Number(chain.withdrawPercentageFee) > 0 ? chain.withdrawPercentageFee : undefined
        return {
            withdrawalSource: fee ? 'account' : 'missing',
            chainId: 'sui',
            contractAddress: currency === 'SUI' && !chain.contractAddress ? SUI_TOKEN.coinType : chain.contractAddress,
            precision: places,
            withdrawPrecision: places,
            depositMinSize: chain.depositMin ?? null,
            isDepositEnabled: chain.chainDeposit === '1',
            isWithdrawEnabled: chain.chainWithdraw === '1',
            withdrawalMinFee: fee,
            withdrawalMinSize: min,
            ...(rate ? { withdrawFeeRate: rate } : {}),
        }
    }
    async function market(symbol: string): Promise<MarketRules> {
        const id = bybitPair(symbol)
        const data = await call<{ list?: BybitInstrument[] }>('/v5/market/instruments-info', { category: 'spot', symbol: id })
        const item = data.list?.find(x => x.symbol === id)
        const lot = item?.lotSizeFilter, pf = item?.priceFilter
        if (!item || !lot || !pf || !isDecimal(lot.basePrecision) || !isDecimal(lot.quotePrecision) || !isDecimal(pf.tickSize) ||
            !isDecimal(lot.minOrderQty) || !isDecimal(lot.minOrderAmt)) throw Error('bybit_invalid_pair')
        let takerFeeBps = DEFAULT_SPOT_TAKER_BPS, makerFeeRate: string | undefined, takerFeeRate: string | undefined
        if (authenticated) {
            const feeRes = await call<{ list?: { symbol: string; takerFeeRate: string; makerFeeRate: string }[] }>(
                '/v5/account/fee-rate', { category: 'spot', symbol: id }, true)
            const f = feeRes.list?.find(x => x.symbol === id)
            if (!f || !isDecimal(f.takerFeeRate)) throw Error('bybit_fee_missing')
            takerFeeRate = f.takerFeeRate
            makerFeeRate = f.makerFeeRate
            takerFeeBps = Math.ceil(Number(f.takerFeeRate) * 10000)
        }
        if (!Number.isSafeInteger(takerFeeBps) || takerFeeBps < 0 || takerFeeBps > 1000) throw Error('bybit_fee_invalid')
        return {
            tradeSource: authenticated ? 'account' : 'public',
            ...(takerFeeRate ? { takerFeeRate, makerFeeRate } : {}),
            enableTrading: item.status === 'Trading',
            feeCategory: 0,
            takerFeeBps,
            baseIncrement: lot.basePrecision,
            quoteIncrement: lot.quotePrecision,
            priceIncrement: pf.tickSize,
            baseMinSize: lot.minOrderQty,
            minFunds: lot.minOrderAmt,
        }
    }
    const orderbook = (symbol: string) => call<L2Orderbook>('/v5/market/orderbook', { category: 'spot', symbol: bybitPair(symbol), limit: '100' })
    const mid = async (symbol: string) => midpoint(await orderbook(symbol))
    return { market, network, orderbook, mid }
}
