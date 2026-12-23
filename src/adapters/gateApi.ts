import { ccxtOptions, gatePublic } from './ccxt.ts'
import type { KucoinChainStatus, KucoinSymbolInfo, L2Orderbook } from '../strategies/kucoin-sui-arb/types.ts'
import { SUI_TOKEN } from '../strategies/kucoin-sui-arb/tokens.ts'
import { isDecimal } from '../execution/kucoin-sui/amounts.ts'

export type GateCall = <T>(path: string, query?: Record<string,string>, privateRead?: boolean, data?: object) => Promise<T>
type Gate = InstanceType<typeof import('ccxt').gate>
let client: Promise<Gate> | undefined

function gateError(error:unknown) {
    const label = /"label"\s*:\s*"([A-Z_0-9]{1,64})"/.exec(error instanceof Error ? error.message : '')?.[1]
    return Error('gate_' + (label ?? 'REQUEST_FAILED'))
}

// One CCXT rate limiter per process. Keep decimal strings and native order IDs intact.
async function privateCall(path:string, params:Record<string,string>, body?:object) {
    const {GATE_API_KEY:apiKey,GATE_API_SECRET:secret} = process.env
    if (!apiKey || !secret) throw Error('gate_credentials_missing')
    client ??= import('ccxt').then(({gate})=> new gate({
        ...ccxtOptions,apiKey,secret,timeout:8000
    }))
    const api = await client
    if (api.apiKey!==apiKey || api.secret!==secret) throw Error('gate_restart_required')
    try {
        if (body) {
            if (path === '/spot/orders') return await api.privateSpotPostOrders(body)
            if (path === '/withdrawals') return await api.privateWithdrawalsPostWithdrawals(body)
        } else {
            if (path === '/spot/accounts') return await api.privateSpotGetAccounts(params)
            if (path === '/spot/fee') return await api.privateSpotGetFee(params)
            if (path === '/wallet/deposit_address') return await api.privateWalletGetDepositAddress(params)
            if (path === '/wallet/withdraw_status') return await api.privateWalletGetWithdrawStatus(params)
            if (path === '/wallet/withdrawals') return await api.privateWalletGetWithdrawals(params)
            if (path === '/wallet/deposits') return await api.privateWalletGetDeposits(params)
            if (path.startsWith('/spot/orders/')) return await api.privateSpotGetOrdersOrderId({...params,order_id:path.slice('/spot/orders/'.length)})
        }
    } catch (error) {
        throw gateError(error)
    }
    throw Error('unsupported_gate_method')
}
export function gateApi(live: boolean, request?: typeof fetch): GateCall {
    return async <T>(path: string, params: Record<string,string> = {}, privateRead = false, data?: object) => {
        if (privateRead || data) {
            if (!live) throw Error('gate_private_disabled')
            return await privateCall(path,params,data) as T
        }
        const api=await gatePublic(request)
        try {
            if (path==='/spot/currencies') return await api.publicSpotGetCurrencies() as T
            if (path==='/spot/currency_pairs') return await api.publicSpotGetCurrencyPairs() as T
            if (path==='/wallet/currency_chains') return await api.publicWalletGetCurrencyChains(params) as T
            if (path==='/spot/order_book') return await api.publicSpotGetOrderBook(params) as T
            if (path.startsWith('/spot/currency_pairs/')) {
                const currency_pair=path.slice('/spot/currency_pairs/'.length)
                return await api.publicSpotGetCurrencyPairsCurrencyPair({currency_pair}) as T
            }
        } catch (error) {
            throw gateError(error)
        }
        throw Error('unsupported_gate_method')
    }
}

export const pair = (symbol:string) => {
    if (!/^[A-Z0-9]+-USDT$/.test(symbol)) throw Error('invalid_gate_pair')
    return symbol.replace('-', '_')
}
type Chain = { chain:string; contract_address:string; decimal:string; is_tag:number; is_disabled:number
    is_deposit_disabled:number; is_withdraw_disabled:number; withdraw_amount_min:string }
type Fees = { currency:string; withdraw_fix:string; withdraw_percent:string; withdraw_amount_mini:string
    withdraw_fix_on_chains?:Record<string,string>; withdraw_percent_on_chains?:Record<string,string> }
