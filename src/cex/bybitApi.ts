import { depth, midpoint, pairFor } from './unified.ts'
import type { FeeSource } from './feeManager.ts'
import { endpoint, type ClientOptions } from './ccxtFactory.ts'
import type { NetworkStatus, MarketRules, L2Orderbook } from './baseExchange.ts'
import { SUI_TOKEN } from '../strategies/kucoin-sui-arb/tokens.ts'
import { isDecimal } from '../core/amounts.ts'

export type BybitCall = <T>(path: string, params?: Record<string, string>, privateRead?: boolean, body?: object) => Promise<T>
type Envelope<T> = { retCode?: number; retMsg?: string; result?: T }

// Native v5 CCXT methods are used for order/asset calls so marketUnit (quoteCoin/baseCoin), FUND<->UNIFIED transfers,
// and raw retCode/retMsg stay exact without triggering an account-wide loadMarkets() snapshot.
export function bybitApi(live: boolean, request?: typeof fetch, options: ClientOptions = {}): BybitCall {
    const invoke = endpoint('bybit', live, request, options)
    return async <T>(path: string, params: Record<string, string> = {}, privateRead = false, body?: object) => {
        const lookup = path === '/v5/order/realtime' || path === '/v5/order/history'
        const mode = body ? 'write' : !privateRead ? 'public' : lookup ? 'lookup' : 'read'
        return invoke<T>(mode, async api => {
            if (body) {
                // raw-endpoint: createOrder would not keep marketUnit quoteCoin or the hashed orderLinkId
                if (path === '/v5/order/create') return unwrap(await api.privatePostV5OrderCreate(body))
                // raw-endpoint: transfer needs the deterministic transferId and the raw status field
                if (path === '/v5/asset/transfer/inter-transfer') return unwrap(await api.privatePostV5AssetTransferInterTransfer(body))
                // raw-endpoint: withdraw must pin accountType FUND and feeType 1, which the unified call does not guarantee
                if (path === '/v5/asset/withdraw/create') return unwrap(await api.privatePostV5AssetWithdrawCreate(body))
            } else if (privateRead) {
                // raw-endpoint: coin info needs contractAddress, withdrawMin and withdrawPercentageFee from the raw chain row
                if (path === '/v5/asset/coin/query-info') return unwrap(await api.privateGetV5AssetCoinQueryInfo(params))
                if (path === '/v5/asset/transfer/query-account-coins-balance')
                    // raw-endpoint: balances need transferBalance and walletBalance for FUND and UNIFIED separately
                    return unwrap(await api.privateGetV5AssetTransferQueryAccountCoinsBalance(params))
                // raw-endpoint: fee-rate returns a per-symbol list that the unified fee parser does not expose as strings
                if (path === '/v5/account/fee-rate') return unwrap(await api.privateGetV5AccountFeeRate(params))
                // raw-endpoint: lookup checks realtime then history and treats an empty list as a verified miss
                if (path === '/v5/order/realtime') return unwrap(await api.privateGetV5OrderRealtime(params))
                // raw-endpoint: history lookup keeps the raw orderStatus and cumFeeDetail used for fee currency
                if (path === '/v5/order/history') return unwrap(await api.privateGetV5OrderHistory(params))
                // raw-endpoint: deposit address is selected by the raw SUI chain row and tagDeposit
                if (path === '/v5/asset/deposit/query-address') return unwrap(await api.privateGetV5AssetDepositQueryAddress(params))
                // raw-endpoint: deposit records need txID and the numeric status codes
                if (path === '/v5/asset/deposit/query-record') return unwrap(await api.privateGetV5AssetDepositQueryRecord(params))
                // raw-endpoint: withdrawal records need txID, withdrawId and the raw status strings
                if (path === '/v5/asset/withdraw/query-record') return unwrap(await api.privateGetV5AssetWithdrawQueryRecord(params))
            } else {
                // raw-endpoint: instruments need lotSizeFilter and priceFilter increments as published
                if (path === '/v5/market/instruments-info') return unwrap(await api.publicGetV5MarketInstrumentsInfo(params))
                if (path === '/v5/market/orderbook') return await depth(api, params.symbol, Number(params.limit))
            }
            throw Error('unsupported_bybit_method')
        })
    }
}

function unwrap<T>(res: Envelope<T> | undefined): T {
    if (!res || res.result === undefined) throw Error('bybit_empty_result')
    return res.result
}

export const bybitPair = pairFor('bybit')

