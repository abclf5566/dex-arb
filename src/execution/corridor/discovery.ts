import { KUCOIN_SUI_TARGETS, normalizeSuiCoinType } from '../../strategies/kucoin-sui-arb/tokens.ts'
import { withRedactedErrors } from '../../cex/errors.ts'
import type { CurrencyNetwork } from '../../cex/feeManager.ts'
import { kucoinRead } from '../../cex/kucoinMarkets.ts'

export interface ResolvedSuiTarget { symbol: string; coinType: string; decimals: number; kucoinCurrency: string; kucoinSymbol: string }

type Symbols = 'ALL' | string[]
export function valid(symbol:string) {
    return typeof symbol==='string' && /^[A-Z0-9]+$/.test(symbol) && !['SUI','USDC'].includes(symbol)
}
export function validate(symbols:Symbols) {
    if(symbols!=='ALL' && (!Array.isArray(symbols)||!symbols.length||!symbols.every(valid))) throw Error('invalid_symbols')
}
export interface Discovery {
    live?: boolean
    proxyUrl?: string
    includeSuspended?: boolean
    symbols?: Symbols
    fetch?: typeof fetch
    decimalsCache?: Map<string,number>
}

export function spotDiscovery<I>(connect: (request?: typeof fetch, proxyUrl?: string) => I,
    currencies: (invoke: I) => Promise<CurrencyNetwork[]>, pairs: (invoke: I) => Promise<string[]>) {
    return async ({ symbols = 'ALL', decimalsCache = new Map(), includeSuspended = true, fetch: request, proxyUrl }: Discovery = {}, injected?: I) => {
        validate(symbols)
        const invoke = injected ?? connect(request, proxyUrl)
        const [coins, markets] = await Promise.all([currencies(invoke), pairs(invoke)])
        return resolveSuiTargets(coins, new Set(markets), symbols, includeSuspended, decimalsCache, request)
    }
}

export const discoverKucoinSuiTargets = withRedactedErrors(async function discover({
    symbols='ALL', includeSuspended=false, fetch:request, decimalsCache=new Map<string,number>()
}:Discovery={}) {
    validate(symbols)
    const [currencies,markets]=await Promise.all([
        kucoinRead<CurrencyNetwork[]>(api=>api.publicGetCurrencies(),request),
        kucoinRead<{symbol:string;enableTrading:boolean}[]>(api=>api.publicGetSymbols(),request)
    ])
    if (!Array.isArray(currencies) || !Array.isArray(markets)) throw Error('invalid_kucoin_response')
    const active=new Set(markets.filter(x=>x.enableTrading===true).map(x=>x.symbol))
    return resolveSuiTargets(currencies, active, symbols, includeSuspended, decimalsCache, request, 10000)
})

export async function resolveSuiTargets(currencies: CurrencyNetwork[], active: Set<string>, symbols: Symbols, includeSuspended: boolean,
    decimalsCache: Map<string,number>, request: typeof fetch = fetch, timeout = 8000) {
    const targets:ResolvedSuiTarget[]=[]
    for(const {currency:symbol,chains} of currencies){
        const kucoinSymbol=symbol+'-USDT'
        if(!valid(symbol)||!active.has(kucoinSymbol)||symbols!=='ALL'&&!symbols.includes(symbol)) continue
        const chain=chains?.find(x=>x.chainId?.toLowerCase()==='sui'
            && (includeSuspended || x.isDepositEnabled===true && x.isWithdrawEnabled===true) && normalizeSuiCoinType(x.contractAddress))
        if(!chain) continue
        const coinType=normalizeSuiCoinType(chain.contractAddress)
        let decimals=decimalsCache.get(coinType)
        if(decimals===undefined){
            let value:unknown
            try {
                const response=await request('https://graphql.mainnet.sui.io/graphql',{
                    method:'POST',signal:AbortSignal.timeout(timeout),headers:{'Content-Type':'application/json'},
                    body:JSON.stringify({query:'query($type:String!){coinMetadata(coinType:$type){decimals}}',variables:{type:coinType}})
                })
                if (response.ok) value=(await response.json())?.data?.coinMetadata?.decimals
            } catch { /* Only use a fallback for the exact contract. */ }
            decimals=typeof value==='number'&&Number.isInteger(value)&&value>=0&&value<=18 ? value :
                KUCOIN_SUI_TARGETS.find(t=>t.symbol===symbol&&t.coinType===coinType)?.decimals
            if(decimals===undefined) continue
            decimalsCache.set(coinType,decimals)
        }
        targets.push({symbol,kucoinSymbol,kucoinCurrency:symbol,coinType,decimals})
    }
    return targets
}

