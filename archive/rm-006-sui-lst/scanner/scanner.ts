import { appendFile, mkdir } from 'node:fs/promises'
import { dirname } from 'node:path'
import { sanitizeLogRecord } from '../../rules/ironRules.ts'
import { lstTokens } from './tokens.ts'
import { fetchRates } from './onchainRates.ts'
import { prepareQuotes } from './dexQuotes.ts'
import { evaluateLstDiscountOpportunity } from './netProfit.ts'
import type { LstScanResult } from './types.ts'

export async function appendScan(out:string,record:unknown){
  await mkdir(dirname(out),{recursive:true})
  await appendFile(out,JSON.stringify(sanitizeLogRecord(record))+'\n')
}
export async function scanSuiLstOnce({sizes=[10,20],out='ledger/sui-lst-scans.jsonl'}={}){
  if(!sizes.length||sizes.some(n=>!Number.isFinite(n)||n<=0)) throw Error('Invalid sizes')
  const [{epoch,rates},{quotes,suiPriceUsdc}]=await Promise.all([fetchRates(),prepareQuotes()])
  const result:LstScanResult={timestamp:new Date().toISOString(),epoch,suiPriceUsdc,
    liveTradingEnabled:false,rows:[],unavailable:[]}
  for(const token of lstTokens){
    const rate=rates.get(token.coinType)!
    for(const sizeUsdt of sizes){
      // Round down to whole MIST for the exact-input APIs.
      const amountSuiIn=Math.floor(sizeUsdt/suiPriceUsdc*1e9)/1e9
      const buys=await quotes(token,true,amountSuiIn)
      if(!buys.length){
        result.unavailable.push(token.symbol+' '+sizeUsdt)
        continue
      }
      const lstOut=buys[0].amountOut
      const sells=await quotes(token,false,lstOut)
      // Routers may report zero when fees are bundled into the quote.
      const bestFee=sells[0]?.feeBps??0
      const exitFeeBps=bestFee>0 ? bestFee : sells.find(q=>
        q.venue!=="Aftermath"&&q.venue!=="Cetus Router"&&(q.feeBps??0)>0)?.feeBps??5
      const evaluation=evaluateLstDiscountOpportunity({amountSuiIn,lstOut,
        exchangeRate:rate.exchangeRate,epochUnstakeFeeBps:rate.epochUnstakeFeeBps,
        exitFeeBps,bestSellQuoteSui:sells[0]?.amountOut})
      result.rows.push({token,sizeUsdt,exitFeeBps,rate,buys,sells,evaluation})
    }
  }
  await appendScan(out,result)
  return result
}
