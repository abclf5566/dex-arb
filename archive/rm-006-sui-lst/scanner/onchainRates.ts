import { SuiGraphQLClient } from '@mysten/sui/graphql'
import { Transaction } from '@mysten/sui/transactions'
import { HASUI, AFSUI, VSUI } from './tokens.ts'
import type { OnChainLstRate } from './types.ts'

function field(obj:unknown,path:string):unknown {
  return path.split('.').reduce<unknown>((v,k)=> (v as Record<string,unknown>)?.[k],obj)
}
function uint(value:unknown){
  if(typeof value!=='string' && typeof value!=='number' || !/^\d+$/.test(String(value)) ||
    !Number.isFinite(Number(value))) throw Error('Invalid unsigned field')
  return Number(value)
}
function uintBigInt(value:unknown):bigint {
  if((typeof value!=='string' && typeof value!=='number' && typeof value!=='bigint') ||
    (typeof value==='number' && !Number.isSafeInteger(value)) || !/^\d+$/.test(String(value)))
    throw Error('Invalid unsigned integer')
  return BigInt(value)
}

export function computeAfsuiEffectiveEpochFeeBps(totalFeeRaw: bigint, totalRewardsAmount: bigint, totalSuiAmount: bigint): number {
  const scale=10n**18n
  if(totalSuiAmount<=0n || totalRewardsAmount<0n || totalRewardsAmount>totalSuiAmount ||
    totalFeeRaw<0n || totalFeeRaw>scale) throw Error('Invalid Aftermath fee inputs')
  // Keep the reward share and fee product exact until conversion to fractional bps.
  const bps=Number(totalRewardsAmount*totalFeeRaw*10000n/totalSuiAmount)/1e18
  if(!Number.isFinite(bps) || bps<0 || bps>=10000) throw Error('Invalid Aftermath fee')
  return bps
}

function rate(exchangeRate:number, instant:number, epoch:number, feeModel:string):OnChainLstRate {
  if(!Number.isFinite(exchangeRate)||exchangeRate<1||exchangeRate>2||!(instant>=0&&instant<10000)||
    !(epoch>=0&&epoch<10000))
    throw Error('Invalid rate or fee')
  return {exchangeRate,instantUnstakeFeeBps:instant,epochUnstakeFeeBps:epoch,feeModel}
}
export function parseHaedalState(state:unknown,view:number){
  if(field(state,'pause_unstake')!==false) throw Error('Unstake unavailable')
  return rate(view,uint(field(state,'config.service_fee'))/100,0,'haedal_zero_epoch')
}
export function parseVoloState(state:unknown,view:number){
  if(field(state,'manage.paused')!==false) throw Error('Pool unavailable')
  const fee=uint(field(state,'fee_config.unstake_fee_bps'))
  return rate(view,fee,fee,'volo_flat')
}
export function parseAftermathState(state:unknown,safe:unknown,view:number){
  const amount=uintBigInt(field(state,'total_sui_amount'))
  const rewards=uintBigInt(field(state,'total_rewards_amount'))
  const fee=uintBigInt(field(state,'protocol_config.default_unstake_protocol_fee.total_fee'))
  const epoch=computeAfsuiEffectiveEpochFeeBps(fee,rewards,amount)
  const supply=uint(field(safe,'obj.total_supply.value'))
  if(!amount||!supply||Math.abs(view/(Number(amount)/supply)-1)>.005000000000001)
    throw Error('Vault rate mismatch')
  return rate(view,uint(field(state,'protocol_config.atomic_unstake_protocol_fee.min_fee'))/1e14,epoch,'aftermath_rewards')
}
export function decodeLittleEndianUint(bytes:Uint8Array){
  if(bytes.length!==8 && bytes.length!==16) throw Error('Invalid integer width')
  return bytes.reduceRight((n,b)=>n*256n+BigInt(b),0n)
}

const client=new SuiGraphQLClient({network:'mainnet',url:'https://graphql.mainnet.sui.io/graphql'})
async function view(target:string,ids:string[],scale:number){
  const transaction=new Transaction()
  transaction.setSender('0x1')
  transaction.moveCall({target,arguments:ids.map(id=>transaction.object(id))})
  const result=await client.simulateTransaction({transaction,checksEnabled:false,include:{commandResults:true}})
  const bytes=result.commandResults[0]?.returnValues[0]?.bcs
  if(!result.Transaction || bytes?.length!==(scale===1e18?16:8)) throw Error('View failed')
  return Number(decodeLittleEndianUint(bytes))/scale
}
export async function fetchRates(){
  const h=HASUI.stakingObjects,a=AFSUI.stakingObjects,v=VSUI.stakingObjects
  const object=(id:string)=>'object(address:"'+id+'"){asMoveObject{contents{json}}}'
  const query=`{
    epoch { epochId referenceGasPrice }
    ha: ${object(h.stakingObjectId)}
    safe: ${object(a.safeObjectId)}
    volo: ${object(v.stakePoolObjectId)}
    vault: object(address:"${a.vaultObjectId}"){
      dynamicFields(first:50){nodes{name{json} value{... on MoveValue{type{repr} json} ... on MoveObject{contents{type{repr} json}}}}}
    }
  }`
  type Obj={asMoveObject:{contents:{json:unknown}}}
  type FieldData={type:{repr:string},json:unknown}
  type Data={epoch:{epochId:number,referenceGasPrice:string},ha:Obj,safe:Obj,volo:Obj,
    vault:{dynamicFields:{nodes:{name:{json:unknown},value:FieldData|{contents:FieldData|null}|null}[]}}}
  const {data,errors}=await client.query<Data>({query})
  if(errors?.length||!data) throw Error('Missing GraphQL state')
  const epoch={epochId:uint(data.epoch.epochId),referenceGasPrice:uint(data.epoch.referenceGasPrice)}
  if(!epoch.referenceGasPrice) throw Error('Invalid gas price')
  const state=data.vault.dynamicFields.nodes
    .filter(n=>n.name.json==="0"||n.name.json===0)
    .map(({value})=>value&&"contents" in value ? value.contents : value)
    .find(field=>field?.type?.repr.endsWith("::StakedSuiVaultStateV1"))?.json
  const [ha,af,vo]=await Promise.all([
    view(h.packageId+'::staking::get_exchange_rate',[h.stakingObjectId],1e6),
    view(a.packageId+'::staked_sui_vault::afsui_to_sui_exchange_rate',[a.vaultObjectId,a.safeObjectId],1e18),
    view(v.packageId+'::stake_pool::get_ratio_reverse',[v.stakePoolObjectId,v.metadataObjectId],1e9)
  ])
  return {epoch,rates:new Map([
    [HASUI.coinType,parseHaedalState(data.ha.asMoveObject.contents.json,ha)],
    [AFSUI.coinType,parseAftermathState(state,data.safe.asMoveObject.contents.json,af)],
    [VSUI.coinType,parseVoloState(data.volo.asMoveObject.contents.json,vo)]
  ])}
}
