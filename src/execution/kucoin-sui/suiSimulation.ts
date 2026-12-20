import { withRedactedErrors } from './kucoinPrivateClient.ts';
import { KUCOIN_SUI_TARGETS, SUI_TOKEN } from '../../strategies/kucoin-sui-arb/tokens.ts';
import type { Swap } from './types.ts';
import {Transaction} from '@mysten/sui/transactions'
import {SuiGraphQLClient} from '@mysten/sui/graphql'
import {loadPolicy,guard,DEFAULT_KUCOIN_SUI_EXEC_CONFIG as defaults} from './riskGuard.ts'
import {fetchAftermathQuote,fetchKucoinMidPrice} from '../../strategies/kucoin-sui-arb/clients.ts'
import {discoverKucoinSuiTargets} from './discovery.ts'
import {assertValidLiveDepositAddress} from './riskGuard.ts'
import { parseEffects, executeSui, createSuiAdapter } from './suiSwapAdapter.ts'
import { normalizeSuiId, trade, type Route, checkedBalance, buildPrefixCoinInTx, appendMinOutAndDeliver } from './suiPtbBuilder.ts'
export const simulatePtb = withRedactedErrors(async function simulatePtb(symbol:string,usd:number,slippage:number=50,
            options?:{atomicDepositPtb?:boolean;recipient?:string}){
    const {owner,target}=guard({symbol,usd,target:await resolveTarget(symbol)},{...defaults,maxSlippageBps:slippage},[])
    const amountRaw=BigInt(Math.floor(usd*1e9/await fetchKucoinMidPrice('SUI-USDT')))
    const coinIn=SUI_TOKEN.coinType,coinOut=target.coinType
    const quote=await fetchAftermathQuote(coinIn,coinOut,amountRaw)
    const minOutRaw=quote.coinOutRaw*BigInt(10000-slippage)/10000n
    if(!quote.completeRoute||quote.coinOutRaw<=0n||!quote.protocols.length)throw Error('invalid_aggregator_quote')
    const recipient=options?.atomicDepositPtb?assertValidLiveDepositAddress(options.recipient??'0x'+'0'.repeat(60)+'dead',owner):owner
    const result=await executeSui({kind:'swap',owner,recipient,completeRoute:quote.completeRoute,coinIn,coinOut,
            amountRaw,minOutRaw,poolId:quote.poolId,protocols:quote.protocols,funding:'addressBalance'},createSuiAdapter(),false)
    return {state:'simulated',...(options?.atomicDepositPtb?{mode:'atomic-swap-transfer',recipient}:{}),
            protocols:quote.protocols,symbol,usd,owner,coinIn,coinOut,amountRaw,minOutRaw,poolId:quote.poolId,
        simulation:{success:true,digest:result.digest,gasEffects:result.gasEffects,balanceChanges:result.balanceChanges,
            funding:"addressBalance",protocols:quote.protocols,outputRaw:result.output,gasMist:result.gas,quotedOutRaw:quote.coinOutRaw,slippageBps:slippage}}
});


export const simulateTransferPtb = withRedactedErrors(async function simulateTransferPtb(usd: number = 1,
            recipient: string = '0x000000000000000000000000000000000000000000000000000000000000dead') {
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

async function resolveTarget(symbol:string){
    return KUCOIN_SUI_TARGETS.find(t=>t.symbol===symbol)??(await discoverKucoinSuiTargets({symbols:[symbol]}))[0]
}

