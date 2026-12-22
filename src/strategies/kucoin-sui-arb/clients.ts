import { currencyPrecision } from './tokens.ts'
import type { KucoinChainStatus, KucoinSymbolInfo, L2Orderbook, AftermathQuote } from './types.ts'
import { isKucoinRateLimitError, withRateLimitRetry } from '../../execution/kucoin-sui/kucoinRateLimit.ts'

async function request<T>(url: string, options: RequestInit = {}): Promise<T> {
  const response = await fetch(url, { ...options, signal: AbortSignal.timeout(10000) })
  if (!response.ok) throw Error('HTTP ' + response.status)
  return response.json()
}
// Public market-data GETs retry bounded times on 429 / 429000 / 429001.
async function kucoin<T>(path: string) {
  return withRateLimitRetry(async () => {
    const result = await request<{ code: string; data: T }>('https://api.kucoin.com/api/' + path)
    if (result.code !== '200000' || !result.data)
      throw Error('KuCoin request failed' + (result.code ? ' (code=' + result.code + ')' : ''))
    return result.data
  }, isKucoinRateLimitError)
}
export async function fetchKucoinCurrencySui(currency: string): Promise<KucoinChainStatus | null> {
  const data = await kucoin<{ precision?: number; chains: KucoinChainStatus[] }>('v3/currencies/' + encodeURIComponent(currency))
  const chain = data.chains.find(c => c.chainId?.toLowerCase() === 'sui')
  if (!chain) return null
  return { ...chain, precision: currencyPrecision(data.precision) }
}
export function fetchKucoinSymbol(symbol: string) {
  return kucoin<KucoinSymbolInfo>('v2/symbols/' + encodeURIComponent(symbol))
}
function book(symbol: string, depth: number) {
  return kucoin<L2Orderbook>('v1/market/orderbook/level2_' + depth + '?symbol=' + encodeURIComponent(symbol))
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
