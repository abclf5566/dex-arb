import { DIRECT, credentialEnv, supportedVenue, venues, policyFor, type RawResponse, type Venue } from './registry.ts'
import { ExchangeError, OrderNotFoundError } from './errors.ts'
import { cachedRead } from './feeManager.ts'
import { runRequest, retryAfterMs, type RetryOptions } from './rateLimiter.ts'

type Clients = { [V in Venue]: InstanceType<typeof import('ccxt')[V]> }
export { DIRECT, LOCAL_SOCKS } from './registry.ts'
type Env=Record<string,string|undefined>
export type Credentials={apiKey:string;apiSecret:string;passphrase?:string}
export type Transport=(method:string,path:string,headers:Record<string,string>,body:string)=>
    Promise<{status:number;headers:Record<string,unknown>;body:string}>
export interface ClientOptions extends RetryOptions {
    proxyUrl?:string
    credentials?:Credentials
    transport?:Transport
}
export function hasCredentials(venue:string,env:Env=process.env) {
    if(!supportedVenue(venue))return false
    const names=credentialEnv(venue)
    return Boolean(env[names.key]?.trim() && env[names.secret]?.trim() && (!names.passphrase || env[names.passphrase]?.trim()))
}
export function proxyFor(venue:string,override?:string,env:Env=process.env) {
    if(!supportedVenue(venue))throw Error('unsupported_adapter')
    const proxy=override??env[venue.toUpperCase()+'_PROXY']??venues[venue].proxy
    const match=/^socks5h:\/\/127\.0\.0\.1:([1-9]\d{0,4})$/.exec(proxy)
    if(proxy!==DIRECT && (!match || Number(match[1])>65535))throw Error('invalid_proxy')
    return proxy
}
function credentials(venue:Venue,env:Env,override?:Credentials) {
    const names=credentialEnv(venue)
    const c=override??{apiKey:env[names.key],apiSecret:env[names.secret],passphrase:names.passphrase?env[names.passphrase]:undefined}
    if(!c.apiKey?.trim() || !c.apiSecret?.trim() || venues[venue].passphrase && !c.passphrase?.trim())throw Error(venue+'_credentials_missing')
    return {apiKey:c.apiKey,secret:c.apiSecret,password:venues[venue].passphrase?c.passphrase:undefined}
}
type Auth=ReturnType<typeof credentials>
const pool=new Map<string,Promise<Clients[Venue]>>()
let publicIPv4: import('undici').Agent | undefined
async function useIPv4(api: Clients[Venue]) {
    const { Agent } = await import('undici')
    const defaults = api.getDispatcherOptions(true)
    const options = { ...defaults, autoSelectFamily: false, connect: { ...defaults.connect, family: 4, autoSelectFamily: false } }
    if (api.fetchImplementation) {
        // Node's built-in Undici fetch accepts a dispatcher even when CCXT skips its own.
        const dispatcher = publicIPv4 ??= new Agent(options)
        api.fetchImplementation = (url: string, init: RequestInit) => {
            const params = { ...init, dispatcher, redirect: 'error' as const }
            return fetch(url, params)
        }
        return
    }
    const dispatcher = new Agent(options)
    const load = api.loadFetchImplementation.bind(api)
    api.loadFetchImplementation = async () => {
        await load()
        api.fetchDispatcher = dispatcher
    }
    // CCXT skips the loader on subsequent requests.
    const setProxy = api.setFetchProxyOptions.bind(api)
    api.setFetchProxyOptions = (...args) => {
        api.fetchDispatcher = dispatcher
        setProxy(...args)
    }
}

function spotClient(api: Clients[Venue]) {
    if (!('fetchSpotMarkets' in api)) throw Error('unsupported_spot_markets')
    return api
}

