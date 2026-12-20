import { withRedactedErrors } from './kucoinPrivateClient.ts';
import { setTimeout as delay } from 'node:timers/promises';
import { KUCOIN_SUI_TARGETS, SUI_TOKEN, canonicalCoinTypeMatches } from '../../strategies/kucoin-sui-arb/tokens.ts';
import type { Swap, SuiAdapter, Effects } from './types.ts';

export const readBalance = withRedactedErrors(async function readBalance(address: string, type: string) {
    const res = await fetch('https://graphql.mainnet.sui.io/graphql', {
        method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({
            query: 'query($address:SuiAddress!,$type:String!){address(address:$address){balance(type:$type){totalBalance}}}', variables: { address, type }
        }), signal: AbortSignal.timeout(10000)
    });
    const json = await res.json();
    const value = json.data?.address?.balance?.totalBalance;
    if (!res.ok || json.errors || typeof value !== 'string' || !/^\d+$/.test(value))
        throw Error('balance unavailable');
    return BigInt(value);
});

export const pollReceipt = withRedactedErrors(async function pollReceipt(read: () => Promise<bigint>, baseline: bigint, minExpectedRaw: bigint, timeout: number = 600000, interval: number = 3000) {
    const end = Date.now() + timeout;
    do {
        const delta = await read() - baseline;
        if (delta >= minExpectedRaw)
            return delta;
        await delay(interval);
    } while (Date.now() < end);
    throw Error('receipt timeout');
});

export const executeSui = withRedactedErrors(async function executeSui(intent: Swap, adapter: SuiAdapter, live: boolean) {
    if (intent.minOutRaw <= 0n || intent.amountRaw <= 0n || intent.funding !== 'addressBalance')
        throw Error('invalid intent');
    const tx = await adapter.build({ ...intent });
    if (tx.onChainMinOutRaw !== intent.minOutRaw || tx.funding !== intent.funding || !tx.bytes.length)
        throw Error('unsafe transaction');
    const bytes = Uint8Array.from(tx.bytes);
    const simulated = verifyEffects(intent, await adapter.simulateTransaction(bytes.slice()));
    if (live !== true)
        return simulated;
    const result = verifyEffects(intent, await adapter.signAndExecute(bytes));
    if (!result.digest)
        throw Error('missing digest');
    return result;
});

import {Transaction} from '@mysten/sui/transactions'
import {SuiGraphQLClient} from '@mysten/sui/graphql'
import {CETUS_GLOBAL_CONFIG_ID,CETUS_CLMM_V16_PACKAGE_ID,CETUS_MAX_SQRT_PRICE_X64,normalizeCoinType,normalizeSuiId} from '../sui/afsuiAtomicPtb.ts'
import {loadWalletsConfig,loadSuiKeypairFromEnv,verifyWalletAddressMatch} from '../sui/walletKey.ts'
import {loadPolicy,guard,DEFAULT_KUCOIN_SUI_EXEC_CONFIG as defaults} from './riskGuard.ts'
import {fetchAftermathQuote,fetchKucoinMidPrice} from '../../strategies/kucoin-sui-arb/clients.ts'

export function buildPtb(i:Swap, coins:string[]=[], poolId='',type=''){
    const tx=new Transaction()
    tx.setSender(i.owner)
    tx.setGasBudget(100000000)
    const input=[i.coinIn],output=[i.coinOut]
    const balance=coins.length?(()=>{
        const [first,...rest]=coins.map(id=>tx.object(id))
        if(rest.length)tx.mergeCoins(first,rest)
        const [coin]=tx.splitCoins(first,[tx.pure.u64(i.amountRaw)])
        return tx.moveCall({target:'0x2::coin::into_balance',typeArguments:input,arguments:[coin]})
    })():tx.moveCall({target:'0x2::balance::redeem_funds',typeArguments:input,arguments:[tx.withdrawal({amount:i.amountRaw,type:i.coinIn})]})
    const out=i.kind==='swap'
        ? appendSwap(tx,i,poolId,type,balance,tx.pure.u64(i.amountRaw)).out
        : balance
    if(i.coinOut===SUI_TOKEN.coinType&&i.owner===i.recipient)
        tx.moveCall({target:'0x2::balance::send_funds',typeArguments:output,arguments:[out,tx.pure.address(i.owner)]})
    else tx.transferObjects([tx.moveCall({target:'0x2::coin::from_balance',typeArguments:output,arguments:[out]})],i.recipient)
    return tx
}

