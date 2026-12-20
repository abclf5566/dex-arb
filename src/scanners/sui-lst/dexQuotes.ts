import { discover, hasLocalPool, quote as quoteVenue, venues } from '../sui/venues.ts'
import type { SuiToken } from '../sui/types.ts'
import { SUI, USDC, lstTokens, validateLstTokenIdentity } from './tokens.ts'

export async function prepareQuotes(){
  const pairs=[USDC,...lstTokens].map(target=>({baseAsset:SUI,target}))
  const sources=await Promise.all(venues.map(async venue=>({
    venue,local:hasLocalPool(venue,undefined,SUI,USDC)?undefined:
      await discover(venue,10000,pairs).catch(()=>undefined)
  })))
  async function quotes(target:SuiToken,buy:boolean,input:number){
    const [from,to]=buy?[SUI,target]:[target,SUI]
    const results=await Promise.allSettled(sources.filter(({venue,local})=>
      hasLocalPool(venue,local,SUI,target)).map(async ({venue,local})=>{
      const q=await quoteVenue(venue,local,SUI,target,buy,input)
      if(!validateLstTokenIdentity(from,q.tokenIn.coinType,q.tokenIn.decimals) ||
         !validateLstTokenIdentity(to,q.tokenOut.coinType,q.tokenOut.decimals) ||
         !(q.amountOut>0 && Number.isFinite(q.amountOut))) throw Error('Invalid quote')
      return q
    }))
    return results.flatMap(r=>r.status==='fulfilled'?[r.value]:[]).sort((a,b)=>b.amountOut-a.amountOut)
  }
  const prices=(await quotes(USDC,true,10)).map(q=>q.amountOut/10)
  const suiPriceUsdc=(prices[Math.floor(prices.length/2)]+prices[Math.floor((prices.length-1)/2)])/2
  if(!(suiPriceUsdc>0 && Number.isFinite(suiPriceUsdc))) throw Error('No SUI reference')
  return {quotes,suiPriceUsdc}
}
