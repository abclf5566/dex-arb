import { depth as readDepth, midpoint, tradingFee } from './unified.ts'
import { fixedFee, tradeRate } from './feeManager.ts'
import { privateApi, publicClient, type ClientOptions } from './ccxtFactory.ts'
import { ExchangeError } from './errors.ts'
import { runRequest } from './rateLimiter.ts'
import { currencyPrecision } from '../strategies/kucoin-sui-arb/tokens.ts'
import type { NetworkStatus, MarketRules } from './baseExchange.ts'

export function kucoinFees(options:ClientOptions) {
    let client:ReturnType<typeof privateApi<'kucoin'>>|undefined
    return async(symbol:string)=>{
        if(!/^[A-Z0-9]+-USDT$/.test(symbol))throw Error('invalid_fee_pair')
        const api=await (client??=privateApi('kucoin',options.proxyUrl,process.env,options).catch(e=>{client=undefined;throw e}))
        const response=await runRequest('read',()=>tradingFee(api,symbol),options)
        const rows=response.data
        if(response.code!=='200000'||!Array.isArray(rows)||rows.length!==1||rows[0].symbol!==symbol)throw Error('kucoin_fee_missing')
        return tradeRate(rows[0].makerFeeRate,rows[0].takerFeeRate)
    }
}

export async function kucoinRead<T>(read:(api:import('ccxt').kucoin)=>Promise<unknown>, request?:typeof fetch) {
  const api=await publicClient('kucoin',request)
  return runRequest('read',async()=>{
    try {
      const result=await read(api) as {code:string;data:T}
      if (result?.code!=='200000' || result.data==null) throw Error('kucoin_data_unavailable')
      return result.data
    } catch(error) {
      if(error instanceof ExchangeError)throw error
      throw Error('kucoin_public_request_failed')
    }
  })
}
export async function fetchKucoinCurrencySui(currency: string): Promise<NetworkStatus | null> {
  const data = await kucoinRead<{ precision?: number; chains: NetworkStatus[] }>(
    api=>api.publicGetCurrenciesCurrency({currency:encodeURIComponent(currency)}))
  const chain = data.chains.find(c => c.chainId?.toLowerCase() === 'sui')
  if (!chain) return null
  const fee=fixedFee(chain.withdrawalMinFee,chain.withdrawFeeRate)
  return { ...chain, withdrawalMinFee:fee, withdrawalSource:fee?'public':'missing', precision: currencyPrecision(data.precision) }
}
export function fetchKucoinSymbol(symbol: string) {
  // CCXT 4.5.98 has a generated list method but no individual symbol method.
  return kucoinRead<MarketRules>(api=>api.request('symbols/{symbol}',['public'],'GET',{symbol:encodeURIComponent(symbol),version:'v2'}))
}
async function book(symbol: string, depth: 20|100) {
  const api = await publicClient('kucoin')
  return runRequest('read', () => readDepth(api, symbol, depth))
}
export function fetchKucoinOrderbook(symbol: string) { return book(symbol, 100) }
export async function fetchKucoinMidPrice(symbol: string) {
  return midpoint(await book(symbol, 20))
}