export type BybitInstrument = {
    symbol: string; baseCoin: string; quoteCoin: string; status: string
    lotSizeFilter?: { basePrecision: string; quotePrecision: string; minOrderQty: string; minOrderAmt: string }
    priceFilter?: { tickSize: string }
}
type BybitCoinRow = {
    coin: string
    chains?: {
        chain: string; contractAddress: string; minAccuracy: string
        chainDeposit: string; chainWithdraw: string; withdrawFee: string; withdrawMin: string
        withdrawPercentageFee?: string; depositMin?: string
    }[]
}

const DEFAULT_SPOT_TAKER_BPS = 10

export async function bybitCurrencies(call: BybitCall) {
    const coinRes = await call<{ rows?: BybitCoinRow[] }>('/v5/asset/coin/query-info', {}, true)
    return (coinRes.rows ?? []).map(c => ({
        currency: c.coin,
        chains: c.chains?.filter(x => x.chain === 'SUI').map(x => ({
            chainId: 'sui', contractAddress: x.contractAddress,
            isDepositEnabled: x.chainDeposit === '1', isWithdrawEnabled: x.chainWithdraw === '1',
        })),
    }))
}

export function bybitFeeSource(options: ClientOptions, call = bybitApi(true, undefined, options)) {
    async function network(currency: string): Promise<NetworkStatus | null> {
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
            withdrawalSource: fee ? 'account' : 'missing', chainId: 'sui',
            contractAddress: currency === 'SUI' && !chain.contractAddress ? SUI_TOKEN.coinType : chain.contractAddress,
            precision: places, withdrawPrecision: places,
            depositMinSize: chain.depositMin ?? null,
            isDepositEnabled: chain.chainDeposit === '1', isWithdrawEnabled: chain.chainWithdraw === '1',
            withdrawalMinFee: fee, withdrawalMinSize: min,
            ...(rate ? { withdrawFeeRate: rate } : {}),
        }
    }
    async function trade(symbol: string) {
        const id = bybitPair(symbol)
        const res = await call<{ list?: { symbol: string; takerFeeRate: string; makerFeeRate: string }[] }>(
            '/v5/account/fee-rate', { category: 'spot', symbol: id }, true)
        const f = res.list?.find(x => x.symbol === id)
        if (!f || !isDecimal(f.takerFeeRate)) throw Error('bybit_fee_missing')
        const takerFeeBps = Math.ceil(Number(f.takerFeeRate) * 10000)
        if (!Number.isSafeInteger(takerFeeBps) || takerFeeBps < 0 || takerFeeBps > 1000) throw Error('bybit_fee_invalid')
        return { makerFeeRate: f.makerFeeRate, takerFeeRate: f.takerFeeRate, takerFeeBps, tradeSource: 'account' as const }
    }
    return { currencies: () => bybitCurrencies(call), network, trade } satisfies FeeSource
}

export function bybitMarkets(call: BybitCall, authenticated: boolean) {
    const account = authenticated ? bybitFeeSource({}, call) : undefined
    async function network(currency: string) {
        return account ? account.network(currency) : null
    }
    async function market(symbol: string): Promise<MarketRules> {
        const id = bybitPair(symbol)
        const data = await call<{ list?: BybitInstrument[] }>('/v5/market/instruments-info', { category: 'spot', symbol: id })
        const item = data.list?.find(x => x.symbol === id)
        const lot = item?.lotSizeFilter, pf = item?.priceFilter
        if (!item || !lot || !pf || !isDecimal(lot.basePrecision) || !isDecimal(lot.quotePrecision) || !isDecimal(pf.tickSize) ||
            !isDecimal(lot.minOrderQty) || !isDecimal(lot.minOrderAmt)) throw Error('bybit_invalid_pair')
        const fees = account ? await account.trade(symbol) : undefined
        return {
            ...(fees ?? { tradeSource: 'public', takerFeeBps: DEFAULT_SPOT_TAKER_BPS }),
            enableTrading: item.status === 'Trading', feeCategory: 0,
            baseIncrement: lot.basePrecision, quoteIncrement: lot.quotePrecision, priceIncrement: pf.tickSize,
            baseMinSize: lot.minOrderQty, minFunds: lot.minOrderAmt,
        }
    }
    const orderbook = (symbol: string) => call<L2Orderbook>('/v5/market/orderbook', { category: 'spot', symbol: bybitPair(symbol), limit: '100' })
    const mid = async (symbol: string) => midpoint(await orderbook(symbol))
    return { market, network, orderbook, mid }
}
