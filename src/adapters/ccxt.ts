import type { gate, kucoin } from 'ccxt'

export const DIRECT_KUCOIN_PROXY = 'direct'
export const ccxtOptions = {
    enableRateLimit:true, timeout:10000, verbose:false, fetchHistoryCacheSize:0,
    setLastRequest:()=>{}, enableLastHttpResponse:false,
    enableLastJsonResponse:false, enableLastResponseHeaders:false,
    options:{maxRetriesOnFailure:0}
}

// Public clients carry no trading credentials. Allow a fixture to supply fetch without changing CCXT's endpoint handling.
function publicClient<T extends gate | kucoin>(exchange:T, request?:typeof fetch) {
    exchange.fetchImplementation = (url:string, init:RequestInit) => (request ?? fetch)(url,{...init,redirect:'error'})
    return exchange
}
let publicKucoin:Promise<kucoin>|undefined, publicGate:Promise<gate>|undefined
export function kucoinMarkets(request?:typeof fetch) {
    const make=()=>import('ccxt').then(({kucoin})=>publicClient(new kucoin(ccxtOptions),request))
    return request ? make() : publicKucoin ??= make()
}
export function gatePublic(request?:typeof fetch) {
    const make=()=>import('ccxt').then(({gate})=>publicClient(new gate(ccxtOptions),request))
    return request ? make() : publicGate ??= make()
}