async function create<V extends Venue>(venue:V,proxy:string,auth?:Auth,request?:typeof fetch) {
    if (!supportedVenue(venue)) throw Error('unsupported_adapter')
    // Resolve the ESM entry without evaluating the bundle. CCXT doesn't export venue subpaths.
    const url = new URL(`./src/${venue}.js`, import.meta.resolve('ccxt'))
    const Exchange: typeof import('ccxt')[V] = (await import(url.href)).default
    const opts = { ...venues[venue].options, maxRetriesOnFailure: 0 }
    const api=new Exchange({
        ...auth, enableRateLimit:true, timeout:10000, verbose:false, fetchHistoryCacheSize:0,
        setLastRequest:()=>{},enableLastHttpResponse:false,enableLastJsonResponse:false,enableLastResponseHeaders:false,
        options:opts,socksProxy:!request && proxy!==DIRECT ? proxy.replace(/^socks5h:/,'socks5:') : undefined
    })
    api.options.partner={}
    if (policyFor(venue).useFetchSpotMarkets) {
        const spot = spotClient(api)
        const fetchSpot = spot.fetchSpotMarkets.bind(spot)
        const all = cachedRead(10 * 60_000, () => fetchSpot())
        spot.fetchSpotMarkets = (params?: Record<string, unknown>) => params && Object.keys(params).length ? fetchSpot(params) : all('spot')
        api.fetchMarkets = (params = {}) => spot.fetchSpotMarkets(params)
    }
    if (policyFor(venue).spotMarketsOnly) {
        // Market lists must stay on spot. Unified-account market loading also pulls futures instruments.
        const loadMarketsFromExchange = api.fetchMarkets.bind(api)
        api.fetchMarkets = (params = {}) => loadMarketsFromExchange({ ...params, uta: false })
    }
    if(request || !auth)api.fetchImplementation=(url:string,init:RequestInit)=>(request??fetch)(url,{...init,redirect:'error'})
    if (!request && proxy === DIRECT && policyFor(venue).ipv4Only) await useIPv4(api)
    const secrets=auth?[auth.apiKey,auth.secret,auth.password??'']:[]
    api.handleErrors=(status,_reason,_url,_method,headers,_body,response)=>{
        const data=response as RawResponse|undefined
        const policy=policyFor(venue)
        if(!policy.success(status??0,data)) {
            // A failed UTA probe is swallowed by CCXT and cached as Classic; 40085 means that cached route is wrong.
            if (policy.classicUnsupportedCode && String(policy.code(data)) === policy.classicUnsupportedCode) delete api.options.uta
            throw new ExchangeError(venue,status??0,policy.code(data),policy.msg(data),retryAfterMs(headers),secrets)
        }
        return undefined
    }
    return api as Clients[V]
}
function cached<V extends Venue>(venue:V, proxy:string,auth?:Auth): Promise<Clients[V]> {
    const key=[venue,auth?'private':'public',proxy].join('|')
    if(!pool.has(key))pool.set(key,create(venue,proxy,auth).then(async api => {
        const sharing = policyFor(venue).marketSharing
        if (!auth || !sharing) return api
        const source = await cached(venue, DIRECT)
        if (sharing === 'loadMarkets') {
            api.loadMarkets = async (reload, params) => {
                const loaded = await source.loadMarkets(reload, params)
                api.setMarketsFromExchange(source)
                return loaded
            }
        } else {
            const spot = spotClient(source)
            spotClient(api).fetchSpotMarkets = (params?: Record<string, unknown>) => spot.fetchSpotMarkets(params)
        }
        return api
    }).catch(error=>{pool.delete(key);throw error}))
    return pool.get(key)! as Promise<Clients[V]>
}
export function publicClient<V extends Venue>(venue:V,request?:typeof fetch) {
    return request ? create(venue,DIRECT,undefined,request) : cached(venue,DIRECT)
}
// Close of the one-minute candle containing `at`.
export async function historicalPrice(venue: string, currency: string, at: number, request?: typeof fetch) {
    if (!supportedVenue(venue)) throw Error('unsupported_adapter')
    const minute = Math.floor(at / 60000) * 60000
    const [candle] = await (await publicClient(venue, request)).fetchOHLCV(currency + '/USDT', '1m', minute, 1)
    const close = Number(candle?.[4])
    if (candle?.[0] !== minute || !(close > 0) || !Number.isFinite(close)) throw Error('historical_price_unavailable')
    return close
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
    if (policyFor(venue).marketSharing === 'loadMarkets' && !transport && !options.credentials) {
        // Pick up a public TTL refresh even when a private method skips loadMarkets().
        const source = await cached(venue, DIRECT)
        if (source.markets && source.markets !== api.markets) api.setMarketsFromExchange(source)
    }
    return api
}

// Only an explicit order lookup may turn an exchange response into a verified miss.
export function endpoint<V extends Venue>(venue: V, live: boolean, request: typeof fetch | undefined, options: ClientOptions) {
    return async <T>(mode: 'public' | 'read' | 'lookup' | 'write', send: (api: Clients[V]) => Promise<unknown>) => {
        // Dry-run may use the same API credentials for read-only endpoints; anything that changes state stays blocked.
        if (mode === 'write' && !live) throw Error(venue + '_private_disabled')
        const api = mode === 'public' ? await publicClient(venue, request) : await privateApi(venue, options.proxyUrl, process.env, options)
        try {
            return await runRequest(mode === 'write' ? 'write' : 'read', () => send(api), options) as T
        } catch (error) {
            if (!(error instanceof ExchangeError)) {
                const message = error instanceof Error ? error.message : String(error)
                const timeout = (error instanceof Error && (error.name === 'TimeoutError' || error.name === 'AbortError')) ||
                    /timeout|timed out|ETIMEDOUT/i.test(message)
                throw Error(venue + (timeout ? '_timeout' : '_REQUEST_FAILED'))
            }
            if (mode === 'lookup' && error.missing) throw new OrderNotFoundError(error)
            throw error
        }
    }
}
