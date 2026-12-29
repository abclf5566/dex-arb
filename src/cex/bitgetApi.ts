import { depth, midpoint, pairFor } from './unified.ts'
import { accountNetwork, accountTrade, feeReaderEnabled } from './feeReader.ts'
import { tradeRate, type FeeSource } from './feeManager.ts'
import { endpoint, type ClientOptions } from './ccxtFactory.ts'
import type { NetworkStatus, MarketRules, L2Orderbook } from './baseExchange.ts'
import { SUI_TOKEN } from '../strategies/kucoin-sui-arb/tokens.ts'
import { isDecimal } from '../core/amounts.ts'

export type BitgetCall = <T>(path: string, params?: Record<string, string>, privateRead?: boolean, body?: object) => Promise<T>
type Envelope<T> = { code?: string; msg?: string; data?: T }

// Native v2 implicit methods keep the classic spot endpoints, raw code/msg and clientOid exact, and never trigger
// CCXT's UTA detection (which would reroute private calls to the v3 unified-account API).
export function bitgetApi(live: boolean, request?: typeof fetch, options: ClientOptions = {}): BitgetCall {
    const invoke = endpoint('bitget', live, request, options)
    return async <T>(path: string, params: Record<string, string> = {}, privateRead = false, body?: object) => {
        const mode = body ? 'write' : !privateRead ? 'public' : path === '/api/v2/spot/trade/orderInfo' ? 'lookup' : 'read'
        return invoke<T>(mode, async api => {
            if (body) {
                if (path === '/api/v2/spot/trade/place-order') return unwrap(await api.privateSpotPostV2SpotTradePlaceOrder(body))
                if (path === '/api/v2/spot/wallet/transfer') return unwrap(await api.privateSpotPostV2SpotWalletTransfer(body))
                if (path === '/api/v2/spot/wallet/withdrawal') return unwrap(await api.privateSpotPostV2SpotWalletWithdrawal(body))
            } else if (privateRead) {
                if (path === '/api/v2/spot/trade/orderInfo') return unwrap(await api.privateSpotGetV2SpotTradeOrderInfo(params))
                if (path === '/api/v2/spot/account/assets') return unwrap(await api.privateSpotGetV2SpotAccountAssets(params))
                if (path === '/api/v2/account/funding-assets') return unwrap(await api.privateSpotGetV2AccountFundingAssets(params))
                if (path === '/api/v2/common/trade-rate') return unwrap(await api.privateCommonGetV2CommonTradeRate(params))
                if (path === '/api/v2/spot/wallet/deposit-address') return unwrap(await api.privateSpotGetV2SpotWalletDepositAddress(params))
                if (path === '/api/v2/spot/wallet/deposit-records') return unwrap(await api.privateSpotGetV2SpotWalletDepositRecords(params))
                if (path === '/api/v2/spot/wallet/withdrawal-records')
                    return unwrap(await api.privateSpotGetV2SpotWalletWithdrawalRecords(params))
            } else {
                if (path === '/api/v2/spot/public/coins') return unwrap(await api.publicSpotGetV2SpotPublicCoins(params))
                if (path === '/api/v2/spot/public/symbols') return unwrap(await api.publicSpotGetV2SpotPublicSymbols(params))
                if (path === '/api/v2/spot/market/orderbook') return await depth(api, params.symbol, Number(params.limit))
            }
            throw Error('unsupported_bitget_method')
        })
    }
}

function unwrap<T>(res: Envelope<T> | undefined): T {
    if (!res || res.data === undefined || res.data === null) throw Error('bitget_empty_result')
    return res.data
}

export const bitgetPair = pairFor('bitget')

// Bitget publishes decimal places, not increments.
export function stepOf(places: string | undefined) {
    if (typeof places !== 'string' || !/^\d{1,2}$/.test(places) || Number(places) > 18) throw Error('bitget_invalid_pair')
    return Number(places) === 0 ? '1' : '0.' + '0'.repeat(Number(places) - 1) + '1'
}

