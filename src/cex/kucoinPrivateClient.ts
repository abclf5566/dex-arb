import { submitSpot, type Steps } from './unified.ts'
import type { kucoin } from 'ccxt'
import { privateApi, proxyFor, type ClientOptions } from './ccxtFactory.ts'
import { ExchangeError, OrderNotFoundError, isOrderNotFound, redactErrorMessage } from './errors.ts'
import { runRequest } from './rateLimiter.ts'
import { DEFAULT_KUCOIN_SUI_EXEC_CONFIG as defaults } from '../execution/corridor/riskGuard.ts'
import { normalizeSuiHexAddress } from '../execution/sui/walletKey.ts'
import type { Order, ExchangePort, OrderRequest } from '../core/ports.ts'

interface Options extends ClientOptions {
    live?:boolean
    onLookupMiss?: (status:number,code:string)=>void
    whitelistedSuiAddress?:string
}
type DepositAddress = {address:string; chain?:string; chainId?:string; currency?:string; memo?:string|null; to?:string}
type Methods = 'getAccounts'|'innerTransfer'|'submitWithdrawal'|'listDeposits'|'listWithdrawals'|'getOrder'|'getOrderByClientOid'
export type KucoinPrivateClient = Pick<ExchangePort,Methods> & {
    placeOrder: (order:OrderRequest, steps?:Steps)=>Promise<{orderId:string}>
    createDepositAddress?: (currency:string, chain:string)=>Promise<DepositAddress>
    getDepositAddress: (currency:string, chain:string)=>Promise<DepositAddress[]>
}

function params(data:Record<string,unknown>) {
    return Object.fromEntries(Object.entries(data).filter(([,v])=>v!==undefined))
}
function pair(symbol?:string) {
    if(!symbol || !/^[A-Z0-9]+-USDT$/.test(symbol))throw Error('missing_pair')
    return symbol
}
function normalizeOrder(data:Order & {active?:boolean}) {
    if (typeof data?.active!=='boolean' || (data.isActive!==undefined && data.isActive!==data.active))
        throw Error('kucoin_order_status_missing')
    return {...data,isActive:data.active}
}
export function createKucoinPrivateClient(options:Options={}) {
    const proxy=proxyFor('kucoin',options.proxyUrl)
    async function call<T>(send:(api:kucoin)=>Promise<unknown>,mode:'read'|'write'|'lookup'|'poll'|'order'='read'):Promise<T> {
        const write=mode==='write'||mode==='order'
        // Dry-run (live false) may read with the API credentials; writes need live true. Injected test doubles keep working.
        if(write && options.live===false || !options.live && !options.transport && !options.credentials && (write || options.live===undefined))
            throw Error('kucoin_private_disabled')
        const api=await privateApi('kucoin',proxy,process.env,options)
        try {
            return await runRequest(mode==='write'||mode==='order'?'write':'read',async()=>{
                const result = await send(api)
                if (mode === 'order') {
                    if (!(result as {orderId?:string})?.orderId) throw new ExchangeError('kucoin',200,'200000',undefined)
                    return result as T
                }
                const response=result as {code:string;data:T}
                // KuCoin HF order lookup returns HTTP 200 {code:'200000',data:null} for a missing order.
                if(response?.code==='200000' && response.data===null && (mode==='lookup' || mode==='poll')) {
                    if(mode==='lookup') {
                        options.onLookupMiss?.(200,'200000')
                        return null as T
                    }
                    throw new OrderNotFoundError(new ExchangeError('kucoin',200,'200000','order_not_exist'))
                }
                if(response?.code!=='200000' || response.data==null)throw new ExchangeError('kucoin',200,response?.code,undefined)
                return response.data
            },options)
        } catch(error) {
            if (isOrderNotFound(error)) throw error
            if (!(error instanceof ExchangeError)) {
                const msg=redactErrorMessage(error,Object.values(options.credentials??{}))
                throw Error(options.transport?'KuCoin request failed ('+msg.slice(0,80)+')':'kucoin_transport_failed')
            }
            if(mode==='lookup') {
                if(error.missing) {
                    options.onLookupMiss?.(error.status,error.code)
                    return null as T
                }
                if(error.status===404)throw Error('unverified_order_miss status=404 code='+(error.code||'unknown'))
            }
            if(mode==='poll' && error.missing) throw new OrderNotFoundError(error)
            throw error
        }
    }
    return {
        getAccounts:(currency?:string,type?:'main'|'trade')=>call(api=>api.privateGetAccounts(params({currency,type}))),
        // V2 inner-transfer: single-account main<->trade, needs no Universal Transfer API permission.
        innerTransfer:({clientOid,currency,from,to,amount})=>call(api=>api.privatePostAccountsInnerTransfer({
            clientOid,currency,from,to,amount
        }),'write'),
        placeOrder:(x,steps)=>call(api=>submitSpot(api,x,steps ?? {}),'order'),
        async getOrder(id,symbol) {
            const market=pair(symbol)
            const row=await call<Order>(api=>api.privateGetHfOrdersOrderId({orderId:encodeURIComponent(id),symbol:market}),'poll')
            return normalizeOrder(row)
        },
        async getOrderByClientOid(id,symbol) {
            const market=pair(symbol)
            const row=await call<Order|null>(api=>api.privateGetHfOrdersClientOrderClientOid({
                clientOid:encodeURIComponent(id),symbol:market
            }),'lookup')
            return row===null ? null : normalizeOrder(row)
        },
        submitWithdrawal:x=>{
            if (x.chain.toLowerCase()!=='sui' ||
                normalizeSuiHexAddress(x.address)!==normalizeSuiHexAddress(options.whitelistedSuiAddress??defaults.whitelistedSuiAddress))
                throw Error('invalid destination')
            return call(api=>api.privatePostWithdrawals(params({
                currency:x.currency,toAddress:x.address,amount:x.amount,withdrawType:'ADDRESS',chain:'sui',
                isInner:false,feeDeductType:'INTERNAL',remark:x.remark
            })),'write')
        },
        listWithdrawals:(currency?:string,startAt?:number)=>call(api=>api.privateGetWithdrawals(params({currency,startAt}))),
        listDeposits:(currency?:string,startAt?:number)=>call(api=>api.privateGetDeposits(params({currency,startAt}))),
        createDepositAddress:(currency,chain)=>call(api=>api.privatePostDepositAddressCreate({currency,chain,to:'main'}),'write'),
        getDepositAddress:(currency,chain)=>call(api=>api.privateGetDepositAddresses({currency,chain,version:'v3'}))
    } satisfies Required<KucoinPrivateClient>
}
