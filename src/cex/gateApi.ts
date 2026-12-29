import { depth, midpoint, pairFor, spotSymbol, submitSpot, tradingFee, type Steps } from './unified.ts'
import type { OrderRequest } from '../core/ports.ts'
import {cachedRead,feeTTL,tradeRate,fixedFee,type FeeSource} from './feeManager.ts'
import { endpoint, type ClientOptions } from './ccxtFactory.ts'
import type { NetworkStatus, MarketRules, L2Orderbook } from './baseExchange.ts'
import { SUI_TOKEN } from '../strategies/kucoin-sui-arb/tokens.ts'
import { isDecimal } from '../core/amounts.ts'

export type GateCall = <T>(path: string, query?: Record<string,string>, privateRead?: boolean, data?: object, steps?: Steps) => Promise<T>

export function gateApi(live:boolean,request?:typeof fetch,options:ClientOptions={}):GateCall {
    const invoke = endpoint('gate', live, request, options)
    return async <T>(path:string,params:Record<string,string>={},privateRead=false,body?:object,steps?:Steps)=>{
        const lookup = path.startsWith('/spot/orders/')
        const mode = body || (privateRead && path === '/wallet/deposit_address') ? 'write' : !privateRead ? 'public' : lookup ? 'lookup' : 'read'
        return invoke<T>(mode, async api => {
            if (body) {
                if (path === '/spot/orders' && steps) return submitSpot(api,body as OrderRequest,steps)
                // raw-endpoint: withdrawal keeps the raw id and currency chain fields
                if (path === '/withdrawals') return await api.privateWithdrawalsPostWithdrawals(body)
            } else if(privateRead) {
                // raw-endpoint: spot accounts keep available and locked strings
                if (path === '/spot/accounts') return await api.privateSpotGetAccounts(params)
                if (path === '/wallet/fee') return await tradingFee(api,params.currency_pair)
                // raw-endpoint: deposit address read may create an address and returns the raw multichain list
                if (path === '/wallet/deposit_address') return await api.privateWalletGetDepositAddress(params)
                // raw-endpoint: withdraw status keeps fixed fee, percent fee and minimum
                if (path === '/wallet/withdraw_status') return await api.privateWalletGetWithdrawStatus(params)
                // raw-endpoint: withdrawal records need txid and the raw status
                if (path === '/wallet/withdrawals') return await api.privateWalletGetWithdrawals(params)
                // raw-endpoint: deposit records need txid and the raw status
                if (path === '/wallet/deposits') return await api.privateWalletGetDeposits(params)
                if (path.startsWith('/spot/orders/')) {
                    const order_id=path.slice('/spot/orders/'.length)
                    return (await api.fetchOrder(order_id,spotSymbol(api,params.currency_pair))).info
                }
            } else {
                // raw-endpoint: currency list keeps chain contract addresses
                if (path==='/spot/currencies') return api.publicSpotGetCurrencies()
                // raw-endpoint: currency pairs keep precision and minimums as published
                if (path==='/spot/currency_pairs') return api.publicSpotGetCurrencyPairs()
                // raw-endpoint: currency chains keep contract address and withdraw limits
                if (path==='/wallet/currency_chains') return api.publicWalletGetCurrencyChains(params)
                if (path==='/spot/order_book') return await depth(api,params.currency_pair,Number(params.limit))
                if (path.startsWith('/spot/currency_pairs/')) {
                    const currency_pair=path.slice('/spot/currency_pairs/'.length)
                    // raw-endpoint: one pair keeps amount precision and min quote amount
                    return api.publicSpotGetCurrencyPairsCurrencyPair({currency_pair})
                }
            }
            throw Error('unsupported_gate_method')
        })
    }
}

export async function gateFees(call:GateCall,symbol:string) {
    const row=await call<{maker_fee:string;taker_fee:string}>('/wallet/fee',{currency_pair:pair(symbol)},true)
    return tradeRate(row.maker_fee,row.taker_fee)
}
type GateTerms={currency:string;withdraw_fix?:string;withdraw_percent?:string;withdraw_amount_mini?:string
    withdraw_fix_on_chains?:Record<string,string>;withdraw_percent_on_chains?:Record<string,string>}
