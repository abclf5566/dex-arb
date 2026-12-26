import { depth, midpoint, spotSymbol, submitSpot, tradingFee, type Steps } from './unified.ts'
import type { OrderRequest } from '../core/ports.ts'
import {gateFees,gateTerms,type GateTerms} from './feeManager.ts'
import {accountTrade,accountWithdrawal,feeReaderEnabled} from './feeReader.ts'
import { privateApi, publicClient, type ClientOptions } from './ccxtFactory.ts'
import { ExchangeError, OrderNotFoundError } from './errors.ts'
import { runRequest } from './rateLimiter.ts'
import type { NetworkStatus, MarketRules, L2Orderbook } from './baseExchange.ts'
import { SUI_TOKEN } from '../strategies/kucoin-sui-arb/tokens.ts'
import { isDecimal } from '../execution/kucoin-sui/amounts.ts'

export type GateCall = <T>(path: string, query?: Record<string,string>, privateRead?: boolean, data?: object, steps?: Steps) => Promise<T>

export function gateApi(live:boolean,request?:typeof fetch,options:ClientOptions={}):GateCall {
    return async <T>(path:string,params:Record<string,string>={},privateRead=false,body?:object,steps?:Steps)=>{
        if((privateRead || body) && !live)throw Error('gate_private_disabled')
        const api=privateRead || body ? await privateApi('gate',options.proxyUrl,process.env,options) : await publicClient('gate',request)
        async function send() {
            if (body) {
                if (path === '/spot/orders' && steps) return submitSpot(api,body as OrderRequest,steps)
                if (path === '/withdrawals') return await api.privateWithdrawalsPostWithdrawals(body)
            } else if(privateRead) {
                if (path === '/spot/accounts') return await api.privateSpotGetAccounts(params)
                if (path === '/wallet/fee') return await tradingFee(api,params.currency_pair)
                if (path === '/wallet/deposit_address') return await api.privateWalletGetDepositAddress(params)
                if (path === '/wallet/withdraw_status') return await api.privateWalletGetWithdrawStatus(params)
                if (path === '/wallet/withdrawals') return await api.privateWalletGetWithdrawals(params)
                if (path === '/wallet/deposits') return await api.privateWalletGetDeposits(params)
                if (path.startsWith('/spot/orders/')) {
                    const order_id=path.slice('/spot/orders/'.length)
                    return (await api.fetchOrder(order_id,spotSymbol(api,params.currency_pair))).info
                }
            } else {
                if (path==='/spot/currencies') return await api.publicSpotGetCurrencies() as T
                if (path==='/spot/currency_pairs') return await api.publicSpotGetCurrencyPairs() as T
                if (path==='/wallet/currency_chains') return await api.publicWalletGetCurrencyChains(params) as T
                if (path==='/spot/order_book') return await depth(api,params.currency_pair,Number(params.limit))
                if (path.startsWith('/spot/currency_pairs/')) {
                    const currency_pair=path.slice('/spot/currency_pairs/'.length)
                    return await api.publicSpotGetCurrencyPairsCurrencyPair({currency_pair}) as T
                }
            }
            throw Error('unsupported_gate_method')
        }
        try {
            const mode=body || path==='/wallet/deposit_address' ? 'write' : 'read'
            return await runRequest(mode,send,options) as T
        } catch(error) {
            if(error instanceof ExchangeError) {
                if(error.missing && !body && path.startsWith('/spot/orders/')) throw new OrderNotFoundError(error)
                throw error
            }
            throw Error('gate_REQUEST_FAILED')
        }
    }
}

export const pair = (symbol:string) => {
    if (!/^[A-Z0-9]+-USDT$/.test(symbol)) throw Error('invalid_gate_pair')
    return symbol.replace('-', '_')
}
type Chain = { chain:string; contract_address:string; decimal:string; is_tag:number; is_disabled:number
    is_deposit_disabled:number; is_withdraw_disabled:number; withdraw_amount_min:string }
