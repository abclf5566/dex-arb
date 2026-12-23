import type { kucoin } from 'ccxt'
import { ccxtOptions, DIRECT_KUCOIN_PROXY } from '../../adapters/ccxt.ts'
import { DEFAULT_KUCOIN_SUI_EXEC_CONFIG as defaults } from './riskGuard.ts';
import { normalizeSuiHexAddress } from '../sui/walletKey.ts';
import type { Order, ExchangePort } from '../../core/ports.ts'
import { isKucoinRateLimitError, rateLimitBackoffMs, retryAfterMs, defaultSleep, RATE_LIMIT_RETRIES }
    from './kucoinRateLimit.ts';
export { isKucoinRateLimitError } from './kucoinRateLimit.ts';

export interface Credentials {
    apiKey: string;
    apiSecret: string;
    passphrase: string;
}

export function redactCredentials(text: string, sensitiveValues: readonly string[]) {
    return [...sensitiveValues].filter(Boolean).sort((a, b) => b.length - a.length).reduce((s, v) => s.replaceAll(v, '[redacted]'), text)
        .replace(/(KC-API-[A-Z-]+|KUCOIN_API_[A-Z_]+|apiSecret|apiKey|secret|passphrase|signature|privateKey)["\s:=]+[^",\s}]+/gi,"[redacted]")
        .replace(/sui(?:priv)key1[a-z0-9]+/gi,"[redacted]");
}

// Classify the response before truncation/redaction. Never retain the raw payload on an error.
class OrderNotFoundError extends Error {}

function missingOrder(status: number, code: unknown, msg: unknown) {
    if ((status !== 200 && status !== 400 && status !== 404) || code !== '400100' || typeof msg !== 'string') return false;
    const message = msg.trim();
    return /^(?:the\s+)?order\s+(?:does\s+)?not\s+exist\.?$/i.test(message) ||
        /^(?:order_not_exist|(?:validation\.queryOrder\.)?orderNotExist)$/i.test(message);
}

export function isKucoinOrderNotFoundError(error: unknown): boolean {
    return error instanceof OrderNotFoundError;
}

export type Transport = (method:string, path:string, headers:Record<string,string>, body:string) =>
    Promise<{status:number; headers:Record<string,unknown>; body:string}>
type Options = {
    onLookupMiss?: (status: number, code?: string) => void
    credentials?: Credentials
    transport?: Transport
    proxyUrl?: string
    whitelistedSuiAddress?: string
    sleep?: (ms: number) => Promise<unknown>
    random?: () => number
}
type DepositAddress = {address:string; chain?:string; chainId?:string; currency?:string; memo?:string|null; to?:string}
type Methods = 'getAccounts'|'innerTransfer'|'placeOrder'|'submitWithdrawal'|'listDeposits'|'listWithdrawals'|'getOrder'|'getOrderByClientOid'
export type KucoinPrivateClient = Pick<ExchangePort,Methods> & {
    createDepositAddress?: (currency:string, chain:string)=>Promise<DepositAddress>
    getDepositAddress: (currency:string, chain:string)=>Promise<DepositAddress[]>
}

