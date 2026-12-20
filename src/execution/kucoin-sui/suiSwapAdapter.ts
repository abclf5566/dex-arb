import { withRedactedErrors } from './kucoinPrivateClient.ts';
import { setTimeout as delay } from 'node:timers/promises';
import { SUI_TOKEN, canonicalCoinTypeMatches } from '../../strategies/kucoin-sui-arb/tokens.ts';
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
            let pool='',type=''
            if(i.kind==='swap'){
                pool=normalizeSuiId(i.poolId??(await fetchAftermathQuote(i.coinIn,i.coinOut,i.amountRaw)).poolId??'')
                type=(await client.getObject({objectId:pool})).object?.type??''
            }
            const bytes=await buildPtb(i,coins,pool,type).build({client})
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
export const simulatePtb = withRedactedErrors(async function simulatePtb(symbol:string,usd:number,slippage:number=50){
    const {owner,target}=guard({symbol,usd},{...defaults,maxSlippageBps:slippage},[])
    const amountRaw=BigInt(Math.floor(usd*1e9/await fetchKucoinMidPrice('SUI-USDT')))
    const coinIn=SUI_TOKEN.coinType,coinOut=target.coinType
    const quote=await fetchAftermathQuote(coinIn,coinOut,amountRaw)
    const minOutRaw=quote.coinOutRaw*BigInt(10000-slippage)/10000n
    if(!quote.poolId)throw Error("no_cetus_pool")
    const result=await executeSui({kind:'swap',owner,recipient:owner,coinIn,coinOut,amountRaw,minOutRaw,poolId:quote.poolId,protocols:quote.protocols,funding:'addressBalance'},createSuiAdapter(),false)
    return {state:'simulated',symbol,usd,owner,coinIn,coinOut,amountRaw,minOutRaw,poolId:quote.poolId,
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

export function verifyEffects(intent: Swap, e: Effects) {
    const gas = e.gasEffects?.netRaw;
    if (!e.success || typeof gas !== 'bigint') throw Error('invalid effects');
    const owner = normalizeSuiId(intent.owner), recipient = normalizeSuiId(intent.recipient);
    const delta = (address: string, type: string) => e.balanceChanges
        .filter(x => normalizeSuiId(x.owner) === address && canonicalCoinTypeMatches(x.coinType, type))
        .reduce((n, x) => n + x.amount, 0n);
    const isInSui = canonicalCoinTypeMatches(intent.coinIn, SUI_TOKEN.coinType);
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
    if (output < intent.minOutRaw) throw Error('invalid effects');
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
    const {owner,target}=guard({symbol,usd},{...defaults,maxSlippageBps:slippage},[]);
    const sui=SUI_TOKEN.coinType, token=target.coinType;
    const amountRaw=BigInt(Math.floor(usd*1e9/await fetchKucoinMidPrice('SUI-USDT')));
    const minimum=(quoted:bigint)=>quoted*BigInt(10000-slippage)/10000n;
    const q1=await fetchAftermathQuote(sui,token,amountRaw);
    const min1=minimum(q1.coinOutRaw);
    if (!q1.poolId || min1<=0n) throw Error('no_cetus_pool');
    const q2=await fetchAftermathQuote(token,sui,min1);
    const min2=minimum(q2.coinOutRaw);
    if (min2<=0n) throw Error('quote');
    const client=new SuiGraphQLClient({network:'mainnet',url:'https://graphql.mainnet.sui.io/graphql'});
    const poolId=normalizeSuiId(q1.poolId);
    const poolType=(await client.getObject({objectId:poolId})).object?.type??'';
    const tx=new Transaction();
    tx.setSender(owner);
    tx.setGasBudget(100000000);
    const first:Swap={kind:'swap',owner,recipient:owner,coinIn:sui,coinOut:token,amountRaw,
        minOutRaw:min1,protocols:q1.protocols,funding:'addressBalance'};
    const funds=tx.moveCall({target:'0x2::balance::redeem_funds',typeArguments:[sui],
        arguments:[tx.withdrawal({amount:amountRaw,type:sui})]});
    const one=appendSwap(tx,first,poolId,poolType,funds,tx.pure.u64(amountRaw));
    const coin=tx.moveCall({target:'0x2::coin::from_balance',typeArguments:[token],arguments:[one.out]});
    const value=tx.moveCall({target:'0x2::coin::value',typeArguments:[token],arguments:[coin]});
    const balance=tx.moveCall({target:'0x2::coin::into_balance',typeArguments:[token],arguments:[coin]});
    const two=appendSwap(tx,{...first,coinIn:token,coinOut:sui,amountRaw:min1,minOutRaw:min2},poolId,poolType,balance,value);
    tx.moveCall({target:'0x2::balance::send_funds',typeArguments:[sui],arguments:[two.out,tx.pure.address(owner)]});
    const transaction=await tx.build({client});
    const effects=parseEffects(await client.simulateTransaction({transaction,include:{effects:true,balanceChanges:true}}));
    if (!effects.success) throw Error('simulation_failed');
    return {state:'simulated',mode:'roundtrip',symbol,usd,owner,poolId,poolType,
        leg1:{direction:'SUI->'+symbol,a2b:one.forward,amountInRaw:amountRaw,quotedOutRaw:q1.coinOutRaw,minOutRaw:min1},
        leg2:{direction:symbol+'->SUI',a2b:two.forward,quotedOutRaw:q2.coinOutRaw,minOutRaw:min2},
        simulation:{...effects,gasMist:effects.gasEffects.netRaw}};
});
