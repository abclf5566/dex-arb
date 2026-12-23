import { KUCOIN_SUI_TARGETS, normalizeSuiCoinType } from '../../strategies/kucoin-sui-arb/tokens.ts'
import { withRedactedErrors } from './kucoinPrivateClient.ts'
import { kucoinRead } from '../../strategies/kucoin-sui-arb/clients.ts'
import type { ResolvedSuiTarget as Target } from './types.ts'

type Symbols = 'ALL' | string[]
export function valid(symbol:string) {
    return typeof symbol==='string' && /^[A-Z0-9]+$/.test(symbol) && !['SUI','USDC'].includes(symbol)
}
export function validate(symbols:Symbols) {
    if(symbols!=='ALL' && (!Array.isArray(symbols)||!symbols.length||!symbols.every(valid))) throw Error('invalid_symbols')
}
export interface Discovery {
    includeSuspended?: boolean
    symbols?: Symbols
    fetch?: typeof fetch
    decimalsCache?: Map<string,number>
}
interface Currency {
    currency:string
    chains?: {chainId:string; contractAddress:string; isDepositEnabled:boolean; isWithdrawEnabled:boolean}[]
}
export const discoverKucoinSuiTargets = withRedactedErrors(async function discover({
    symbols='ALL', includeSuspended=false, fetch:request, decimalsCache=new Map<string,number>()
}:Discovery={}) {
    validate(symbols)
    async function json(url:string, init?:RequestInit) {
        const response=await (request??fetch)(url,{...init,signal:AbortSignal.timeout(10000)})
        if(!response.ok) throw Error('HTTP '+response.status)
        return response.json()
    }
    const [currencies,markets]=await Promise.all([
        kucoinRead<Currency[]>(api=>api.publicGetCurrencies(),request),
        kucoinRead<{symbol:string;enableTrading:boolean}[]>(api=>api.publicGetSymbols(),request)
    ])
    if (!Array.isArray(currencies) || !Array.isArray(markets)) throw Error('invalid_kucoin_response')
    const active=new Set(markets.filter(x=>x.enableTrading===true).map(x=>x.symbol))
    return resolveSuiTargets(currencies, active, symbols, includeSuspended, decimalsCache, json)
})

export async function resolveSuiTargets(currencies: Currency[], active: Set<string>, symbols: Symbols, includeSuspended: boolean,
    decimalsCache: Map<string,number>, json: (url:string, init:RequestInit)=>Promise<{data?:{coinMetadata?:{decimals?:unknown}}}>) {
    const targets:Target[]=[]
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
                const response=await json('https://graphql.mainnet.sui.io/graphql',{
                    method:'POST',headers:{'Content-Type':'application/json'},
                    body:JSON.stringify({query:'query($type:String!){coinMetadata(coinType:$type){decimals}}',variables:{type:coinType}})
                })
                value=response.data?.coinMetadata?.decimals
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

