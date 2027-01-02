import { createHash } from 'node:crypto'
import { bybitApi, bybitMarkets, bybitPair, bybitCurrencies, type BybitCall, type BybitInstrument } from './bybitApi.ts'
import { hasCredentials } from './ccxtFactory.ts'
import { isDecimal } from '../core/amounts.ts'
import type { Order } from '../core/ports.ts'
import { suiTransfers, type AddressOptions } from '../adapters/sui.ts'
import type { Corridor } from '../core/corridors.ts'
import { contextualOrders, type SpotExchange } from './baseExchange.ts'
import { resolveSuiTargets, validate, type Discovery } from '../execution/corridor/discovery.ts'

type BybitOrder = {
    orderId: string; orderLinkId: string; symbol: string; side: string; orderType: string; orderStatus: string
    qty: string; timeInForce?: string; marketUnit?: string; cumExecQty: string; cumExecValue: string
    cumExecFee?: string; feeCurrency?: string; cumFeeDetail?: Record<string, string>
}
type BybitBalance = { coin: string; walletBalance: string; transferBalance: string }
type BybitDepositAddr = { coin: string; chains?: { chain: string; addressDeposit: string; tagDeposit?: string }[] }
type History = { coin: string; chain: string; amount: string; txID: string; toAddress: string }
type BybitDepositRow = History & { status: number }
type BybitWithdrawRow = History & { withdrawId: string; status: string; withdrawFee?: string }

const OPEN_STATUSES = new Set(['New', 'PartiallyFilled', 'Created', 'Untriggered', 'PendingCancel'])
const CLOSED_STATUSES = new Set(['Filled', 'Cancelled', 'PartiallyFilledCanceled', 'Rejected', 'Deactivated'])
const orderLink = (oid: string) => 'b-' + createHash('sha256').update(oid).digest('hex').slice(0, 32)
const transferUuid = (oid: string) => {
    if (/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(oid)) return oid
    const h = createHash('sha256').update(oid).digest('hex')
    return h.slice(0, 8) + '-' + h.slice(8, 12) + '-4' + h.slice(13, 16) + '-a' + h.slice(17, 20) + '-' + h.slice(20, 32)
}

function parseFee(x: BybitOrder) {
    const entries = Object.entries(x.cumFeeDetail ?? {}).filter(([, v]) => Number(v) > 0)
    if (entries.length === 1) return { fee: entries[0][1], feeCurrency: entries[0][0] }
    if (entries.length > 1) throw Error('bybit_multi_fee_currency')
    return { fee: x.cumExecFee ?? '0', feeCurrency: x.feeCurrency ?? '' }
}

export async function discoverBybit(options: Discovery = {}, injected?: BybitCall) {
    const { symbols = 'ALL', decimalsCache = new Map(), includeSuspended = true, fetch: request, live, proxyUrl } = options
    validate(symbols)
    const call = injected ?? bybitApi(live === true, request, { proxyUrl })
    if (!injected && !hasCredentials('bybit')) throw Error('bybit_credentials_missing')
    const [currencies, instRes] = await Promise.all([
        bybitCurrencies(call),
        call<{ list?: BybitInstrument[] }>('/v5/market/instruments-info', { category: 'spot' }),
    ])
    const markets = new Set((instRes.list ?? []).filter(x => x.quoteCoin === 'USDT' && x.status === 'Trading').map(x => x.baseCoin + '-USDT'))
    return resolveSuiTargets(currencies, markets, symbols, includeSuspended, decimalsCache, request)
}