export type BitgetSymbol = {
    symbol: string; baseCoin: string; quoteCoin: string; status: string
    pricePrecision: string; quantityPrecision: string; quotePrecision: string
    minTradeUSDT: string; takerFeeRate: string; makerFeeRate: string
}
export type BitgetChain = {
    chain: string; needTag: string; withdrawable: string; rechargeable: string
    withdrawFee: string; extraWithdrawFee?: string; minDepositAmount?: string; minWithdrawAmount: string
    contractAddress: string; withdrawMinScale: string
}
export type BitgetCoin = { coin: string; chains?: BitgetChain[] }

export async function bitgetCurrencies(call: BitgetCall) {
    const coins = await call<BitgetCoin[]>('/api/v2/spot/public/coins')
    if (!Array.isArray(coins)) throw Error('bitget_invalid_coins')
    return coins.map(c => ({
        currency: c.coin,
        chains: c.chains?.filter(x => x.chain === 'SUI').map(x => ({
            chainId: 'sui', contractAddress: x.contractAddress,
            isDepositEnabled: x.rechargeable === 'true', isWithdrawEnabled: x.withdrawable === 'true',
        })),
    }))
}

export async function bitgetNetwork(call: BitgetCall, currency: string): Promise<NetworkStatus | null> {
    const coins = await call<BitgetCoin[]>('/api/v2/spot/public/coins', { coin: currency })
    const chain = coins.find(x => x.coin === currency)?.chains?.find(x => x.chain === 'SUI')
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

async function symbolInfo(call: BitgetCall, symbol: string) {
    const id = bitgetPair(symbol)
    const rows = await call<BitgetSymbol[]>('/api/v2/spot/public/symbols', { symbol: id })
    const item = Array.isArray(rows) ? rows.find(x => x.symbol === id) : undefined
    if (!item || item.quoteCoin !== 'USDT' || !isDecimal(item.minTradeUSDT)) throw Error('bitget_invalid_pair')
    return item
}

export function bitgetFeeSource(options: ClientOptions, call = bitgetApi(true, undefined, options)) {
    async function trade(symbol: string) {
        const res = await call<{ makerFeeRate: string; takerFeeRate: string }>(
            '/api/v2/common/trade-rate', { symbol: bitgetPair(symbol), businessType: 'spot' }, true)
        return tradeRate(res.makerFeeRate, res.takerFeeRate)
    }
    return { currencies: () => bitgetCurrencies(call), network: (currency: string) => bitgetNetwork(call, currency), trade } satisfies FeeSource
}

export function bitgetMarkets(call: BitgetCall, authenticated: boolean) {
    async function network(currency: string) {
        if (!authenticated && feeReaderEnabled('bitget')) return accountNetwork('bitget', currency)
        return bitgetNetwork(call, currency)
    }
    async function market(symbol: string): Promise<MarketRules> {
        const item = await symbolInfo(call, symbol)
        const fees = authenticated ? await bitgetFeeSource({}, call).trade(symbol)
            : feeReaderEnabled('bitget') ? await accountTrade('bitget', symbol) : undefined
        return {
            ...(fees ?? { tradeSource: 'public' as const, takerFeeRate: item.takerFeeRate,
                takerFeeBps: Math.ceil(Number(item.takerFeeRate) * 10000) }),
            enableTrading: item.status === 'online', feeCategory: 0,
            baseIncrement: stepOf(item.quantityPrecision), quoteIncrement: stepOf(item.quotePrecision),
            priceIncrement: stepOf(item.pricePrecision), minFunds: item.minTradeUSDT,
        }
    }
    const orderbook = (symbol: string) =>
        call<L2Orderbook>('/api/v2/spot/market/orderbook', { symbol: bitgetPair(symbol), limit: '100' })
    const mid = async (symbol: string) => midpoint(await orderbook(symbol))
    return { market, network, orderbook, mid }
}