type Pair = { id:string; trade_status:string; amount_precision:number; precision:number; min_base_amount:string; min_quote_amount:string; fee:string }
export const step = (n:number) => {
    if (!Number.isInteger(n) || n < 0 || n > 18) throw Error('invalid_gate_increment')
    return n === 0 ? '1' : '0.' + '0'.repeat(n-1) + '1'
}
export function gateMarkets(call: GateCall, authenticated: boolean) {
    async function network(currency:string): Promise<KucoinChainStatus|null> {
        const chains = await call<Chain[]>('/wallet/currency_chains', {currency})
        const chain = chains.find(x => x.chain === 'SUI')
        if (!chain || chain.is_disabled !== 0 || chain.is_tag !== 0) return null
        const places = Number(chain.decimal)
        if (!/^\d+$/.test(chain.decimal) || places > 18) throw Error('gate_precision_missing')
        let fee = '', min = chain.withdraw_amount_min
        if (authenticated && chain.is_withdraw_disabled===0 && (chain.is_deposit_disabled===0 || currency==='SUI')) {
            const fees = (await call<Fees[]>('/wallet/withdraw_status',{currency},true)).find(x=>x.currency===currency)
            if (!fees) throw Error('gate_fee_missing')
            const fixed = fees.withdraw_fix_on_chains?.SUI ?? (chains.length === 1 ? fees.withdraw_fix : undefined)
            const rate = fees.withdraw_percent_on_chains?.SUI ?? (chains.length === 1 ? fees.withdraw_percent : undefined)
            if (!isDecimal(fixed) || !/^0(\.0+)?%?$/.test(rate ?? '')) throw Error('gate_fee_unverified')
            fee = fixed
            if (!isDecimal(min)) min = fees.withdraw_amount_mini
        }
        if (!authenticated) {
            const estimate = process.env['GATE_ESTIMATED_FEE_' + currency]
            if (isDecimal(estimate) && Number(estimate)>0) fee=estimate
        }
        return { chainId:'sui', contractAddress:currency === 'SUI' && !chain.contract_address ? SUI_TOKEN.coinType : chain.contract_address,
            precision:places, withdrawPrecision:places, isDepositEnabled:chain.is_deposit_disabled === 0,
            isWithdrawEnabled:chain.is_withdraw_disabled === 0, withdrawalMinFee:fee, withdrawalMinSize:min }
    }
    async function market(symbol:string): Promise<KucoinSymbolInfo> {
        const id = pair(symbol)
        const data = await call<Pair>('/spot/currency_pairs/'+id)
        if (data.id !== id || !isDecimal(data.min_quote_amount) || !isDecimal(data.min_base_amount)) throw Error('gate_invalid_pair')
        const rate = authenticated ? (await call<{taker_fee:string}>('/spot/fee',{currency_pair:id},true)).taker_fee : data.fee
        if (!isDecimal(rate)) throw Error('gate_fee_missing')
        const takerFeeBps = Math.ceil(Number(rate)*(authenticated ? 10000 : 100))
        if (!Number.isSafeInteger(takerFeeBps) || takerFeeBps > 1000) throw Error('gate_fee_invalid')
        return { enableTrading:data.trade_status==='tradable', feeCategory:0, takerFeeBps, baseIncrement:step(data.amount_precision),
            priceIncrement:step(data.precision), quoteIncrement:step(Math.min(8,data.amount_precision+data.precision)),
            baseMinSize:data.min_base_amount, minFunds:data.min_quote_amount }
    }
    const orderbook = (symbol:string) => call<L2Orderbook>('/spot/order_book',{currency_pair:pair(symbol),limit:'100'})
    async function mid(symbol:string) {
        const book = await orderbook(symbol)
        const bid = Number(book.bids[0]?.[0]), ask = Number(book.asks[0]?.[0])
        if (!(bid > 0 && ask >= bid && Number.isFinite(ask))) throw Error('invalid_gate_mid')
        return (bid+ask)/2
    }
    return { market, network, orderbook, mid }
}