type Pair = { id:string; trade_status:string; amount_precision:number; precision:number; min_base_amount:string; min_quote_amount:string; fee:string }
export const step = (n:number) => {
    if (!Number.isInteger(n) || n < 0 || n > 18) throw Error('invalid_gate_increment')
    return n === 0 ? '1' : '0.' + '0'.repeat(n-1) + '1'
}
export function gateMarkets(call: GateCall, authenticated: boolean) {
    async function network(currency:string): Promise<NetworkStatus|null> {
        const chains = await call<Chain[]>('/wallet/currency_chains', {currency})
        const chain = chains.find(x => x.chain === 'SUI')
        if (!chain || chain.is_disabled !== 0 || chain.is_tag !== 0) return null
        const places = Number(chain.decimal)
        if (!/^\d+$/.test(chain.decimal) || places > 18) throw Error('gate_precision_missing')
        let fee = '', min = chain.withdraw_amount_min
        const account=authenticated||feeReaderEnabled('gate')
        if (account && chain.is_withdraw_disabled===0 && (chain.is_deposit_disabled===0 || currency==='SUI')) {
            const single=chains.length===1
            let terms
            if(authenticated) {
                const rows=(await call<GateTerms[]>('/wallet/withdraw_status',{currency},true)).filter(x=>x.currency===currency)
                if(rows.length!==1)throw Error('gate_fee_missing')
                terms=gateTerms(rows[0],single)
                if(!terms.fee)throw Error('gate_fee_unverified')
            } else terms=await accountWithdrawal(currency,single)
            fee=terms.fee
            if(!isDecimal(min) && isDecimal(terms.min))min=terms.min
        }
        if (!account) {
            const estimate = process.env['GATE_ESTIMATED_FEE_' + currency]
            if (isDecimal(estimate) && Number(estimate)>0 && Number.isFinite(Number(estimate))) fee=estimate
        }
        const withdrawalSource=fee ? (account?'account':'estimated') : 'missing'
        return { withdrawalSource, chainId:'sui', contractAddress:currency === 'SUI' && !chain.contract_address ? SUI_TOKEN.coinType : chain.contract_address,
            precision:places, withdrawPrecision:places, isDepositEnabled:chain.is_deposit_disabled === 0,
            isWithdrawEnabled:chain.is_withdraw_disabled === 0, withdrawalMinFee:fee, withdrawalMinSize:min }
    }
    async function market(symbol:string): Promise<MarketRules> {
        const id = pair(symbol)
        const data = await call<Pair>('/spot/currency_pairs/'+id)
        if (data.id !== id || !isDecimal(data.min_quote_amount) || !isDecimal(data.min_base_amount)) throw Error('gate_invalid_pair')
        const fees=authenticated ? await gateFees(call,symbol) : feeReaderEnabled('gate') ? await accountTrade('gate',symbol) : undefined
        if(!fees && !isDecimal(data.fee))throw Error('gate_fee_missing')
        const takerFeeBps=fees?.takerFeeBps ?? Math.ceil(Number(data.fee)*100)
        if (!Number.isSafeInteger(takerFeeBps) || takerFeeBps > 1000) throw Error('gate_fee_invalid')
        return { ...fees, tradeSource:fees?'account':'public', enableTrading:data.trade_status==='tradable', feeCategory:0,
            takerFeeBps, baseIncrement:step(data.amount_precision),
            priceIncrement:step(data.precision), quoteIncrement:step(Math.min(8,data.amount_precision+data.precision)),
            baseMinSize:data.min_base_amount, minFunds:data.min_quote_amount }
    }
    const orderbook = (symbol:string) => call<L2Orderbook>('/spot/order_book',{currency_pair:pair(symbol),limit:'100'})
    const mid = async (symbol:string) => midpoint(await orderbook(symbol))
    return { market, network, orderbook, mid }
}
