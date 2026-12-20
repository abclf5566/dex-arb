import { setTimeout as delay } from 'node:timers/promises'
import { SOL, USDC } from './tokens.ts'
import type { JupiterQuoteResult } from './types.ts'

function validAmount(s:unknown):s is string {
  return typeof s === 'string' && /^[1-9]\d{0,19}$/.test(s) && BigInt(s) < 2n**64n
}

export async function fetchJupiterQuote({inputMint,outputMint,amountRaw,slippageBps=50,
  baseUrl='https://lite-api.jup.ag/swap/v1/quote'}:{
  inputMint:string; outputMint:string; amountRaw:bigint|string; slippageBps?:number; baseUrl?:string
}):Promise<JupiterQuoteResult> {
  const amount = String(amountRaw)
  if (!validAmount(amount) || !Number.isInteger(slippageBps) || slippageBps<0 || slippageBps>=10000)
    throw Error('Invalid quote parameters')
  const url = new URL(baseUrl)
  url.search = new URLSearchParams({inputMint,outputMint,amount,slippageBps:String(slippageBps)}).toString()
  for (let attempt=0;;attempt++) {
    const response = await fetch(url, { signal: AbortSignal.timeout(15_000) })
    if (attempt<3 && (response.status===429 || response.status>=500)) {
      await response.body?.cancel()
      await delay(500 * 2**attempt)
      continue
    }
    if (!response.ok) throw Error('Jupiter HTTP '+response.status)
    const q = await response.json()
    if (q?.inputMint!==inputMint || q.outputMint!==outputMint || q.inAmount!==amount || !validAmount(q.outAmount))
      throw Error('Invalid Jupiter quote')
    return {inputMint,outputMint,inAmount:amount,outAmount:q.outAmount}
  }
}

export async function fetchSolUsdcPrice(baseUrl?:string) {
  const quote = await fetchJupiterQuote({inputMint:SOL.mint,outputMint:USDC.mint,amountRaw:1000000000n,baseUrl})
  return Number(quote.outAmount)/1e6
}