type Change={address?:string;owner?:string|{AddressOwner:string};coinType:string;amount:string}
type ResultTx={digest?:string;status?:{success:boolean};effects?:{gasUsed?:{computationCost:string;storageCost:string;storageRebate:string}};balanceChanges?:Change[]}
export function parseEffects(r:{$kind:string;Transaction?:ResultTx;FailedTransaction?:ResultTx}):Effects{
    const tx=r.Transaction??r.FailedTransaction
    const g=tx?.effects?.gasUsed
    if(!g||!tx?.balanceChanges)throw Error('incomplete_effects')
    const net=BigInt(g.computationCost)+BigInt(g.storageCost)-BigInt(g.storageRebate)
    return {success:r.$kind==='Transaction'&&tx.status?.success===true,digest:tx.digest,gasEffects:{computationCost:BigInt(g.computationCost),storageCost:BigInt(g.storageCost),storageRebate:BigInt(g.storageRebate),netRaw:net},
        balanceChanges:tx.balanceChanges.map(x=>({owner:normalizeSuiId(x.address??(typeof x.owner==='string'?x.owner:x.owner?.AddressOwner)??''),coinType:normalizeCoinType(x.coinType),amount:BigInt(x.amount)}))}
}

export function createSuiAdapter(live=false):SuiAdapter{
    const client=new SuiGraphQLClient({network:'mainnet',url:'https://graphql.mainnet.sui.io/graphql'})
    const include={effects:true,balanceChanges:true} as const
    return {
        async build(i){
            const options={owner:i.owner,coinType:i.coinIn}
            const coins:string[]=[]
            if(i.coinIn!==SUI_TOKEN.coinType){
                const address=await client.getBalance(options).then(x=>BigInt(x.balance.addressBalance)).catch(async()=>{
                    if(await readBalance(i.owner,i.coinIn)<i.amountRaw)throw Error("insufficient_balance")
                    return 0n
                })
                if(address<i.amountRaw){
                    let sum=0n,cursor:string|null=null
                    while(sum<i.amountRaw){
                        const page=await client.listCoins({...options,cursor})
                        for(const coin of page.objects){
                            coins.push(coin.objectId)
                            sum+=BigInt(coin.balance)
                            if(sum>=i.amountRaw)break
                        }
                        if(!page.hasNextPage)break
                        cursor=page.cursor
                    }
                    if(sum<i.amountRaw)throw Error('insufficient_coins')
                }
            }
            let tx:Transaction
            if(i.kind==='transfer')tx=buildPtb(i,coins)
            else {
                const route=i.completeRoute as Route|undefined
                const completeRoute=route?.coinOut?.amount?route:(await fetchAftermathQuote(i.coinIn,i.coinOut,i.amountRaw)).completeRoute as Route
                tx=await buildAggregatorSwapPtb({intent:i,coins,completeRoute,buildPrefixKind:t=>t.build({client,onlyTransactionKind:true})})
            }
            const bytes=await tx.build({client})
            return {bytes,onChainMinOutRaw:i.minOutRaw,funding:i.funding}
        },
        async simulateTransaction(transaction){return parseEffects(await client.simulateTransaction({transaction,include}))},
        async signAndExecute(transaction){
            try{
                if(!live||!loadPolicy().enabled)throw Error()
                const wallet=loadWalletsConfig().wallets.find(x=>x.walletId==='sui-test-01')
                if(!wallet||!verifyWalletAddressMatch(wallet).ok)throw Error()
                const {signature}=await loadSuiKeypairFromEnv(wallet).signTransaction(transaction)
                return parseEffects(await client.executeTransaction({transaction,signatures:[signature],include}))
            }catch{throw Error('sui_execution_failed')}
        }
    }
}
export const simulatePtb = withRedactedErrors(async function simulatePtb(symbol:string,usd:number,slippage:number=50,options?:{atomicDepositPtb?:boolean;recipient?:string}){
    const {owner,target}=guard({symbol,usd,target:await resolveTarget(symbol)},{...defaults,maxSlippageBps:slippage},[])
    const amountRaw=BigInt(Math.floor(usd*1e9/await fetchKucoinMidPrice('SUI-USDT')))
    const coinIn=SUI_TOKEN.coinType,coinOut=target.coinType
    const quote=await fetchAftermathQuote(coinIn,coinOut,amountRaw)
    const minOutRaw=quote.coinOutRaw*BigInt(10000-slippage)/10000n
    if(!quote.completeRoute||quote.coinOutRaw<=0n||!quote.protocols.length)throw Error('invalid_aggregator_quote')
    const recipient=options?.atomicDepositPtb?assertValidLiveDepositAddress(options.recipient??'0x'+'0'.repeat(60)+'dead',owner):owner
    const result=await executeSui({kind:'swap',owner,recipient,completeRoute:quote.completeRoute,coinIn,coinOut,amountRaw,minOutRaw,poolId:quote.poolId,protocols:quote.protocols,funding:'addressBalance'},createSuiAdapter(),false)
    return {state:'simulated',...(options?.atomicDepositPtb?{mode:'atomic-swap-transfer',recipient}:{}),protocols:quote.protocols,symbol,usd,owner,coinIn,coinOut,amountRaw,minOutRaw,poolId:quote.poolId,
        simulation:{success:true,digest:result.digest,gasEffects:result.gasEffects,balanceChanges:result.balanceChanges,
            funding:"addressBalance",protocols:quote.protocols,outputRaw:result.output,gasMist:result.gas,quotedOutRaw:quote.coinOutRaw,slippageBps:slippage}}
});


