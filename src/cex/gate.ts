import { isOrderNotFound } from './errors.ts'
import { createHash } from 'node:crypto'
import { gateApi, gateMarkets, pair, type GateCall } from './gateApi.ts'
import type { ExchangePort, Order } from '../core/ports.ts'
import type { Connection } from '../adapters/index.ts'
import type { Corridor } from '../core/corridors.ts'
import { orderRules, type SpotExchange } from './baseExchange.ts'
import { assertValidLiveDepositAddress } from '../execution/kucoin-sui/riskGuard.ts'
import { normalizeSuiHexAddress } from '../execution/sui/walletKey.ts'
import { decimal, raw } from '../execution/kucoin-sui/amounts.ts'
import { resolveSuiTargets, validate, type Discovery } from '../execution/kucoin-sui/discovery.ts'

type GateOrder = { id:string; status:string; text:string; type:string; currency_pair:string; side:string; amount:string
    time_in_force:string; filled_amount:string; filled_total:string; fee:string; fee_currency:string; gt_fee?:string; point_fee?:string }
type Transfer = { id:string; currency:string; chain:string; address:string; amount:string; status:string; txid:string; withdraw_order_id?:string }
type Addresses = {currency:string; multichain_addresses:{chain:string;address:string;payment_id?:string;obtain_failed:number}[]}
type Currency = { currency:string; delisted:boolean; trade_disabled:boolean
    chains?: {name:string;addr:string;deposit_disabled:boolean;withdraw_disabled:boolean}[] }

