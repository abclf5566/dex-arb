import { appendFile, mkdir } from 'node:fs/promises'
import { dirname } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { sanitizeLogRecord } from '../../rules/ironRules.ts'
import { SOL, SOLANA_LST_TOKENS } from './tokens.ts'
import { fetchSolanaLstOnChainRates } from './onChainRates.ts'
import { fetchJupiterQuote, fetchSolUsdcPrice } from './quotes.ts'
import { evaluateSolanaLstDiscount } from './netProfit.ts'
import type { SolanaLstScanResult } from './types.ts'

export function stringifyScan(record:unknown) {
  const plain = JSON.parse(JSON.stringify(record,(_,v)=>typeof v==='bigint'?String(v):v))
  return JSON.stringify(sanitizeLogRecord(plain))
}

export async function appendSolanaLstScan(outPath:string,record:unknown) {
  await mkdir(dirname(outPath),{recursive:true})
  await appendFile(outPath,stringifyScan(record)+'\n')
}

export async function scanSolanaLstOnce({sizes=[10,20],out='ledger/solana-lst-scans.jsonl',rpcUrl,jupiterBaseUrl}:{
  sizes?:number[]; out?:string|null; rpcUrl?:string; jupiterBaseUrl?:string
}={}):Promise<SolanaLstScanResult> {
  if (!sizes.length || sizes.some(n=>!Number.isFinite(n)||n<=0)) throw Error('Invalid scan sizes')
  const {epochInfo,rates} = await fetchSolanaLstOnChainRates(rpcUrl)
  const solPriceUsdc = await fetchSolUsdcPrice(jupiterBaseUrl)
  if (!Number.isFinite(solPriceUsdc) || solPriceUsdc <= 0) throw Error('Invalid SOL price')
  const rows = []
  for (const target of SOLANA_LST_TOKENS) {
    const rate = rates.get(target.mint)!
    if (rate.paused) throw Error('Marinade paused')
    for (const sizeUsdt of sizes) {
      const amountRaw = BigInt(Math.floor(sizeUsdt/solPriceUsdc*1e9))
      await delay(150)
      const buy = await fetchJupiterQuote({inputMint:SOL.mint,outputMint:target.mint,amountRaw,baseUrl:jupiterBaseUrl})
      await delay(150)
      const sell = await fetchJupiterQuote({inputMint:target.mint,outputMint:SOL.mint,amountRaw:buy.outAmount,baseUrl:jupiterBaseUrl})
      const evaluation = evaluateSolanaLstDiscount({
        amountSolIn:Number(amountRaw)/1e9,lstOut:Number(buy.outAmount)/1e9,bestSellQuoteSol:Number(sell.outAmount)/1e9,
        exchangeRate:rate.exchangeRate,delayedUnstakeFeeBps:rate.delayedUnstakeFeeBps,
        remainingEpochHours:epochInfo.remainingEpochHours,conservativeLockupHours:epochInfo.conservativeLockupHours
      })
      rows.push({target,sizeUsdt,rate,buy,sell,evaluation})
    }
  }
  const result = {timestamp:new Date().toISOString(),liveTradingEnabled:false as const,epochInfo,solPriceUsdc,rows}
  if (out) await appendSolanaLstScan(out,result)
  return result
}
