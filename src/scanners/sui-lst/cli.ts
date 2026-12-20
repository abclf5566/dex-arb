import { sanitizeLogRecord } from '../../rules/ironRules.ts'
import { scanSuiLstOnce } from './scanner.ts'

async function main(){
  const args=process.argv.slice(2)
  const options:{sizes?:number[],out?:string}={}
  let json=false
  while(args.length){
    const flag=args.shift()
    if(flag==='--once') continue
    if(flag==='--json'){json=true;continue}
    const value=args.shift()
    if(!value||value.startsWith('--')) throw Error('Missing argument')
    if(flag==='--sizes') options.sizes=value.split(',').map(Number)
    else if(flag==='--out') options.out=value
    else throw Error('Unknown option')
  }
  const scan=await scanSuiLstOnce(options)
  if(json) console.log(JSON.stringify(scan))
  else {
    console.table(scan.rows.map(({token,sizeUsdt,rate,buys,evaluation:e})=>({
      LST:token.symbol,USDT:sizeUsdt,buy:buys[0].venue,discountBps:e.discountBps.toFixed(2),
      onChainRate:rate.exchangeRate,effBuyPrice:e.effectiveBuyPriceSui,
      epochAprPct:e.protocolEpochUnstake.annualizedAprPct.toFixed(2),
      epochBps:e.protocolEpochUnstake.netProfitBps.toFixed(2),
      reversionBps:e.secondaryReversion.netProfitBps.toFixed(2),
      immediateBps:e.immediateRoundTrip?.netProfitBps.toFixed(2)??'-'
    })))
    if(scan.unavailable.length) console.log('No buy quote for',scan.unavailable.join(', '))
  }
  if(!scan.rows.length) process.exitCode=1
}
main().catch((err)=>{
  const message=err instanceof Error ? err.message : String(err)
  console.error('Sui LST scan failed',sanitizeLogRecord({message}))
  process.exitCode=1
})
