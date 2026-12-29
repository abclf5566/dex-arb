import { bitgetApi, bitgetMarkets, bitgetPair, bitgetCurrencies, type BitgetCall, type BitgetSymbol } from './bitgetApi.ts'
import type { Order } from '../core/ports.ts'
import { suiTransfers, type AddressOptions } from '../adapters/sui.ts'
import type { Corridor } from '../core/corridors.ts'
import { contextualOrders, type SpotExchange } from './baseExchange.ts'
import { hasCredentials } from './ccxtFactory.ts'
import { decimal, raw } from '../core/amounts.ts'
import { resolveSuiTargets, validate, type Discovery } from '../execution/corridor/discovery.ts'

type BitgetOrder = {
    orderId: string; clientOid: string; symbol: string; side: string; orderType: string; status: string
    size: string; baseVolume: string; quoteVolume: string; feeDetail?: string
}
type SpotAsset = { coin: string; available: string; frozen: string; locked: string }
type FundingAsset = { coin: string; available: string; frozen: string }
type DepositAddress = { address: string; chain: string; coin: string; tag?: string }
type History = { orderId: string; tradeId: string; coin: string; chain: string; dest: string; size: string; status: string; toAddress: string }
type WithdrawalRow = History & { clientOid?: string; remark?: string }

const OPEN_STATUSES = new Set(['live', 'partially_filled'])
const CLOSED_STATUSES = new Set(['filled', 'cancelled'])

// Coin info is public on Bitget, so discovery never needs credentials.
export async function discoverBitget(options: Discovery = {}, injected?: BitgetCall) {
    const { symbols = 'ALL', decimalsCache = new Map(), includeSuspended = true, fetch: request, proxyUrl } = options
    validate(symbols)
    const call = injected ?? bitgetApi(false, request, { proxyUrl })
    const [currencies, pairs] = await Promise.all([
        bitgetCurrencies(call),
        call<BitgetSymbol[]>('/api/v2/spot/public/symbols'),
    ])
    const markets = new Set(pairs.filter(x => x.quoteCoin === 'USDT' && x.status === 'online').map(x => x.baseCoin + '-USDT'))
    return resolveSuiTargets(currencies, markets, symbols, includeSuspended, decimalsCache, request)
}

function parseFee(detail: string | undefined, received: string) {
    if (!detail) return { fee: '0', feeCurrency: '' }
    let parsed: Record<string, { totalFee?: unknown; feeCoinCode?: unknown; deduction?: unknown; totalDeductionFee?: unknown }> &
        { newFees?: { t?: unknown; r?: unknown } }
    try { parsed = JSON.parse(detail) } catch { throw Error('bitget_invalid_fee_detail') }
    const newer = parsed.newFees
    if (newer) {
        const bgb = Math.abs(Number(newer.t ?? 0)) - Math.abs(Number(newer.r ?? 0))
        if (bgb > 0) return { fee: String(bgb), feeCurrency: 'BGB' }
        return { fee: String(Math.abs(Number(newer.r ?? newer.t ?? 0))), feeCurrency: received }
    }
    const entries = Object.entries(parsed).filter((e): e is [string, { totalFee?: unknown; feeCoinCode?: unknown }] =>
        e[0] !== 'newFees' && !!e[1] && typeof e[1] === 'object' && Math.abs(Number((e[1] as { totalFee?: unknown }).totalFee ?? 0)) > 0)
    if (entries.length > 1) throw Error('bitget_multi_fee_currency')
    if (!entries.length) return { fee: '0', feeCurrency: '' }
    const [coin, v] = entries[0]
    return { fee: String(Math.abs(Number(v.totalFee))), feeCurrency: typeof v.feeCoinCode === 'string' ? v.feeCoinCode : coin }
}

