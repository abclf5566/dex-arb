import {type Route,buildPtb,buildAggregatorSwapPtb,normalizeCoinType,normalizeSuiId} from './suiPtbBuilder.ts'
export {buildPtb,buildAggregatorSwapPtb}
export * from './suiSimulation.ts'
import { withRedactedErrors } from '../../cex/errors.ts';
import { SUI_TOKEN, canonicalCoinTypeMatches } from '../../strategies/kucoin-sui-arb/tokens.ts';
import type { Swap, SuiAdapter, Effects } from './types.ts';

import {verifyEffects,readBalance,readBalanceBreakdown,selectSuiFunding} from "./suiChecks.ts"
export * from "./suiChecks.ts"
import { serialize } from '../../core/concurrency.ts'
import { normalizeSuiHexAddress, registeredWallet } from '../../core/walletAddress.ts'
const serializeSuiSign = <T>(owner: string, submit: () => Promise<T>) => serialize('sign:sui:' + normalizeSuiHexAddress(owner), submit)
export const executeSui = withRedactedErrors(async function executeSui(intent: Swap, adapter: SuiAdapter, live: boolean) {
    if (intent.minOutRaw <= 0n || intent.amountRaw <= 0n || intent.funding !== 'addressBalance')
        throw Error('invalid intent');
    const run = async () => {
        const tx = await adapter.build({ ...intent });
        if (tx.onChainMinOutRaw !== intent.minOutRaw || tx.funding !== intent.funding || !tx.bytes.length)
            throw Error('unsafe transaction');
        const bytes = Uint8Array.from(tx.bytes);
        // Verify against the route actually used to build this transaction, including a fallback quote.
        const verified = tx.completeRoute !== undefined ? { ...intent, completeRoute: tx.completeRoute } : intent;
        const verify = (effects: Effects, phase: 'simulation' | 'executed') => {
            const checked = verifyEffects(verified, effects);
            if (checked.intermediateDust || checked.intermediateFees)
                console.error(JSON.stringify({ timestamp: Date.now(), event: 'sui_intermediate_credits', phase,
                    owner: intent.owner, digest: effects.digest ?? null,
                    intermediateDust: checked.intermediateDust ?? [], intermediateFees: checked.intermediateFees ?? [] }));
            return checked;
        };
        const simulated = verify(await adapter.simulateTransaction(bytes.slice()), 'simulation');
        if (live !== true)
            return simulated;
        const result = await adapter.signAndExecute(bytes);
        if (typeof result.digest !== "string" || !result.digest.trim())
            throw Error('missing digest');
        adapter.onSubmitted?.(result.digest);
        await adapter.waitForTransaction?.(result.digest);
        return verify(result, 'executed');
    };
    return live === true ? serializeSuiSign(intent.owner, run) : run();
});

import {Transaction,TransactionDataBuilder} from '@mysten/sui/transactions'
import {SuiGraphQLClient} from '@mysten/sui/graphql'
import {loadWalletsConfig,loadSuiKeypairFromEnv} from '../sui/walletKey.ts'
import {liveSwitches} from './riskGuard.ts'
import {fetchAftermathQuote} from '../../strategies/kucoin-sui-arb/clients.ts'
import { isTransientPreSignError, tagServiceError } from './preSignRetry.ts'

type Change={address?:string;owner?:string|{AddressOwner:string};coinType:string;amount:string}
type ResultTx={digest?:string;status?:{success:boolean};effects?:{gasUsed?:{computationCost:string;storageCost:string;
            storageRebate:string}};balanceChanges?:Change[]}
export function parseEffects(r:{$kind:string;Transaction?:ResultTx;FailedTransaction?:ResultTx}):Effects{
    const tx=r.Transaction??r.FailedTransaction
    const g=tx?.effects?.gasUsed
    if(!g||!tx?.balanceChanges)throw Error('incomplete_effects')
    const net=BigInt(g.computationCost)+BigInt(g.storageCost)-BigInt(g.storageRebate)
    return {success:r.$kind==='Transaction'&&tx.status?.success===true,digest:tx.digest,
            gasEffects:{computationCost:BigInt(g.computationCost),storageCost:BigInt(g.storageCost),storageRebate:BigInt(g.storageRebate),netRaw:net},
        balanceChanges:tx.balanceChanges.map(x=>({owner:normalizeSuiId(x.address??(typeof x.owner==='string'?x.owner:x.owner?.AddressOwner)??
            ''),coinType:normalizeCoinType(x.coinType),amount:BigInt(x.amount)}))}
}

