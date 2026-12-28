import type { bybit, gate, kucoin } from 'ccxt'
import { ExchangeError } from './errors.ts'
import { retryAfterMs, type RetryOptions } from './rateLimiter.ts'

type Clients={bybit:bybit;gate:gate;kucoin:kucoin}
export type Venue=keyof Clients
type Env=Record<string,string|undefined>
export type Credentials={apiKey:string;apiSecret:string;passphrase?:string}
export type Transport=(method:string,path:string,headers:Record<string,string>,body:string)=>
    Promise<{status:number;headers:Record<string,unknown>;body:string}>
export interface ClientOptions extends RetryOptions {
    proxyUrl?:string
    credentials?:Credentials
    transport?:Transport
}
export const DIRECT='direct'
export const LOCAL_SOCKS='socks5h://127.0.0.1:10808'
type RawResponse = {code?:unknown;msg?:unknown;label?:unknown;retCode?:unknown;retMsg?:unknown}
const venues={
    kucoin:{
        proxy:LOCAL_SOCKS, passphrase:true,
        success:(status:number,data?:RawResponse)=>status===200 && data?.code==='200000',
        code:(data?:RawResponse)=>data?.code,
        msg:(data?:RawResponse)=>data?.msg,
    },
    gate:{
        proxy:DIRECT, passphrase:false,
        success:(status:number,data?:RawResponse)=>status>=200 && status<300 && data!=null && data.label===undefined,
        code:(data?:RawResponse)=>data?.label,
        msg:(data?:RawResponse)=>data?.msg,
    },
    bybit:{
        proxy:DIRECT, passphrase:false,
        success:(status:number,data?:RawResponse)=>status===200 && data?.retCode===0,
        code:(data?:RawResponse)=>data?.retCode,
        msg:(data?:RawResponse)=>data?.retMsg,
    }
}
export const supportedVenue=(venue:string):venue is Venue=>Object.hasOwn(venues,venue)
export function hasCredentials(venue:string,env:Env=process.env) {
    if(!supportedVenue(venue))return false
    const prefix=venue.toUpperCase()+'_API_'
    return Boolean(env[prefix+'KEY']?.trim() && env[prefix+'SECRET']?.trim() && (!venues[venue].passphrase || env[prefix+'PASSPHRASE']?.trim()))
}
export function proxyFor(venue:string,override?:string,env:Env=process.env) {
    if(!supportedVenue(venue))throw Error('unsupported_adapter')
    const proxy=override??env[venue.toUpperCase()+'_PROXY']??venues[venue].proxy
    const match=/^socks5h:\/\/127\.0\.0\.1:([1-9]\d{0,4})$/.exec(proxy)
    if(proxy!==DIRECT && (!match || Number(match[1])>65535))throw Error('invalid_proxy')
    return proxy
}
function credentials(venue:Venue,env:Env,override?:Credentials) {
    const prefix=venue.toUpperCase()+'_API_'
    const c=override??{apiKey:env[prefix+'KEY'],apiSecret:env[prefix+'SECRET'],passphrase:env[prefix+'PASSPHRASE']}
    if(!c.apiKey?.trim() || !c.apiSecret?.trim() || venues[venue].passphrase && !c.passphrase?.trim())throw Error(venue+'_credentials_missing')
    return {apiKey:c.apiKey,secret:c.apiSecret,password:venues[venue].passphrase?c.passphrase:undefined}
}
type Auth=ReturnType<typeof credentials>
const pool=new Map<string,Promise<Clients[Venue]>>()
async function create<V extends Venue>(venue:V,proxy:string,auth?:Auth,request?:typeof fetch) {
    const ccxt=await import('ccxt')
    const opts=venue==='bybit' ? {maxRetriesOnFailure:0,defaultType:'spot' as const} : {maxRetriesOnFailure:0,uta:false,unifiedAccount:false}
    const api=new ccxt[venue]({
        ...auth, enableRateLimit:true, timeout:10000, verbose:false, fetchHistoryCacheSize:0,
        setLastRequest:()=>{},enableLastHttpResponse:false,enableLastJsonResponse:false,enableLastResponseHeaders:false,
        options:opts,socksProxy:!request && proxy!==DIRECT ? proxy.replace(/^socks5h:/,'socks5:') : undefined
    })
    api.options.partner={}
    if(request || !auth)api.fetchImplementation=(url:string,init:RequestInit)=>(request??fetch)(url,{...init,redirect:'error'})
    const secrets=auth?[auth.apiKey,auth.secret,auth.password??'']:[]
    api.handleErrors=(status,_reason,_url,_method,headers,_body,response)=>{
        const data=response as RawResponse|undefined
        const policy=venues[venue]
        if(!policy.success(status??0,data))
            throw new ExchangeError(venue,status??0,policy.code(data),policy.msg(data),retryAfterMs(headers),secrets)
        return undefined
    }
    return api as Clients[V]
}
function cached<V extends Venue>(venue:V, proxy:string,auth?:Auth) {
    const key=[venue,auth?'private':'public',proxy].join('|')
    if(!pool.has(key))pool.set(key,create(venue,proxy,auth).catch(error=>{pool.delete(key);throw error}))
    return pool.get(key)! as Promise<Clients[V]>
}
export function publicClient<V extends Venue>(venue:V,request?:typeof fetch) {
    return request ? create(venue,DIRECT,undefined,request) : cached(venue,DIRECT)
}
export async function privateApi<V extends Venue>(venue:V,proxyUrl?:string,env:Env=process.env,options:ClientOptions={}) {
    const proxy=proxyFor(venue,proxyUrl,env)
    const auth=credentials(venue,env,options.credentials)
    const transport=options.transport
    const request=transport ? async (url:Parameters<typeof fetch>[0],init:RequestInit={})=>{
        const {pathname,search}=new URL(String(url))
        const res=await transport(init.method!,pathname+search,init.headers as Record<string,string>,String(init.body??''))
        return new Response(res.body,{status:res.status,headers:res.headers as Record<string,string>})
    } : undefined
    const api=await (transport || options.credentials ? create(venue,proxy,auth,request) : cached(venue,proxy,auth))
    if(api.apiKey!==auth.apiKey || api.secret!==auth.secret || auth.password!==undefined && api.password!==auth.password)
        throw Error(venue+'_restart_required')
    return api
}
