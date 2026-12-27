import { kucoinFees } from './feeManager.ts'
import { accountTrade,feeReaderEnabled } from './feeReader.ts'
import type { ExchangePort } from '../core/ports.ts'
import * as clients from './kucoinMarkets.ts'
import type { Corridor } from '../core/corridors.ts'
import type { Connection } from '../adapters/index.ts'
import { createKucoinPrivateClient, type KucoinPrivateClient } from './kucoinPrivateClient.ts'
import { assertValidLiveDepositAddress } from '../execution/kucoin-sui/riskGuard.ts'
import { redactErrorMessage } from './errors.ts'
import { orderRules, type SpotExchange } from './baseExchange.ts'
// Bind the order rules to the same fresh metadata used for the execution plan.
export function kucoin(profile: Corridor, options: Connection, mock?: KucoinPrivateClient, api:Omit<typeof clients,'kucoinRead'> = clients) {
    if (profile.account !== 'main') throw Error('unsupported_account')
    const k = mock ?? createKucoinPrivateClient({
        proxyUrl:options.proxyUrl,whitelistedSuiAddress:options.owner,live:options.live,onLookupMiss:options.onLookupMiss
    })
    const account=options.live && !mock ? kucoinFees({proxyUrl:options.proxyUrl}) : undefined
    const {market,prepare}=orderRules(async symbol=>{
        const info=await api.fetchKucoinSymbol(symbol)
        if(account)return {...info,...await account(symbol)}
        if(!options.live && feeReaderEnabled('kucoin'))return {...info,...await accountTrade('kucoin',symbol)}
        return mock ? {priceIncrement:'0.0000000001',quoteIncrement:'0.0001',...info} : {...info,tradeSource:'category' as const}
    },options.live)
    let created=false
    async function depositAddress(currency:string,owner:string) {
        const client=created ? {...k,createDepositAddress:undefined} : k
        return resolveLiveDepositAddress(client,currency,owner,options.onAddressCreated && (()=>{
            created=true
            options.onAddressCreated?.()
        }))
    }
    // Test doubles may emulate a singleAccount venue (Gate); the real KuCoin client never sets this.
    const singleAccount = (mock as ExchangePort | undefined)?.singleAccount
    const exchange = {
        ...(singleAccount ? { singleAccount } : {}),
        orderbook: api.fetchKucoinOrderbook, market, listDeposits: k.listDeposits, listWithdrawals: k.listWithdrawals,
        getAccounts: k.getAccounts, getOrderByClientOid: k.getOrderByClientOid, getOrder: k.getOrder,
        innerTransfer: k.innerTransfer, submitWithdrawal: k.submitWithdrawal,
        depositAddress,
        async placeOrder(order) {
            const {snapped,info} = await prepare(order)
            return k.placeOrder(snapped,info)
        }
    } satisfies ExchangePort
    return { ...exchange, network: api.fetchKucoinCurrencySui, mid: api.fetchKucoinMidPrice } satisfies SpotExchange
}

export async function resolveLiveDepositAddress(k: KucoinPrivateClient, currency:string, owner:string, onCreated?:()=>void):Promise<string> {
    const list = await k.getDepositAddress(currency, 'sui');
    const entry = list.find(x => (x.chainId ?? x.chain)?.toLowerCase() === 'sui' && (x.to ?? 'main').toLowerCase() === 'main' &&
        (!x.currency || x.currency === currency) && (x.memo == null || x.memo === ''));
    if (entry) return assertValidLiveDepositAddress(entry.address, owner);
    let address: string | undefined;
    if (typeof k.createDepositAddress === 'function') {
        try {
            const created = await k.createDepositAddress(currency, 'sui');
            if (created?.address && !created.memo && (created.to ?? 'main').toLowerCase() === 'main' &&
                (!('currency' in created) || created.currency === currency) &&
                [created.chain, created.chainId].every(v => v == null || v.toLowerCase() === 'sui'))
                address = created.address
            if (address) onCreated?.()
        } catch (error) {
            const code = /\bcode=([0-9]+)\b/.exec(redactErrorMessage(error))
            throw Error('deposit_address_missing' + (code ? ' code=' + code[1] : ''));
        }
    }
    if (!address) throw Error('deposit_address_missing');
    return assertValidLiveDepositAddress(address, owner);
}
