import { kucoinMarkets } from '../../adapters/ccxt.ts'
import { currencyPrecision } from './tokens.ts'
import type { KucoinChainStatus, KucoinSymbolInfo, L2Orderbook, AftermathQuote } from './types.ts'
import { isKucoinRateLimitError, withRateLimitRetry } from '../../execution/kucoin-sui/kucoinRateLimit.ts'

async function request<T>(url: string, options: RequestInit = {}): Promise<T> {
  const response = await fetch(url, { ...options, signal: AbortSignal.timeout(10000) })
  if (!response.ok) throw Error('HTTP ' + response.status)
  return response.json()
}
export async function kucoinRead<T>(read:(api:Awaited<ReturnType<typeof kucoinMarkets>>)=>Promise<unknown>, request?:typeof fetch) {
  const api=await kucoinMarkets(request)
  return withRateLimitRetry(async()=>{
    try {
      const result = await read(api) as {code:string;data:T}
      if (result?.code!=='200000' || result.data==null) throw Error('kucoin_data_unavailable')
      return result.data
    } catch (error) {
      const message=error instanceof Error ? error.message : ''
      const code=/"code"\s*:\s*"?(\d{6})/.exec(message)?.[1]
      if (/\b429\b|too many requests/i.test(message)) throw Error('HTTP 429')
      throw Error('KuCoin request failed'+(code?' (code='+code+')':''))
    }
  },isKucoinRateLimitError)
}
export async function fetchKucoinCurrencySui(currency: string): Promise<KucoinChainStatus | null> {
  const data = await kucoinRead<{ precision?: number; chains: KucoinChainStatus[] }>(
    api=>api.publicGetCurrenciesCurrency({currency:encodeURIComponent(currency)}))
  const chain = data.chains.find(c => c.chainId?.toLowerCase() === 'sui')
  if (!chain) return null
  return { ...chain, precision: currencyPrecision(data.precision) }
}
export function fetchKucoinSymbol(symbol: string) {
  // CCXT 4.5.98 has a generated list method but no individual symbol method.
  return kucoinRead<KucoinSymbolInfo>(api=>api.request('symbols/{symbol}',['public'],'GET',{symbol:encodeURIComponent(symbol),version:'v2'}))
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
export async function fetchAftermathQuote(coinInType: string, coinOutType: string, coinInRaw: bigint): Promise<AftermathQuote> {
  if (coinInRaw <= 0n) throw Error('Invalid input')
  const data = await request<{
    coinOut: { amount: string }
    routes?: { portion: number; paths: { poolId: string; protocolName: string }[] }[]
  }>('https://aftermath.finance/api/router/trade-route', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ coinInType, coinOutType, coinInAmount: String(coinInRaw) + 'n' })
  })
  const amount = data?.coinOut?.amount
  if (typeof amount !== 'string' || !/^[0-9]+n?$/.test(amount)) throw Error('Invalid Aftermath quote')
  const coinOutRaw = BigInt(amount.replace(/n$/, ''))
  const protocols = new Set((data.routes ?? []).flatMap(r => r.paths.map(p => p.protocolName)).filter(p => typeof p === 'string'))
  const poolId=data.routes?.filter(r=>r.paths.length===1
      &&r.paths[0].protocolName==="Cetus").sort((a,b)=>Number(b.portion)-Number(a.portion))[0]?.paths[0].poolId
  if (coinOutRaw <= 0n) throw Error("Invalid Aftermath quote")
  return { completeRoute:data, coinOutRaw, protocols: [...protocols], ...(poolId?{poolId}:{}) }
}

export async function fetchAftermathAddTradeTx(input:{
  txKind:string; walletAddress:string; completeRoute:unknown; slippage:number; coinInId:unknown
}):Promise<{txKind:string;coinOutId:unknown}> {
  const data=await request<{txKind:string;coinOutId:unknown}>('https://aftermath.finance/api/router/v1/transactions/add-trade',{
    method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(input)
  })
  if(typeof data?.txKind!=='string'||!data.txKind.trim()||!data.coinOutId||typeof data.coinOutId!=='object'||Array.isArray(data.coinOutId))
    throw Error('invalid_aggregator_response')
  return data
}