function rethrowGraphqlError(error: unknown): never {
    const message = error instanceof Error ? error.message : String(error)
    if (message.startsWith('aggregator(') || !isTransientPreSignError(error)) throw error
    throw tagServiceError('sui-graphql', error)
}

export function createSuiAdapter(live=false,overrides?:{
    walletId?: string
    client?: SuiGraphQLClient
    readBalance?: typeof readBalance
    readBalanceBreakdown?: typeof readBalanceBreakdown
}):SuiAdapter{
    const client=overrides?.client??new SuiGraphQLClient({network:'mainnet',url:'https://graphql.mainnet.sui.io/graphql'})
    const balanceOf=overrides?.readBalance??readBalance
    const breakdownOf=overrides?.readBalanceBreakdown??readBalanceBreakdown
    const include={effects:true,balanceChanges:true} as const
    return {
        async build(i, quote = fetchAftermathQuote){
            const options={owner:i.owner,coinType:i.coinIn}
            const coins:string[]=[]
            let fromGas=false
            if(canonicalCoinTypeMatches(i.coinIn,SUI_TOKEN.coinType)){
                const balance=await breakdownOf(i.owner,i.coinIn)
                fromGas=selectSuiFunding(balance,i.amountRaw)==='gas'
            }else{
                const address=await client.getBalance(options).then(x=>BigInt(x.balance.addressBalance)).catch(async()=>{
                    if(await balanceOf(i.owner,i.coinIn)<i.amountRaw)throw Error("insufficient_balance")
                    return 0n
                })
                if(address<i.amountRaw){
                    let sum=0n,cursor:string|null=null
                    while(sum<i.amountRaw){
                        const page: Awaited<ReturnType<typeof client.listCoins>> = await client.listCoins({...options,cursor}).catch(rethrowGraphqlError)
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
            let usedRoute:Route|undefined
            if(i.kind==='transfer')tx=buildPtb(i,coins,'','',fromGas)
            else {
                const route=i.completeRoute as Route|undefined
                const completeRoute=route?.coinOut?.amount?route:(await quote(i.coinIn,i.coinOut,i.amountRaw)).completeRoute as Route
                usedRoute=completeRoute
                tx=await buildAggregatorSwapPtb({intent:i,coins,fromGas,completeRoute,
                    buildPrefixKind:t=>t.build({client,onlyTransactionKind:true}).catch(rethrowGraphqlError)})
            }
            const bytes=await tx.build({client}).catch(rethrowGraphqlError)
            return {bytes,onChainMinOutRaw:i.minOutRaw,funding:i.funding,digest:TransactionDataBuilder.getDigestFromBytes(bytes),
                ...(usedRoute!==undefined?{completeRoute:usedRoute}:{})}
        },
        async simulateTransaction(transaction, signal){
            return parseEffects(await client.simulateTransaction({transaction,include,...(signal && {signal})}).catch(rethrowGraphqlError))
        },
        async waitForTransaction(digest) {
            await client.waitForTransaction({ digest, timeout: 15000 })
        },
        async signAndExecute(transaction){
            if (!live) throw Error('live_switches_disabled')
            const registry = loadWalletsConfig()
            const sender = TransactionDataBuilder.fromBytes(transaction).sender
            if (!sender) throw Error('wallet_not_registered')
            const owner = normalizeSuiHexAddress(sender)
            const walletId = overrides?.walletId ?? registry.wallets.find(w => w.enabled && w.chain === 'sui' &&
                w.publicAddress && normalizeSuiHexAddress(w.publicAddress) === owner)?.walletId
            const wallet = registeredWallet({ wallet: walletId ?? '', chain: 'sui' }, registry)
            if (wallet.publicAddress !== owner) throw Error('wallet_mismatch')
            if (!liveSwitches(registry)) throw Error('live_switches_disabled')
            try{
                const signer = loadSuiKeypairFromEnv(wallet)
                if (normalizeSuiHexAddress(signer.toSuiAddress()) !== wallet.publicAddress) throw Error('wallet_mismatch')
                const {signature} = await signer.signTransaction(transaction)
                return parseEffects(await client.executeTransaction({transaction,signatures:[signature],include}))
            }catch(error){
                if (error instanceof Error && error.message === 'wallet_mismatch') throw error
                throw Error('sui_execution_failed')
            }
        }
    }
}