// Capture status and Retry-After on the response that caused the error, never from a shared last-response slot.
class Rejection extends Error {
    status: number
    code: unknown
    missing: boolean
    delay?: number
    constructor(status:number, code:unknown, msg:unknown, delay?:number) {
        super(typeof msg==='string' ? msg : '')
        this.status=status
        this.code=code
        this.missing=missingOrder(status,code,msg)
        this.delay=delay
    }
}
const clients = new Map<string,Promise<kucoin>>()
async function connect(c:Credentials, proxy:string, transport?:Transport) {
    const {kucoin}=await import('ccxt')
    const api=new kucoin({...ccxtOptions,apiKey:c.apiKey,secret:c.apiSecret,password:c.passphrase,
        socksProxy:transport || proxy===DIRECT_KUCOIN_PROXY ? undefined : proxy.replace(/^socks5h:/,'socks5:'),
        enableRateLimit:!transport})
    api.options.partner={}
    if (transport) api.fetchImplementation=async (url:string, init:RequestInit)=>{
        const {pathname,search}=new URL(url)
        const res=await transport(init.method!,pathname+search,init.headers as Record<string,string>,String(init.body??''))
        return new Response(res.body,{status:res.status,headers:res.headers as Record<string,string>})
    }
    api.handleErrors=(status,_reason,_url,_method,headers,_body,response)=>{
        const data=response as {code?:unknown;msg?:unknown}|undefined
        if(status!==200 || data?.code!=='200000')
            throw new Rejection(status!,data?.code,data?.msg,retryAfterMs({'retry-after':headers['Retry-After']}))
        return undefined
    }
    return api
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
    const proxy=options.proxyUrl??defaults.kucoinProxyUrl
    if (proxy!==DIRECT_KUCOIN_PROXY && !/^socks5h:\/\/127\.0\.0\.1:\d+$/.test(proxy)) throw Error('invalid_proxy')
    const sleep=options.sleep??defaultSleep, random=options.random??Math.random
    let injected:Promise<kucoin>|undefined
    async function call<T>(send:(api:kucoin)=>Promise<unknown>, mode:'read'|'write'|'lookup'='read'):Promise<T> {
        const c=options.credentials??{
            apiKey:process.env.KUCOIN_API_KEY!,apiSecret:process.env.KUCOIN_API_SECRET!,passphrase:process.env.KUCOIN_API_PASSPHRASE!
        }
        if(!c.apiKey || !c.apiSecret || !c.passphrase)throw Error('kucoin_credentials_missing')
        if(options.transport || options.credentials) injected??=connect(c,proxy,options.transport)
        else if(!clients.has(proxy)) clients.set(proxy,connect(c,proxy))
        const api=await (injected??clients.get(proxy)!)
        if(api.apiKey!==c.apiKey || api.secret!==c.apiSecret || api.password!==c.passphrase) throw Error('kucoin_restart_required')
        const values=Object.values(c)
        for(let attempt=0;;attempt++){
            try {
                const response=await send(api) as {code:string;data:T}
                if(response?.code!=='200000' || response.data==null) throw new Rejection(200,response?.code,undefined)
                return response.data
            } catch(error) {
                const e=error instanceof Rejection ? error : undefined
                if(mode==='lookup' && e?.missing) {
                    options.onLookupMiss?.(e.status,String(e.code))
                    return null as T
                }
                const msg=redactErrorMessage(error,values)
                if(mode!=='write' && attempt<RATE_LIMIT_RETRIES && isKucoinRateLimitError(msg,e?.status,e?.code)) {
                    await sleep(rateLimitBackoffMs(attempt,e?.delay,random))
                    continue
                }
                if (!e) throw Error(options.transport ? 'KuCoin request failed ('+msg.slice(0,80)+')' : 'kucoin_transport_failed')
                const code=String(e.code??'')
                if(mode==='lookup' && e.status===404) throw Error('unverified_order_miss status=404 code='+(/^\d{4,9}$/.test(code)?code:'unknown'))
                const Failure=e.missing || e.status===404 && !code ? OrderNotFoundError : Error
                const reason='status='+e.status+(code?', code='+code:'')+(msg?', msg='+msg.slice(0,80):'')
                throw new Failure(redactErrorMessage('KuCoin request failed ('+reason+')',values))
            }
        }
    }
    return {
        getAccounts:(currency?:string,type?:'main'|'trade')=>call(api=>api.privateGetAccounts(params({currency,type}))),
        innerTransfer:({clientOid,currency,from,to,amount})=>call(api=>api.privatePostAccountsUniversalTransfer({
            clientOid,currency,amount,type:'INTERNAL',fromAccountType:from.toUpperCase(),toAccountType:to.toUpperCase()
        }),'write'),
        placeOrder:x=>call(api=>api.privatePostHfOrders(params(x)),'write'),
        async getOrder(id,symbol) {
            const market=pair(symbol)
            const row=await call<Order>(api=>api.privateGetHfOrdersOrderId({orderId:encodeURIComponent(id),symbol:market}))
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

export function redactErrorMessage(err: unknown, sensitiveValues: readonly string[] = []): string {
    const names = ['GATE_API_KEY','GATE_API_SECRET','KUCOIN_API_KEY', 'KUCOIN_API_SECRET', 'KUCOIN_API_PASSPHRASE', 'SUI_ARB_TEST_01_PRIVATE_KEY'];
    const message = err instanceof Error ? err.message : typeof err === 'string' ? err : 'unknown_error';
    return redactCredentials(message, [...sensitiveValues, ...names.map(name => process.env[name] ?? '')]);
}

export function withRedactedErrors<A extends unknown[], R>(operation: (...args: A) => Promise<R>) {
    return async (...args: A): Promise<R> => {
        try {
            return await operation(...args);
        } catch (err) {
            throw Error(redactErrorMessage(err));
        }
    };
}