export function bitget(profile: Corridor, options: AddressOptions,
    injected?: BitgetCall): SpotExchange {
    if (profile.account !== 'spot' || profile.chain !== 'sui') throw Error('unsupported_account')
    const call = injected ?? bitgetApi(options.live, undefined, { proxyUrl: options.proxyUrl })
    const api = bitgetMarkets(call, options.live || !injected && hasCredentials('bitget'))

    async function history<T extends History>(kind: 'deposit' | 'withdrawal', coin?: string, start = Date.now() - 3600000) {
        if (!coin) throw Error('missing_currency')
        const params = {
            coin, startTime: String(Math.max(0, start - 60000)), endTime: String(Date.now() + 60000), limit: '100',
        }
        const rows = await call<T[]>('/api/v2/spot/wallet/' + kind + '-records', params, true)
        if (!Array.isArray(rows)) throw Error('bitget_invalid_history')
        return rows.filter(x => x.chain === 'SUI' && x.coin === coin && x.dest === 'on_chain')
    }
    const status = (s: string) => s === 'success' ? 'SUCCESS' : s === 'fail' ? 'FAILED' : 'PENDING'

    const mapOrder = (x: BitgetOrder, symbol: string, oid: string): Order => {
        if (!x.orderId || x.clientOid !== oid || x.symbol !== bitgetPair(symbol) ||
            (!OPEN_STATUSES.has(x.status) && !CLOSED_STATUSES.has(x.status))) throw Error('bitget_order_mismatch')
        const side = x.side.toLowerCase(), type = x.orderType.toLowerCase()
        const byFunds = type === 'market' && side === 'buy'
        const { fee, feeCurrency } = parseFee(x.feeDetail, side === 'buy' ? symbol.split('-')[0] : 'USDT')
        return {
            id: x.orderId, symbol, clientOid: oid, side, type, isActive: OPEN_STATUSES.has(x.status),
            ...(byFunds ? { funds: x.size } : { size: x.size }),
            dealSize: x.baseVolume, dealFunds: x.quoteVolume, fee, feeCurrency,
        }
    }

    const findOrder = async (symbol: string, oid: string, id?: string) => {
        const rows = await call<BitgetOrder[]>('/api/v2/spot/trade/orderInfo', id ? { orderId: id } : { clientOid: oid }, true)
        if (!Array.isArray(rows)) throw Error('bitget_invalid_order_list')
        if (rows.length) return mapOrder(rows[0], symbol, oid)
        if (!id) options.onLookupMiss?.(200, '00000')
        return null
    }

    return {
        ...api,
        ...contextualOrders('bitget', options.live, api.market, findOrder, async order => {
            const body = {
                symbol: bitgetPair(order.symbol), side: order.side, orderType: order.type,
                force: order.type === 'limit' ? 'ioc' : 'gtc',
                size: order.size ?? order.funds, clientOid: order.clientOid,
                ...(order.type === 'limit' ? { price: order.price } : {}),
            }
            return (await call<{ orderId?: string }>('/api/v2/spot/trade/place-order', {}, true, body)).orderId
        }, options.onLookupMiss),
        async getAccounts(currency, type) {
            if (!currency) throw Error('missing_currency')
            const kinds: ('main' | 'trade')[] = type ? [type] : ['main', 'trade']
            const lists = await Promise.all(kinds.map(async kind => {
                if (kind === 'main') {
                    const rows = await call<FundingAsset[]>('/api/v2/account/funding-assets', { coin: currency }, true)
                    return (Array.isArray(rows) ? rows : []).filter(x => x.coin === currency).map(x => ({
                        currency, type: kind, available: x.available,
                        balance: decimal(raw(x.available || '0', 18) + raw(x.frozen || '0', 18), 18),
                    }))
                }
                const rows = await call<SpotAsset[]>('/api/v2/spot/account/assets', { coin: currency }, true)
                return (Array.isArray(rows) ? rows : []).filter(x => x.coin === currency).map(x => ({
                    currency, type: kind, available: x.available,
                    balance: decimal(raw(x.available || '0', 18) + raw(x.frozen || '0', 18) + raw(x.locked || '0', 18), 18),
                }))
            }))
            return lists.flat()
        },
        async innerTransfer(x) {
            if (!x.currency || !x.amount || x.from === x.to) throw Error('invalid_transfer')
            const res = await call<{ transferId?: string }>('/api/v2/spot/wallet/transfer', {}, true, {
                fromType: x.from === 'main' ? 'p2p' : 'spot', toType: x.to === 'main' ? 'p2p' : 'spot',
                amount: x.amount, coin: x.currency, clientOid: x.clientOid,
            })
            if (!res.transferId) throw Error('bitget_transfer_failed')
            return { orderId: res.transferId }
        },
        ...suiTransfers(options, 3, async currency => {
            const res = await call<DepositAddress>('/api/v2/spot/wallet/deposit-address', { coin: currency, chain: 'SUI' }, true)
            return res.coin === currency && res.chain === 'SUI' && !res.tag && res.address ? res.address : undefined
        }, async x => ({ id: (await call<{ orderId?: string }>('/api/v2/spot/wallet/withdrawal', {}, true, {
            coin: x.currency, transferType: 'on_chain', chain: 'SUI', address: x.address, size: x.amount,
            clientOid: x.remark, remark: x.remark,
        })).orderId })),
        async listDeposits(currency, start) {
            const rows = await history<History>('deposit', currency, start)
            return { items: rows.map(x => ({
                currency: x.coin, address: x.toAddress, amount: x.size, walletTxId: x.tradeId, status: status(x.status),
            })) }
        },
        async listWithdrawals(currency, start) {
            const rows = await history<WithdrawalRow>('withdrawal', currency, start)
            return { items: rows.map(x => ({
                id: x.orderId, currency: x.coin, address: x.toAddress, amount: x.size, walletTxId: x.tradeId, chain: 'sui',
                ...(x.clientOid ? { clientOid: x.clientOid } : {}), ...(x.remark ? { remark: x.remark } : {}),
                status: status(x.status),
            })) }
        },
    }
}