import type { TransactionArgument } from '@mysten/sui/transactions'

function appendSwap(tx: Transaction, i: Swap, poolId: string, type: string, balance: TransactionArgument, amount: TransactionArgument) {
    const input=[i.coinIn],output=[i.coinOut]
    const match=/^0x1eabed72c53feb3805120a081dc15963c204dc8d091542592abaf7a35689b2fb::pool::Pool<([^,]+),\s*([^>]+)>$/.exec(type)
    if(!match)throw Error('invalid_pool')
    const pair=match.slice(1).map(normalizeCoinType)
    const forward=pair[0]===normalizeCoinType(i.coinIn)
    if(pair[+!forward]!==normalizeCoinType(i.coinIn)||pair[+forward]!==normalizeCoinType(i.coinOut))throw Error('pool_identity')
    const pool=CETUS_CLMM_V16_PACKAGE_ID+'::pool::'
    const objects=[tx.object(CETUS_GLOBAL_CONFIG_ID),tx.object(poolId)]
    const [a,b,receipt]=tx.moveCall({target:pool+'flash_swap',typeArguments:pair,arguments:[...objects,tx.pure.bool(forward),tx.pure.bool(true),amount,tx.pure.u128(forward?4295048016n:CETUS_MAX_SQRT_PRICE_X64),tx.object('0x6')]})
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

export const MAX_GAS_MIST = 100_000_000n;
const aftermathFeeReceiver = normalizeSuiId('0x1fb0c0a6790860fc83c8f26f6fa089868ad94de9468348f98dfb4cdf89a53777');

export function verifyEffects(intent: Swap, e: Effects) {
    const gas = e.gasEffects?.netRaw;
    if (!e.success || typeof gas !== 'bigint' || gas > MAX_GAS_MIST || gas < -MAX_GAS_MIST) throw Error('invalid effects');
    const owner = normalizeSuiId(intent.owner), recipient = normalizeSuiId(intent.recipient);
    const balances = new Map<string, Map<string, bigint>>();
    for (const change of e.balanceChanges) {
        const address = normalizeSuiId(change.owner);
        const coin = normalizeCoinType(change.coinType);
        const coins = balances.get(address) ?? new Map<string, bigint>();
        coins.set(coin, (coins.get(coin) ?? 0n) + change.amount);
        balances.set(address, coins);
    }
    const delta = (address: string, type: string) => balances.get(address)?.get(normalizeCoinType(type)) ?? 0n;
    const isInSui = canonicalCoinTypeMatches(intent.coinIn, SUI_TOKEN.coinType);
    if (!isInSui && !canonicalCoinTypeMatches(intent.coinOut, SUI_TOKEN.coinType)) {
        const ownerSui = delta(owner, SUI_TOKEN.coinType);
        if (ownerSui < -MAX_GAS_MIST || ownerSui !== -gas) throw Error('invalid effects');
    }
    if (delta(owner, intent.coinIn) !== -intent.amountRaw - (isInSui ? gas : 0n))
        throw Error('invalid effects');
    let output = delta(recipient, intent.coinOut);
    if (intent.kind === 'transfer') {
        if (owner === recipient || !canonicalCoinTypeMatches(intent.coinIn, intent.coinOut)
            || output !== intent.amountRaw || (!isInSui && delta(owner, SUI_TOKEN.coinType) !== -gas))
            throw Error('invalid effects');
    } else if (owner === recipient && canonicalCoinTypeMatches(intent.coinOut, SUI_TOKEN.coinType)) {
        output += gas;
    }
    if(intent.kind==='swap'&&owner!==recipient){
        const sui=canonicalCoinTypeMatches(intent.coinOut,SUI_TOKEN.coinType)
        if((!sui||!isInSui)&&delta(owner,intent.coinOut)!==(sui?-gas:0n))throw Error('invalid effects')
    }
    if (output < intent.minOutRaw) throw Error('invalid effects');

    // The minimum check above makes output the larger fee basis.
    for (const [address, coins] of balances) {
        for (const [coin, amount] of coins) {
            const isOutput = canonicalCoinTypeMatches(coin, intent.coinOut);
            const isSui = canonicalCoinTypeMatches(coin, SUI_TOKEN.coinType);
            if (address === owner) {
                if (amount < 0n && !isOutput && !isSui && !canonicalCoinTypeMatches(coin, intent.coinIn))
                    throw Error('invalid effects');
            } else if (amount > 0n) {
                if (address === recipient) {
                    if (!isOutput) throw Error('invalid effects');
                    continue;
                }
                const basis = isSui && isInSui ? intent.amountRaw : output;
                if (address !== aftermathFeeReceiver || !(isOutput || (isSui && isInSui)) || amount * 500n > basis)
                    throw Error('invalid effects');
            }
        }
    }
    return { output, gas, digest: e.digest, gasEffects: e.gasEffects, balanceChanges: e.balanceChanges };
}

export const simulateTransferPtb = withRedactedErrors(async function simulateTransferPtb(usd: number = 1, recipient: string = '0x000000000000000000000000000000000000000000000000000000000000dead') {
    const {owner} = loadPolicy();
    if (!Number.isFinite(usd) || usd <= 0) throw Error('invalid_limits');
    recipient = normalizeSuiId(recipient);
    if (recipient === owner) throw Error('destination');
    const coinType = SUI_TOKEN.coinType;
    const amountRaw = BigInt(Math.floor(usd * 1e9 / await fetchKucoinMidPrice('SUI-USDT')));
    const result = await executeSui({kind:'transfer', owner, recipient, coinIn:coinType, coinOut:coinType,
        amountRaw, minOutRaw:amountRaw, protocols:[], funding:'addressBalance'}, createSuiAdapter(false), false);
    return {state:'simulated', mode:'transfer', owner, recipient, coinType, amountRaw,
        simulation:{success:true, digest:result.digest, gasEffects:result.gasEffects, balanceChanges:result.balanceChanges,
            outputRaw:result.output, gasMist:result.gas, verified:true}};
});

export const simulateRoundTripPtb = withRedactedErrors(async function simulateRoundTripPtb(symbol:string, usd:number, slippage:number=50) {
    const {owner,target}=guard({symbol,usd,target:await resolveTarget(symbol)},{...defaults,maxSlippageBps:slippage},[]);
    const sui=SUI_TOKEN.coinType, token=target.coinType;
    const amountRaw=BigInt(Math.floor(usd*1e9/await fetchKucoinMidPrice('SUI-USDT')));
    const minimum=(quoted:bigint)=>quoted*BigInt(10000-slippage)/10000n;
    const q1=await fetchAftermathQuote(sui,token,amountRaw);
    const min1=minimum(q1.coinOutRaw);
    if(!q1.completeRoute||!q1.protocols.length||min1<=0n)throw Error('invalid_aggregator_quote')
    const q2=await fetchAftermathQuote(token,sui,min1);
    const min2=minimum(q2.coinOutRaw);
    if (!q2.completeRoute||!q2.protocols.length||min2<=0n) throw Error('quote');
    const client=new SuiGraphQLClient({network:'mainnet',url:'https://graphql.mainnet.sui.io/graphql'});
    const first:Swap={kind:'swap',owner,recipient:owner,coinIn:sui,coinOut:token,amountRaw,
        minOutRaw:min1,protocols:q1.protocols,funding:'addressBalance'};
    const buildPrefixKind=(t:Transaction)=>t.build({client,onlyTransactionKind:true})
    const one=await trade({intent:first,completeRoute:q1.completeRoute as Route,buildPrefixKind},buildPrefixCoinInTx(first,[]))
    const bal=checkedBalance(one.tx,first,one.out)
    const coinInArg=one.tx.moveCall({target:'0x2::coin::from_balance',typeArguments:[token],arguments:[bal]})
    const second={...first,coinIn:token,coinOut:sui,amountRaw:min1,minOutRaw:min2,protocols:q2.protocols}
    const {tx,out}=await trade({intent:second,completeRoute:q2.completeRoute as Route,buildPrefixKind},{tx:one.tx,coinInArg})
    appendMinOutAndDeliver(tx,second,out)
    const transaction=await tx.build({client});
    const effects=parseEffects(await client.simulateTransaction({transaction,include:{effects:true,balanceChanges:true}}));
    if (!effects.success) throw Error('simulation_failed');
    return {state:'simulated',mode:'roundtrip',symbol,usd,owner,
        leg1:{direction:'SUI->'+symbol,protocols:q1.protocols,amountInRaw:amountRaw,quotedOutRaw:q1.coinOutRaw,minOutRaw:min1},
        leg2:{direction:symbol+'->SUI',protocols:q2.protocols,quotedOutRaw:q2.coinOutRaw,minOutRaw:min2},
        simulation:{...effects,gasMist:effects.gasEffects.netRaw}};
});

import {toBase64,fromBase64} from '@mysten/sui/utils'
import {fetchAftermathAddTradeTx} from '../../strategies/kucoin-sui-arb/clients.ts'
import {discoverKucoinSuiTargets} from './discovery.ts'
import {assertValidLiveDepositAddress} from './riskGuard.ts'

async function resolveTarget(symbol:string){
    return KUCOIN_SUI_TARGETS.find(t=>t.symbol===symbol)??(await discoverKucoinSuiTargets({symbols:[symbol]}))[0]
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

function buildPrefixCoinInTx(i:Swap,coins:string[]):{tx:Transaction;coinInArg:TransactionArgument}{
    const tx=new Transaction()
    tx.setSender(i.owner)
    if(coins.length){
        const first=tx.object(coins[0])
        if(coins.length>1)tx.mergeCoins(first,coins.slice(1).map(id=>tx.object(id)))
        const [coinInArg]=tx.splitCoins(first,[tx.pure.u64(i.amountRaw)])
        return {tx,coinInArg}
    }
    const coinInArg=tx.moveCall({target:'0x2::coin::redeem_funds',typeArguments:[i.coinIn],
        arguments:[tx.withdrawal({amount:i.amountRaw,type:i.coinIn})]})
    return {tx,coinInArg}
}

function checkedBalance(tx:Transaction,i:Swap,out:TransactionArgument){
    const typeArguments=[i.coinOut]
    const bal=tx.moveCall({target:'0x2::coin::into_balance',typeArguments,arguments:[out]})
    const checked=tx.moveCall({target:'0x2::balance::split',typeArguments,arguments:[bal,tx.pure.u64(i.minOutRaw)]})
    tx.moveCall({target:'0x2::balance::join',typeArguments,arguments:[bal,checked]})
    return bal
}

function appendMinOutAndDeliver(tx:Transaction,i:Swap,out:TransactionArgument){
    const bal=checkedBalance(tx,i,out)
    const typeArguments=[i.coinOut]
    if(canonicalCoinTypeMatches(i.coinOut,SUI_TOKEN.coinType)&&normalizeSuiId(i.owner)===normalizeSuiId(i.recipient)){
        tx.moveCall({target:'0x2::balance::send_funds',typeArguments,arguments:[bal,tx.pure.address(i.owner)]})
    }else{
        const coin=tx.moveCall({target:'0x2::coin::from_balance',typeArguments,arguments:[bal]})
        tx.transferObjects([coin],i.recipient)
    }
}

type Route={coinOut?:{amount?:string}}
interface TradeParams {
    intent:Swap
    coins?:string[]
    completeRoute:Route
    buildPrefixKind:(tx:Transaction)=>Promise<Uint8Array>
    addTrade?:typeof fetchAftermathAddTradeTx
}

async function trade({intent,completeRoute,buildPrefixKind,addTrade=fetchAftermathAddTradeTx}:TradeParams,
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
    const {tx,out}=await trade(params,buildPrefixCoinInTx(params.intent,params.coins??[]))
    appendMinOutAndDeliver(tx,params.intent,out)
    return tx
}