export async function discoverGate({symbols='ALL', decimalsCache=new Map(), includeSuspended=true, fetch:request}:Discovery={}) {
    validate(symbols)
    const call = gateApi(false, request)
    const [data, pairs] = await Promise.all([call<Currency[]>('/spot/currencies'),
        call<{id:string;trade_status:string}[]>('/spot/currency_pairs')])
    const markets = new Set(pairs.filter(x=>x.trade_status==='tradable').map(x=>x.id.replace('_USDT','-USDT')))
    const currencies = data.filter(c=>!c.delisted && !c.trade_disabled).map(c=>({
        currency:c.currency, chains:c.chains?.filter(x=>x.name==='SUI').map(x=>({
            chainId:'sui', contractAddress:x.addr, isDepositEnabled:x.deposit_disabled===false, isWithdrawEnabled:x.withdraw_disabled===false
        }))
    }))
    return resolveSuiTargets(currencies, markets, symbols, includeSuspended, decimalsCache, async (url,init) => {
        const res = await (request??fetch)(url,{...init,signal:AbortSignal.timeout(8000)})
        if (!res.ok) throw Error('gate_metadata_unavailable')
        return res.json()
    })
}
const orderText = (oid:string) => 't-' + createHash('sha256').update(oid).digest('hex').slice(0,28)
type GateOptions = Connection & {sleep?:(ms:number)=>Promise<void>; depositRetryMs?:number}
export function gate(profile: Corridor, options: GateOptions, call:GateCall = gateApi(options.live,undefined,{proxyUrl:options.proxyUrl})) {
    const sleep=options.sleep ?? ((ms:number)=>new Promise<void>(resolve=>setTimeout(resolve,ms)))
    const depositRetryMs=options.depositRetryMs ?? 1500
    if (profile.account !== 'spot' || profile.chain !== 'sui') throw Error('unsupported_account')
    const api = gateMarkets(call, options.live)
    const byId = new Map<string,{symbol:string;oid:string}>()
    const {market,prepare}=orderRules(api.market,options.live)
    const queryOrder = async (id:string, symbol:string, oid:string):Promise<Order> => {
        const x = await call<GateOrder>('/spot/orders/'+encodeURIComponent(id),{currency_pair:pair(symbol)},true)
        if (!x.id || x.text !== orderText(oid) || x.currency_pair !== pair(symbol) ||
            !['open','closed','cancelled'].includes(x.status) || Number(x.gt_fee ?? 0)!==0 || Number(x.point_fee ?? 0)!==0)
            throw Error('gate_order_mismatch')
        byId.set(x.id,{symbol,oid})
        const byFunds = x.type === 'market' && x.side === 'buy'
        return {id:x.id, symbol, clientOid:oid, side:x.side, type:x.type, isActive:x.status==='open',
            ...(x.type==='limit'?{timeInForce:x.time_in_force.toUpperCase()}:{}),
            ...(byFunds ? {funds:x.amount} : {size:x.amount}), dealSize:x.filled_amount,
            dealFunds:x.filled_total,fee:x.fee,feeCurrency:x.fee_currency}
    }
    const history = async (name:string,currency?:string,start=Date.now()-3600000) => {
        if (!currency) throw Error('missing_currency')
        const from=String(Math.floor(start/1000)-60)
        return (await call<Transfer[]>('/wallet/'+name,{currency,from},true)).filter(x=>x.chain==='SUI' && x.currency===currency)
    }
    const exchange: ExchangePort = {
        singleAccount:true,
        ...api,
        async getAccounts(currency) {
            if (!currency) throw Error('missing_currency')
            const balances = await call<{currency:string;available:string;locked:string}[]>('/spot/accounts',{currency},true)
            return balances.filter(x=>x.currency===currency).map(x=>({currency,type:'trade' as const,available:x.available,
                balance:decimal(raw(x.available,18)+raw(x.locked,18),18)}))
        },
        async innerTransfer() { throw Error('gate_spot_single_account') },
        async depositAddress(currency, owner) {
            // Gate generates a new currency's address asynchronously: first reads return obtain_failed 1 with an empty address.
            for (let attempt=1; ; attempt++) {
                const data = await call<Addresses>('/wallet/deposit_address',{currency},true)
                const entry = data.multichain_addresses?.find(x=>x.chain==='SUI' && !x.payment_id)
                if (!entry || data.currency!==currency) throw Error('deposit_address_missing')
                if (entry.obtain_failed===0) return assertValidLiveDepositAddress(entry.address,owner)
                if (entry.obtain_failed!==1 || attempt===5) throw Error('deposit_address_missing')
                await sleep(depositRetryMs)
            }
        },
        async getOrderByClientOid(oid,symbol) {
            if (!symbol) throw Error('missing_pair')
            try { return await queryOrder(orderText(oid),symbol,oid) }
            catch (error) {
                if (isOrderNotFound(error)) {
                    options.onLookupMiss?.(error.status,error.code)
                    return null
                }
                throw error
            }
        },
        async getOrder(id) {
            const context=byId.get(id)
            if (!context) throw Error('gate_order_context')
            return queryOrder(id,context.symbol,context.oid)
        },
        async placeOrder(order) {
            const {info,snapped}=await prepare(order)
            const amount = snapped.size ?? snapped.funds!
            if (snapped.size && Number(snapped.size)<Number(info.baseMinSize)) throw Error('gate_below_minimum')
            const value=snapped.funds ? Number(snapped.funds) : snapped.price ? Number(snapped.size)*Number(snapped.price) : undefined
            if (value!==undefined && (!Number.isFinite(value) || value<Number(info.minFunds))) throw Error('gate_below_minimum')
            if (raw(amount,18)!==raw((order.size ?? order.funds)!,18) ||
                order.price && raw(order.price,18)!==raw(snapped.price!,18)) throw Error('gate_rules_changed')
            const data = await call<{id:string}>('/spot/orders',{},true,{
                currency_pair:pair(order.symbol),account:'spot',type:order.type,side:order.side,amount,
                price:snapped.price,time_in_force:'ioc',text:orderText(order.clientOid)
            })
            if (!data.id) throw Error('gate_missing_order_id')
            byId.set(data.id,{symbol:order.symbol,oid:order.clientOid})
            return {orderId:data.id}
        },
        async submitWithdrawal(x) {
            if (x.chain!=='sui' || normalizeSuiHexAddress(x.address)!==normalizeSuiHexAddress(options.owner) || !x.remark)
                throw Error('invalid_destination')
            const result = await call<{id:string}>('/withdrawals',{},true,{
                currency:x.currency,amount:x.amount,address:x.address,chain:'SUI',withdraw_order_id:x.remark
            })
            if (!result.id) throw Error('withdrawal_mismatch')
            return {withdrawalId:result.id}
        },
        async listDeposits(currency,start) {
            return {items:(await history('deposits',currency,start)).map(x=>({...x,walletTxId:x.txid,status:x.status==='DONE'?'SUCCESS':'PENDING'}))}
        },
        async listWithdrawals(currency,start) {
            return {items:(await history('withdrawals',currency,start)).map(x=>({...x,chain:'sui',remark:x.withdraw_order_id,
                status:x.status==='DONE'?'SUCCESS':['FAIL','CANCEL'].includes(x.status)?'FAILED':'PENDING'}))}
        }
    }
    return { ...exchange, ...api, market } satisfies SpotExchange
}
