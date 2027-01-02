import { SUI_TOKEN, canonicalCoinTypeMatches } from '../../strategies/kucoin-sui-arb/tokens.ts';
import type { Swap } from './suiChecks.ts'
import {Transaction} from '@mysten/sui/transactions'
import type { TransactionArgument } from '@mysten/sui/transactions'
import {toBase64,fromBase64} from '@mysten/sui/utils'
import {fetchAftermathAddTradeTx} from '../../strategies/kucoin-sui-arb/clients.ts'
const CETUS_GLOBAL_CONFIG_ID='0xdaa46292632c3c4d8f31f23ea0f9b36a28ff3677e9684980e4438403a67a3d8f'
const CETUS_CLMM_V16_PACKAGE_ID='0x276cc3060ce52f746c711627dcc72fb859d75f0f31f6a0ed4cfe0ff32c7fdacd'
const CETUS_MAX_SQRT_PRICE_X64='79226673515401279992447579055'
export function normalizeSuiId(id: string): string {
  if (typeof id !== 'string' || !/^0x[0-9a-fA-F]{1,64}$/.test(id)) throw Error('invalid_sui_id')
  return '0x' + id.slice(2).toLowerCase().padStart(64, '0')
}
export function normalizeCoinType(coinType: string): string {
  const match = typeof coinType === 'string' && /^(0x[0-9a-fA-F]{1,64})((?:::[A-Za-z_][A-Za-z0-9_]*){2})$/.exec(coinType)
  if (!match) throw Error('invalid_coin_type')
  return normalizeSuiId(match[1]) + match[2]
}

function splitInputCoin(tx:Transaction, i:Swap, coins:string[], fromGas:boolean){
    if(!fromGas && !coins.length) return
    // The SDK can combine address funds and SUI objects in GasCoin. Referencing those objects again would collide.
    const source=fromGas ? tx.gas : tx.object(coins[0])
    if(!fromGas && coins.length>1) tx.mergeCoins(source,coins.slice(1).map(id=>tx.object(id)))
    return tx.splitCoins(source,[tx.pure.u64(i.amountRaw)])[0]
}

export function buildPtb(i:Swap, coins:string[]=[], poolId='',type='',fromGas=false){
    const tx=new Transaction()
    tx.setSender(i.owner)
    tx.setGasBudget(100000000)
    const input=[i.coinIn],output=[i.coinOut]
    const coin=splitInputCoin(tx,i,coins,fromGas)
    const balance=coin
        ? tx.moveCall({target:'0x2::coin::into_balance',typeArguments:input,arguments:[coin]})
        : tx.moveCall({target:'0x2::balance::redeem_funds',typeArguments:input,arguments:[tx.withdrawal({amount:i.amountRaw,type:i.coinIn})]})
    const out=i.kind==='swap'
        ? appendSwap(tx,i,poolId,type,balance,tx.pure.u64(i.amountRaw)).out
        : balance
    if(i.coinOut===SUI_TOKEN.coinType&&i.owner===i.recipient)
        tx.moveCall({target:'0x2::balance::send_funds',typeArguments:output,arguments:[out,tx.pure.address(i.owner)]})
    else tx.transferObjects([tx.moveCall({target:'0x2::coin::from_balance',typeArguments:output,arguments:[out]})],i.recipient)
    return tx
}

function appendSwap(tx: Transaction, i: Swap, poolId: string, type: string, balance: TransactionArgument, amount: TransactionArgument) {
    const input=[i.coinIn],output=[i.coinOut]
    const match=/^0x1eabed72c53feb3805120a081dc15963c204dc8d091542592abaf7a35689b2fb::pool::Pool<([^,]+),\s*([^>]+)>$/.exec(type)
    if(!match)throw Error('invalid_pool')
    const pair=match.slice(1).map(normalizeCoinType)
    const forward=pair[0]===normalizeCoinType(i.coinIn)
    if(pair[+!forward]!==normalizeCoinType(i.coinIn)||pair[+forward]!==normalizeCoinType(i.coinOut))throw Error('pool_identity')
    const pool=CETUS_CLMM_V16_PACKAGE_ID+'::pool::'
    const objects=[tx.object(CETUS_GLOBAL_CONFIG_ID),tx.object(poolId)]
    const [a,b,receipt]=tx.moveCall({target:pool+'flash_swap',typeArguments:pair,arguments:[...objects,
            tx.pure.bool(forward),tx.pure.bool(true),amount,tx.pure.u128(forward?4295048016n:CETUS_MAX_SQRT_PRICE_X64),tx.object('0x6')]})
    const out=forward?b:a
    tx.moveCall({target:'0x2::balance::destroy_zero',typeArguments:input,arguments:[forward?a:b]})
    const due=tx.moveCall({target:pool+'swap_pay_amount',typeArguments:pair,arguments:[receipt]})
    const pay=tx.moveCall({target:'0x2::balance::split',typeArguments:input,arguments:[balance,due]})
    const zero=tx.moveCall({target:'0x2::balance::zero',typeArguments:output})
    tx.moveCall({target:pool+'repay_flash_swap',typeArguments:pair,arguments:[...objects,...(forward?[pay,zero]:[zero,pay]),receipt]})
    tx.moveCall({target:'0x2::balance::send_funds',typeArguments:input,arguments:[balance,tx.pure.address(i.owner)]})
    const checked=tx.moveCall({target:'0x2::balance::split',typeArguments:output,arguments:[out,tx.pure.u64(i.minOutRaw)]})
    tx.moveCall({target:'0x2::balance::join',typeArguments:output,arguments:[out,checked]})
    return {out,forward}
}


