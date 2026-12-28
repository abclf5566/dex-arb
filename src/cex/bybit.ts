import { createHash } from 'node:crypto'
import { isOrderNotFound } from './errors.ts'
import { bybitApi, bybitMarkets, bybitPair, type BybitCall, type BybitCoinRow, type BybitInstrument } from './bybitApi.ts'
import type { ExchangePort, Order } from '../core/ports.ts'
import type { Connection } from '../adapters/index.ts'
import type { Corridor } from '../core/corridors.ts'
import { orderRules, type SpotExchange } from './baseExchange.ts'
import { assertValidLiveDepositAddress } from '../execution/kucoin-sui/riskGuard.ts'
import { normalizeSuiHexAddress } from '../execution/sui/walletKey.ts'
import { raw } from '../execution/kucoin-sui/amounts.ts'
import { resolveSuiTargets, validate, type Discovery } from '../execution/kucoin-sui/discovery.ts'

type BybitOrder = {
    orderId: string; orderLinkId: string; symbol: string; side: string; orderType: string; orderStatus: string
    qty: string; timeInForce?: string; marketUnit?: string; cumExecQty: string; cumExecValue: string
    cumExecFee?: string; feeCurrency?: string; cumFeeDetail?: Record<string, string>
}
type BybitBalance = { coin: string; walletBalance: string; transferBalance: string }
type BybitDepositAddr = { coin: string; chains?: { chain: string; addressDeposit: string; tagDeposit?: string }[] }
type BybitDepositRow = { coin: string; chain: string; amount: string; txID: string; status: number; toAddress: string }
type BybitWithdrawRow = { withdrawId: string; coin: string; chain: string; amount: string; txID: string; status: string; toAddress: string }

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

export async function discoverBybit({ symbols = 'ALL', decimalsCache = new Map(), includeSuspended = true, fetch: request }: Discovery = {},
    call: BybitCall = bybitApi(true, request)) {
    validate(symbols)
    const [coinRes, instRes] = await Promise.all([
        call<{ rows?: BybitCoinRow[] }>('/v5/asset/coin/query-info', {}, true),
        call<{ list?: BybitInstrument[] }>('/v5/market/instruments-info', { category: 'spot' }),
    ])
    const markets = new Set((instRes.list ?? []).filter(x => x.quoteCoin === 'USDT' && x.status === 'Trading').map(x => x.baseCoin + '-USDT'))
    const currencies = (coinRes.rows ?? []).map(c => ({
        currency: c.coin,
        chains: c.chains?.filter(x => x.chain === 'SUI').map(x => ({
            chainId: 'sui', contractAddress: x.contractAddress,
            isDepositEnabled: x.chainDeposit === '1', isWithdrawEnabled: x.chainWithdraw === '1',
        })),
    }))
    return resolveSuiTargets(currencies, markets, symbols, includeSuspended, decimalsCache, async (url, init) => {
        const res = await (request ?? fetch)(url, { ...init, signal: AbortSignal.timeout(8000) })
        if (!res.ok) throw Error('bybit_metadata_unavailable')
        return res.json()
    })
}

