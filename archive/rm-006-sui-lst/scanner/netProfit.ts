import type { LstEvaluation } from './types.ts'

interface Input {
  amountSuiIn:number
  lstOut:number
  exchangeRate:number
  epochUnstakeFeeBps:number
  exitFeeBps:number
  reversionBufferBps?:number
  bestSellQuoteSui?:number
  buyGasSui?:number
  sellGasSui?:number
  unstakeGasSui?:number
  claimGasSui?:number
  epochDurationHours?:number
}
export function evaluateLstDiscountOpportunity(input:Input):LstEvaluation {
  const {amountSuiIn, lstOut, exchangeRate, epochUnstakeFeeBps, exitFeeBps,
    reversionBufferBps=2, buyGasSui=.005, sellGasSui=.005, unstakeGasSui=.005,
    claimGasSui=.003, epochDurationHours=24, bestSellQuoteSui}=input
  for(const [key,value] of Object.entries(input)){
    if(value!==undefined && (!Number.isFinite(value)||value<0||(key.endsWith('Bps') && value>=10000)))
      throw Error('Invalid '+key)
  }
  if(!(amountSuiIn>0 && lstOut>0 && exchangeRate>=1 && exchangeRate<=2 && epochDurationHours>0 &&
    epochUnstakeFeeBps>=0 && exitFeeBps>=0 && exitFeeBps+reversionBufferBps<10000) ||
    (bestSellQuoteSui!==undefined && !(bestSellQuoteSui>0))) throw Error('Invalid trade')
  function path(proceeds:number,totalGasSui:number){
    const netProfitSui=proceeds-totalGasSui-amountSuiIn
    return {totalGasSui,netProfitSui,netProfitBps:netProfitSui/amountSuiIn*10000}
  }
  const effectiveBuyPriceSui=amountSuiIn/lstOut
  const grossRedeemedSui=lstOut*exchangeRate
  const protocolFeeSui=grossRedeemedSui*epochUnstakeFeeBps/10000
  const epoch=path(grossRedeemedSui-protocolFeeSui,buyGasSui+unstakeGasSui+claimGasSui)
  const expectedExitSui=grossRedeemedSui*(1-(exitFeeBps+reversionBufferBps)/10000)
  const gas=buyGasSui+sellGasSui
  const result={
    effectiveBuyPriceSui, discountBps:(exchangeRate-effectiveBuyPriceSui)/exchangeRate*10000,
    protocolEpochUnstake:{...epoch,grossRedeemedSui,protocolFeeSui,
      annualizedAprPct:epoch.netProfitSui/amountSuiIn*8760/epochDurationHours*100},
    secondaryReversion:{...path(expectedExitSui,gas),expectedExitSui},
    immediateRoundTrip:bestSellQuoteSui===undefined?undefined:path(bestSellQuoteSui,gas)
  }
  for(const item of Object.values(result)){
    if(item!==undefined && !(typeof item==='number'?[item]:Object.values(item)).every(Number.isFinite))
      throw Error('Calculation overflow')
  }
  return result
}