function gateTerms(row:GateTerms,single:boolean) {
    const fixed=row.withdraw_fix_on_chains?.SUI ?? (single ? row.withdraw_fix : undefined)
    const rate=row.withdraw_percent_on_chains?.SUI ?? (single ? row.withdraw_percent : undefined)
    return {fee:fixedFee(fixed,rate),min:row.withdraw_amount_mini}
}

export function gateFeeSource(options: ClientOptions, call = gateApi(true, undefined, options)) {
    const all = cachedRead(feeTTL.withdraw, async () => {
        const rows = await call<GateTerms[]>('/wallet/withdraw_status', {}, true)
        if (!Array.isArray(rows) || !rows.length) throw Error('gate_fee_missing')
        return rows
    })
    return {
        trade: symbol => gateFees(call, symbol),
        async withdraw(symbol, single) {
            const rows = (await all('SUI')).filter(r => r.currency === symbol)
            return rows.length === 1 ? gateTerms(rows[0], single) : { fee: '', min: undefined }
        }
    } satisfies FeeSource
}

export const pair = pairFor('gate')
type Chain = { chain:string; contract_address:string; decimal:string; is_tag:number; is_disabled:number
    is_deposit_disabled:number; is_withdraw_disabled:number; withdraw_amount_min:string }
type Pair = { id:string; trade_status:string; amount_precision:number; precision:number; min_base_amount:string; min_quote_amount:string; fee:string }
const step = (n:number) => {
    if (!Number.isInteger(n) || n < 0 || n > 18) throw Error('invalid_gate_increment')
    return n === 0 ? '1' : '0.' + '0'.repeat(n-1) + '1'
}
export function gateMarkets(call: GateCall, authenticated: boolean, snapshot?: FeeSource['withdraw']) {
    async function network(currency:string): Promise<NetworkStatus|null> {
        const chains = await call<Chain[]>('/wallet/currency_chains', {currency})
        const chain = chains.find(x => x.chain === 'SUI')
        if (!chain || chain.is_disabled !== 0 || chain.is_tag !== 0) return null
        const places = Number(chain.decimal)
        if (!/^\d+$/.test(chain.decimal) || places > 18) throw Error('gate_precision_missing')
        let fee = '', min = chain.withdraw_amount_min
        const account=authenticated || !!snapshot
        if (account && chain.is_withdraw_disabled===0 && (chain.is_deposit_disabled===0 || currency==='SUI')) {
            const single=chains.length===1
            let terms
            if(authenticated || !snapshot) {
                const rows=(await call<GateTerms[]>('/wallet/withdraw_status',{currency},true)).filter(x=>x.currency===currency)
                if(rows.length!==1)throw Error('gate_fee_missing')
                terms=gateTerms(rows[0],single)
                if(!terms.fee)throw Error('gate_fee_unverified')
            } else terms = await snapshot(currency, single)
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
        const fees=authenticated ? await gateFees(call,symbol) : undefined
        if(!fees && !isDecimal(data.fee))throw Error('gate_fee_missing')
        const takerFeeBps=fees?.takerFeeBps ?? Math.ceil(Number(data.fee)*100)
        if (!Number.isSafeInteger(takerFeeBps) || takerFeeBps > 1000) throw Error('gate_fee_invalid')
        return { ...fees, tradeSource:fees?'account':'public', enableTrading:data.trade_status==='tradable', feeCategory:0,
            takerFeeBps, baseIncrement:step(data.amount_precision),
            priceIncrement:step(data.precision), quoteIncrement:step(data.precision),
            baseMinSize:data.min_base_amount, minFunds:data.min_quote_amount }
    }
    const orderbook = (symbol:string) => call<L2Orderbook>('/spot/order_book',{currency_pair:pair(symbol),limit:'100'})
    const mid = async (symbol:string) => midpoint(await orderbook(symbol))
    return { market, network, orderbook, mid }
}
