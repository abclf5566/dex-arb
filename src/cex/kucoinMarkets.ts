import { fixedFee } from './feeManager.ts'
import { publicClient } from './ccxtFactory.ts'
import { ExchangeError } from './errors.ts'
import { runRequest } from './rateLimiter.ts'
import { currencyPrecision } from '../strategies/kucoin-sui-arb/tokens.ts'
import type { NetworkStatus, MarketRules, L2Orderbook } from './baseExchange.ts'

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
function book(symbol: string, depth: 20|100) {
  return kucoinRead<L2Orderbook>(api=>depth===100 ? api.publicGetMarketOrderbookLevel2100({symbol}) : api.publicGetMarketOrderbookLevel220({symbol}))
}
export function fetchKucoinOrderbook(symbol: string) { return book(symbol, 100) }
export async function fetchKucoinMidPrice(symbol: string) {
  const { asks, bids } = await book(symbol, 20)
  const bid = Number(bids?.[0]?.[0]), ask = Number(asks?.[0]?.[0])
  if (!(bid > 0 && ask >= bid && Number.isFinite(ask))) throw Error('Invalid midpoint')
  return (bid + ask) / 2
}