export function bybit(profile: Corridor, options: AddressOptions,
    injected?: BybitCall): SpotExchange {
    if (profile.account !== 'unified' || profile.chain !== 'sui') throw Error('unsupported_account')
    const call = injected ?? bybitApi(options.live, undefined, { proxyUrl: options.proxyUrl })
    const api = bybitMarkets(call, options.live || !injected && hasCredentials('bybit'))

    async function history<T extends History>(kind: 'withdraw' | 'deposit', coin?: string, start = Date.now() - 3600000) {
        if (!coin) throw Error('missing_currency')
        const params = { coin, startTime: String(Math.max(0, start - 60000)), limit: '50' }
        const res = await call<{ rows?: T[] }>('/v5/asset/' + kind + '/query-record',
            kind === 'withdraw' ? { ...params, withdrawType: '0' } : params, true)
        return (res.rows ?? []).filter(x => x.chain === 'SUI' && x.coin === coin)
    }
    const transfer = (x: History) => ({ currency: x.coin, address: x.toAddress, amount: x.amount, walletTxId: x.txID })
    const mapOrder = (x: BybitOrder, symbol: string, oid: string): Order => {
        if (!x.orderId || x.orderLinkId !== orderLink(oid) || x.symbol !== bybitPair(symbol) ||
            (!OPEN_STATUSES.has(x.orderStatus) && !CLOSED_STATUSES.has(x.orderStatus))) throw Error('bybit_order_mismatch')
        const side = x.side.toLowerCase(), type = x.orderType.toLowerCase()
        const byFunds = type === 'market' && side === 'buy' && (x.marketUnit === 'quoteCoin' || !x.marketUnit)
        const { fee, feeCurrency } = parseFee(x)
        return {
            id: x.orderId, symbol, clientOid: oid, side, type, isActive: OPEN_STATUSES.has(x.orderStatus),
            ...(type === 'limit' && x.timeInForce ? { timeInForce: x.timeInForce.toUpperCase() } : {}),
            ...(byFunds ? { funds: x.qty } : { size: x.qty }),
            dealSize: x.cumExecQty, dealFunds: x.cumExecValue, fee, feeCurrency,
        }
    }

    const findOrder = async (symbol: string, oid: string, id?: string) => {
        const query: Record<string, string> = id ? { orderId: id } : { orderLinkId: orderLink(oid) }
        const base = { category: 'spot', symbol: bybitPair(symbol), ...query }
        for (const path of ['/v5/order/realtime', '/v5/order/history']) {
            const res = await call<{ list?: BybitOrder[] }>(path, base, true)
            if (!Array.isArray(res.list)) throw Error('bybit_invalid_order_list')
            if (res.list.length) return mapOrder(res.list[0], symbol, oid)
        }
        if (!id) options.onLookupMiss?.(200, '0')
        return null
    }

    return {
        ...api,
        ...contextualOrders('bybit', options.live, api.market, findOrder, async order => {
            const body = {
                category: 'spot', symbol: bybitPair(order.symbol), orderLinkId: orderLink(order.clientOid),
                side: order.side === 'buy' ? 'Buy' : 'Sell',
                orderType: order.type === 'market' ? 'Market' : 'Limit',
                qty: order.size ?? order.funds,
                ...(order.type === 'market' ? { marketUnit: order.side === 'buy' ? 'quoteCoin' : 'baseCoin' }
                    : { price: order.price, timeInForce: 'IOC' }),
            }
            return (await call<{ orderId?: string }>('/v5/order/create', {}, true, body)).orderId
        }, options.onLookupMiss),
        async getAccounts(currency, type) {
            if (!currency) throw Error('missing_currency')
            const kinds: ('main' | 'trade')[] = type ? [type] : ['main', 'trade']
            const lists = await Promise.all(kinds.map(async kind => {
                const accountType = kind === 'main' ? 'FUND' : 'UNIFIED'
                const res = await call<{ balance?: BybitBalance[] }>(
                    '/v5/asset/transfer/query-account-coins-balance', { accountType, coin: currency }, true)
                return (res.balance ?? []).filter(x => x.coin === currency).map(x => ({
                    currency, type: kind, available: x.transferBalance, balance: x.walletBalance,
                }))
            }))
            return lists.flat()
        },
        async innerTransfer(x) {
            if (!x.currency || !x.amount || x.from === x.to) throw Error('invalid_transfer')
            const fromAccountType = x.from === 'main' ? 'FUND' : 'UNIFIED'
            const toAccountType = x.to === 'main' ? 'FUND' : 'UNIFIED'
            const res = await call<{ transferId?: string; status?: string }>('/v5/asset/transfer/inter-transfer', {}, true, {
                transferId: transferUuid(x.clientOid), coin: x.currency, amount: x.amount, fromAccountType, toAccountType,
            })
            if (!res.transferId || res.status === 'FAILED') throw Error('bybit_transfer_failed')
            return { orderId: res.transferId }
        },
        ...suiTransfers(options, 3, async currency => {
            const res = await call<BybitDepositAddr>('/v5/asset/deposit/query-address', { coin: currency, chainType: 'SUI' }, true)
            const entry = res.chains?.find(x => x.chain === 'SUI' && !x.tagDeposit)
            return res.coin === currency && entry?.addressDeposit ? entry.addressDeposit : undefined
        }, x => call('/v5/asset/withdraw/create', {}, true, {
            coin: x.currency, chain: 'SUI', address: x.address, amount: x.amount,
            timestamp: Date.now(), forceChain: 1, accountType: 'FUND', feeType: 1,
        })),
        async listDeposits(currency, start) {
            const rows = await history<BybitDepositRow>('deposit', currency, start)
            return { items: rows.map(x => ({ ...transfer(x),
                status: [3, 70012].includes(x.status) ? 'SUCCESS' : [4, 70011].includes(x.status) ? 'FAILED' : 'PENDING'
            })) }
        },
        async listWithdrawals(currency, start) {
            const rows = await history<BybitWithdrawRow>('withdraw', currency, start)
            return { items: rows.map(x => ({ ...transfer(x), id: x.withdrawId, chain: 'sui',
                ...(isDecimal(x.withdrawFee) && { withdrawFee: x.withdrawFee }),
                status: ['success', 'BlockchainConfirmed'].includes(x.status) ? 'SUCCESS'
                    : ['Fail', 'CancelByUser', 'Reject'].includes(x.status) ? 'FAILED' : 'PENDING'
            })) }
        },
    }
}
