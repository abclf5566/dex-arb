import { countRequest, observation } from '../../core/latencyLog.ts'
import type { AftermathQuote } from './types.ts'
import { tagServiceError } from '../../execution/corridor/preSignRetry.ts'
export { fetchKucoinCurrencySui, fetchKucoinSymbol, fetchKucoinOrderbook, fetchKucoinMidPrice } from '../../cex/kucoinMarkets.ts'

export type AftermathRequestOptions = { timeoutMs?: number; signal?: AbortSignal; onStatus?: (status: number) => void }
export const DEFAULT_SCAN_QUOTE_TIMEOUT_MS = 3500

export function scanQuoteTimeout(value = DEFAULT_SCAN_QUOTE_TIMEOUT_MS): number {
  if (!Number.isFinite(value) || value < 3000 || value > 4000) throw Error('invalid_scan_quote_timeout')
  return value
}

async function request<T>(url: string, options: RequestInit = {}, reqOpts?: AftermathRequestOptions): Promise<T> {
  const host = new URL(url).host
  const service = 'aggregator(' + host + ')'
  try {
    const timeoutMs = reqOpts?.timeoutMs ?? 10000
    // The CLI accepts fractional milliseconds, while Node requires an integer delay.
    const timeout = AbortSignal.timeout(Math.round(timeoutMs))
    const fetchSignal = reqOpts?.signal ? AbortSignal.any([reqOpts.signal, timeout]) : timeout
    const tick = observation()
    if (host === 'aftermath.finance' && tick) tick.aftermath.httpCalls++
    const response = await fetch(url, { ...options, signal: fetchSignal })
    countRequest('aftermath',response.status)
    reqOpts?.onStatus?.(response.status)
    if (!response.ok) throw Error(service + '_request_failed: HTTP ' + response.status)
    return await response.json()
  } catch (error) {
    countRequest('aftermath',0,error)
    throw tagServiceError(service, error)
  }
}
export async function fetchAftermathQuote(coinInType: string, coinOutType: string, coinInRaw: bigint,
  reqOpts?: AftermathRequestOptions): Promise<AftermathQuote> {
  if (coinInRaw <= 0n) throw Error('Invalid input')
  const data = await request<{
    coinOut: { amount: string }
    routes?: { portion: number; paths: { poolId: string; protocolName: string }[] }[]
  }>('https://aftermath.finance/api/router/trade-route', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ coinInType, coinOutType, coinInAmount: String(coinInRaw) + 'n' })
  }, reqOpts)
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