type BybitOptions = Connection & { sleep?: (ms: number) => Promise<void>; depositRetryMs?: number }
export function bybit(profile: Corridor, options: BybitOptions,
    call: BybitCall = bybitApi(options.live, undefined, { proxyUrl: options.proxyUrl })) {
    const sleep = options.sleep ?? ((ms: number) => new Promise<void>(resolve => setTimeout(resolve, ms)))
    const depositRetryMs = options.depositRetryMs ?? 1500
    if (profile.account !== 'unified' || profile.chain !== 'sui') throw Error('unsupported_account')
    const api = bybitMarkets(call, options.live)
    const byId = new Map<string, { symbol: string; oid: string }>()
    const { market, prepare } = orderRules(api.market, options.live)

    const mapOrder = (x: BybitOrder, symbol: string, oid: string): Order => {
        if (!x.orderId || x.orderLinkId !== orderLink(oid) || x.symbol !== bybitPair(symbol) ||
            (!OPEN_STATUSES.has(x.orderStatus) && !CLOSED_STATUSES.has(x.orderStatus))) throw Error('bybit_order_mismatch')
        byId.set(x.orderId, { symbol, oid })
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

    const findOrder = async (query: Record<string, string>, symbol: string, oid: string) => {
        const base = { category: 'spot', symbol: bybitPair(symbol), ...query }
        for (const path of ['/v5/order/realtime', '/v5/order/history']) {
            const res = await call<{ list?: BybitOrder[] }>(path, base, true)
            if (res.list?.length) return mapOrder(res.list[0], symbol, oid)
        }
        return null
    }

    const exchange: ExchangePort = {
        ...api,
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
        async depositAddress(currency, owner) {
            for (let attempt = 1; ; attempt++) {
                const res = await call<BybitDepositAddr>('/v5/asset/deposit/query-address', { coin: currency, chainType: 'SUI' }, true)
                const entry = res.chains?.find(x => x.chain === 'SUI' && !x.tagDeposit)
                if (res.coin === currency && entry?.addressDeposit) return assertValidLiveDepositAddress(entry.addressDeposit, owner)
                if (attempt === 3) throw Error('deposit_address_missing')
                await sleep(depositRetryMs)
            }
        },
        async getOrderByClientOid(oid, symbol) {
            if (!symbol) throw Error('missing_pair')
            try {
                const found = await findOrder({ orderLinkId: orderLink(oid) }, symbol, oid)
                if (!found) options.onLookupMiss?.(200, '0')
                return found
            } catch (error) {
                if (isOrderNotFound(error)) {
                    options.onLookupMiss?.(error.status, error.code)
                    return null
                }
                throw error
            }
        },
        async getOrder(id) {
            const ctx = byId.get(id)
            if (!ctx) throw Error('bybit_order_context')
            const found = await findOrder({ orderId: id }, ctx.symbol, ctx.oid)
            if (!found) throw Error('bybit_order_not_found')
            return found
        },
        async placeOrder(order) {
            const { info, snapped } = await prepare(order)
            const amount = snapped.size ?? snapped.funds!
            if (snapped.size && Number(snapped.size) < Number(info.baseMinSize)) throw Error('bybit_below_minimum')
            const value = snapped.funds ? Number(snapped.funds) : snapped.price ? Number(snapped.size) * Number(snapped.price) : undefined
            if (value !== undefined && (!Number.isFinite(value) || value < Number(info.minFunds))) throw Error('bybit_below_minimum')
            if (raw(amount, 18) !== raw((order.size ?? order.funds)!, 18) ||
                order.price && raw(order.price, 18) !== raw(snapped.price!, 18)) throw Error('bybit_rules_changed')
            const body = {
                category: 'spot',
                symbol: bybitPair(order.symbol),
                side: order.side === 'buy' ? 'Buy' : 'Sell',
                orderType: order.type === 'market' ? 'Market' : 'Limit',
                qty: amount,
                ...(order.type === 'market' ? { marketUnit: order.side === 'buy' ? 'quoteCoin' : 'baseCoin' }
                    : { price: snapped.price, timeInForce: 'IOC' }),
                orderLinkId: orderLink(order.clientOid),
            }
            const res = await call<{ orderId?: string }>('/v5/order/create', {}, true, body)
            if (!res.orderId) throw Error('bybit_missing_order_id')
            byId.set(res.orderId, { symbol: order.symbol, oid: order.clientOid })
            return { orderId: res.orderId }
        },
        async submitWithdrawal(x) {
            if (x.chain !== 'sui' || normalizeSuiHexAddress(x.address) !== normalizeSuiHexAddress(options.owner) || !x.remark)
                throw Error('invalid_destination')
            const res = await call<{ id?: string }>('/v5/asset/withdraw/create', {}, true, {
                coin: x.currency, chain: 'SUI', address: x.address, amount: x.amount,
                timestamp: Date.now(), forceChain: 1, accountType: 'FUND', feeType: 1,
            })
            if (!res.id) throw Error('withdrawal_mismatch')
            return { withdrawalId: res.id }
        },
        async listDeposits(currency, start = Date.now() - 3600000) {
            if (!currency) throw Error('missing_currency')
            const res = await call<{ rows?: BybitDepositRow[] }>('/v5/asset/deposit/query-record', {
                coin: currency, startTime: String(Math.max(0, start - 60000)), limit: '50',
            }, true)
            const items = (res.rows ?? []).filter(x => x.chain === 'SUI' && x.coin === currency).map(x => ({
                currency: x.coin, address: x.toAddress, amount: x.amount, walletTxId: x.txID,
                status: x.status === 3 || x.status === 70012 ? 'SUCCESS' : x.status === 4 || x.status === 70011 ? 'FAILED' : 'PENDING',
            }))
            return { items }
        },
        async listWithdrawals(currency, start = Date.now() - 3600000) {
            if (!currency) throw Error('missing_currency')
            const res = await call<{ rows?: BybitWithdrawRow[] }>('/v5/asset/withdraw/query-record', {
                coin: currency, withdrawType: '0', startTime: String(Math.max(0, start - 60000)), limit: '50',
            }, true)
            const items = (res.rows ?? []).filter(x => x.chain === 'SUI' && x.coin === currency).map(x => ({
                id: x.withdrawId, currency: x.coin, address: x.toAddress, amount: x.amount, walletTxId: x.txID, chain: 'sui',
                status: x.status === 'success' || x.status === 'BlockchainConfirmed' ? 'SUCCESS'
                    : ['Fail', 'CancelByUser', 'Reject'].includes(x.status) ? 'FAILED' : 'PENDING',
            }))
            return { items }
        },
    }
    return { ...exchange, ...api, market } satisfies SpotExchange
}