function normalizeCoinArg(arg:unknown):TransactionArgument{
    const index=(v:unknown):v is number=>typeof v==='number'&&Number.isInteger(v)&&v>=0&&v<=65535
    if(arg&&typeof arg==='object'){
        const kind='$kind' in arg?arg.$kind:undefined
        if('Result' in arg&&(kind===undefined||kind==='Result')&&index(arg.Result))return {$kind:'Result',Result:arg.Result}
        if('NestedResult' in arg&&(kind===undefined||kind==='NestedResult')){
            const pair=arg.NestedResult
            if(Array.isArray(pair)&&pair.length===2&&index(pair[0])&&index(pair[1]))
                return {$kind:'NestedResult',NestedResult:[pair[0],pair[1]]}
        }
    }
    throw Error('invalid_aggregator_coin_out')
}

export function buildPrefixCoinInTx(i:Swap,coins:string[],fromGas=false):{tx:Transaction;coinInArg:TransactionArgument}{
    const tx=new Transaction()
    tx.setSender(i.owner)
    const coinInArg=splitInputCoin(tx,i,coins,fromGas) ?? tx.moveCall({target:'0x2::coin::redeem_funds',typeArguments:[i.coinIn],
        arguments:[tx.withdrawal({amount:i.amountRaw,type:i.coinIn})]})
    return {tx,coinInArg}
}

export function checkedBalance(tx:Transaction,i:Swap,out:TransactionArgument){
    const typeArguments=[i.coinOut]
    const bal=tx.moveCall({target:'0x2::coin::into_balance',typeArguments,arguments:[out]})
    const checked=tx.moveCall({target:'0x2::balance::split',typeArguments,arguments:[bal,tx.pure.u64(i.minOutRaw)]})
    tx.moveCall({target:'0x2::balance::join',typeArguments,arguments:[bal,checked]})
    return bal
}

export function appendMinOutAndDeliver(tx:Transaction,i:Swap,out:TransactionArgument){
    const bal=checkedBalance(tx,i,out)
    const typeArguments=[i.coinOut]
    if(canonicalCoinTypeMatches(i.coinOut,SUI_TOKEN.coinType)&&normalizeSuiId(i.owner)===normalizeSuiId(i.recipient)){
        tx.moveCall({target:'0x2::balance::send_funds',typeArguments,arguments:[bal,tx.pure.address(i.owner)]})
    }else{
        const coin=tx.moveCall({target:'0x2::coin::from_balance',typeArguments,arguments:[bal]})
        tx.transferObjects([coin],i.recipient)
    }
}

export type Route={coinOut?:{amount?:string}}
interface TradeParams {
    intent:Swap
    coins?:string[]
    fromGas?:boolean
    completeRoute:Route
    buildPrefixKind:(tx:Transaction)=>Promise<Uint8Array>
    addTrade?:typeof fetchAftermathAddTradeTx
}

export async function trade({intent,completeRoute,buildPrefixKind,addTrade=fetchAftermathAddTradeTx}:TradeParams,
    prefix:ReturnType<typeof buildPrefixCoinInTx>){
    const amount=completeRoute?.coinOut?.amount
    const quoted=typeof amount==='string'&&/^\d+n?$/.test(amount)?BigInt(amount.replace(/n$/,'')):0n
    if(quoted<=0n)throw Error('invalid_aggregator_quote')
    if(quoted<intent.minOutRaw)throw Error('slippage_exceeded')
    const slippage=Math.min(0.5,Math.max(0.0001,Number(quoted-intent.minOutRaw)/Number(quoted)+0.0005))
    const txKind=toBase64(await buildPrefixKind(prefix.tx))
    const updated=await addTrade({txKind,walletAddress:intent.owner,completeRoute,slippage,coinInId:prefix.coinInArg})
    const out=normalizeCoinArg(updated.coinOutId)
    const tx=Transaction.fromKind(fromBase64(updated.txKind))
    tx.setSender(intent.owner)
    tx.setGasBudget(100_000_000)
    return {tx,out}
}

export async function buildAggregatorSwapPtb(params:TradeParams):Promise<Transaction>{
    const {tx,out}=await trade(params,buildPrefixCoinInTx(params.intent,params.coins??[],params.fromGas))
    appendMinOutAndDeliver(tx,params.intent,out)
    return tx
}
