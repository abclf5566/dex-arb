import { bitgetApi, bitgetMarkets, bitgetPair, bitgetCurrencies, bitgetSpotPairs, bitgetPlace, type BitgetInvoke } from './bitgetApi.ts'
import type { Order } from '../core/ports.ts'
import { suiTransfers, type AddressOptions } from '../adapters/sui.ts'
import type { Corridor } from '../core/corridors.ts'
import { contextualOrders, type SpotExchange } from './baseExchange.ts'
import { hasCredentials } from './ccxtFactory.ts'
import { decimal, raw } from '../core/amounts.ts'
import { resolveSuiTargets, validate, type Discovery } from '../execution/corridor/discovery.ts'
import { spotSymbol } from './unified.ts'

type UtaOrder = {
    orderId: string; clientOid: string; symbol: string; side: string; orderType: string; orderStatus?: string; status?: string
    qty: string; amount?: string; cumExecQty: string; cumExecValue: string; feeDetail?: { feeCoin?: string; fee?: string }[] | string
}
type Asset = { coin: string; available: string; balance?: string; equity?: string; frozen?: string; locked?: string }
type DepositAddress = { address?: string; chain?: string; coin?: string; tag?: string | null }
type History = {
    orderId: string; recordId?: string; tradeId?: string; coin: string; chain: string; dest: string
    size: string; status: string; toAddress: string; clientOid?: string | null; createdTime?: string
}

const OPEN_STATUSES = new Set(['live', 'partially_filled'])
const CLOSED_STATUSES = new Set(['filled', 'cancelled', 'canceled'])

// Coin info is public on Bitget, so discovery never needs credentials.
export async function discoverBitget(options: Discovery = {}, injected?: BitgetInvoke) {
    const { symbols = 'ALL', decimalsCache = new Map(), includeSuspended = true, fetch: request, proxyUrl } = options
    validate(symbols)
    const invoke = injected ?? bitgetApi(false, request, { proxyUrl })
    const [currencies, pairs] = await Promise.all([bitgetCurrencies(invoke), bitgetSpotPairs(invoke)])
    return resolveSuiTargets(currencies, new Set(pairs), symbols, includeSuspended, decimalsCache, request)
}

function parseFee(detail: UtaOrder['feeDetail'], received: string) {
    if (!detail) return { fee: '0', feeCurrency: '' }
    if (typeof detail === 'string') throw Error('bitget_invalid_fee_detail')
    const entries = detail.filter(x => Math.abs(Number(x.fee ?? 0)) > 0)
    if (entries.length > 1) throw Error('bitget_multi_fee_currency')
    if (!entries.length) return { fee: '0', feeCurrency: '' }
    const coin = entries[0].feeCoin || received
    return { fee: String(Math.abs(Number(entries[0].fee))), feeCurrency: coin }
}

function assetRow(rows: Asset[], currency: string, kind: 'main' | 'trade') {
    return rows.filter(x => x.coin === currency).map(x => {
        const total = x.balance ?? x.equity
        const balance = total !== undefined && total !== '' ? total
            : decimal(raw(x.available || '0', 18) + raw(x.frozen || '0', 18) + raw(x.locked || '0', 18), 18)
        return { currency, type: kind, available: x.available, balance }
    })
}

export function bitget(profile: Corridor, options: AddressOptions, injected?: BitgetInvoke): SpotExchange {
    if (profile.account !== 'spot' || profile.chain !== 'sui') throw Error('unsupported_account')
    const invoke = injected ?? bitgetApi(options.live, undefined, { proxyUrl: options.proxyUrl })
    const api = bitgetMarkets(invoke, options.live || !injected && hasCredentials('bitget'))

    async function history(kind: 'deposit' | 'withdrawal', coin?: string, start = Date.now() - 3600000) {
        if (!coin) throw Error('missing_currency')
        const since = Math.max(0, start - 60000)
        const rows = await invoke('read', async client => {
            const list = kind === 'deposit'
                ? await client.fetchDeposits(coin, since, 100)
                : await client.fetchWithdrawals(coin, since, 100)
            return list.map(x => x.info as History)
        })
        if (!Array.isArray(rows)) throw Error('bitget_invalid_history')
        return rows.filter(x => x.chain === 'SUI' && x.coin === coin && x.dest === 'on_chain')
    }
    const status = (s: string) => s === 'success' ? 'SUCCESS' : s === 'fail' ? 'FAILED' : 'PENDING'
    // UTA on-chain rows carry the chain hash in recordId; Classic used tradeId.
    const txId = (x: History) => x.recordId || x.tradeId

    const mapOrder = (x: UtaOrder, symbol: string, oid: string): Order => {
        const state = (x.orderStatus ?? x.status ?? '').toLowerCase()
        if (!x.orderId || x.clientOid !== oid || x.symbol !== bitgetPair(symbol) ||
            (!OPEN_STATUSES.has(state) && !CLOSED_STATUSES.has(state))) throw Error('bitget_order_mismatch')
        const side = x.side.toLowerCase(), type = x.orderType.toLowerCase()
        const byFunds = type === 'market' && side === 'buy'
        // UTA market buys report qty "0" and put the quote amount in amount. Sells and limits keep the base size in qty.
        const funds = byFunds && Number(x.amount) > 0 ? x.amount : x.qty
        const { fee, feeCurrency } = parseFee(x.feeDetail, side === 'buy' ? symbol.split('-')[0] : 'USDT')
        return {
            id: x.orderId, symbol, clientOid: oid, side, type, isActive: OPEN_STATUSES.has(state),
            ...(byFunds ? { funds } : { size: x.qty }),
            dealSize: x.cumExecQty, dealFunds: x.cumExecValue, fee, feeCurrency,
        }
    }

    const findOrder = async (symbol: string, oid: string, id?: string) => {
        const found = await invoke<UtaOrder | null>('lookup', async client => {
            const order = await client.fetchOrder(id ?? '', spotSymbol(client, bitgetPair(symbol)), id ? {} : { clientOid: oid })
            return (order.info ?? null) as UtaOrder | null
        })
        if (found?.orderId) return mapOrder(found, symbol, oid)
        if (!id) options.onLookupMiss?.(200, '00000')
        return null
    }

    async function fundingLedger(currency: string, start: number) {
        const since = Math.max(0, start - 60_000)
        return invoke('read', async client => {
            const rows = await client.fetchLedger(currency, since, 100, { type: 'funding' })
            return rows.map(row => row.info as { coin?: string; type?: string; groupType?: string; amount?: string; ts?: string })
        })
    }

    async function thisAccounts(currency: string) {
        const kinds: ('main' | 'trade')[] = ['main', 'trade']
        const lists = await Promise.all(kinds.map(async kind => {
            const rows = await invoke('read', async client => {
                const bal = kind === 'main' ? await client.fetchBalance({ type: 'funding' }) : await client.fetchBalance()
                const info = bal.info as { data?: Asset[] | { assets?: Asset[] } }
                const data = info?.data
                return Array.isArray(data) ? data : data?.assets ?? []
            })
            return assetRow(rows, currency, kind)
        }))
        return lists.flat()
    }

    return {
        ...api,
        ...contextualOrders('bitget', options.live, api.market, findOrder, async (order, info) =>
            bitgetPlace(invoke, order, info.quoteIncrement), options.onLookupMiss),
        async getAccounts(currency, type) {
            if (!currency) throw Error('missing_currency')
            const rows = await thisAccounts(currency)
            return type ? rows.filter(x => x.type === type) : rows
        },
        async innerTransfer(x) {
            if (!x.currency || !x.amount || x.from === x.to) throw Error('invalid_transfer')
            // Bitget may auto-move a funding deposit into the unified account. Skip a transfer whose destination already holds it
            // and whose source does not, so the same funds are never moved twice or moved when they are absent.
            const accounts = await thisAccounts(x.currency)
            const available = (kind: 'main' | 'trade') => raw(accounts.find(a => a.type === kind)?.available ?? '0', 18)
            const source = available(x.from), dest = available(x.to), amount = raw(x.amount, 18)
            if (source < amount && dest >= amount) return { orderId: 'bitget-transfer-noop' }
            // Funding account is "spot" and the unified account is "uta" on the v3 transfer API.
            const res = await invoke('write', client => client.transfer(
                x.currency, Number(x.amount), x.from === 'main' ? 'funding' : 'uta', x.to === 'main' ? 'funding' : 'uta',
                { clientOid: x.clientOid, allowBorrow: 'no' }))
            if (!res.id) throw Error('bitget_transfer_failed')
            return { orderId: res.id }
        },
        ...suiTransfers(options, 3, async currency => {
            const res = await invoke('read', client => client.fetchDepositAddress(currency, { network: 'SUI' }))
            const info = res.info as DepositAddress
            return info.coin === currency && info.chain === 'SUI' && !info.tag && info.address ? info.address : undefined
        }, async x => {
            // Withdrawals default to the funding account first; the engine returns sold tokens to main before withdrawing.
            const res = await invoke('write', client => client.withdraw(x.currency, Number(x.amount), x.address, {
                network: 'SUI', clientOid: x.remark, accountType: 'funding',
            }))
            return { id: res.id }
        }),
        async listDeposits(currency, start) {
            const rows = await history('deposit', currency, start)
            const pendingRows = rows.filter(x => status(x.status) === 'PENDING')
            const accounts = pendingRows.length ? await thisAccounts(currency!) : []
            const available = (kind: 'main' | 'trade') => raw(accounts.find(a => a.type === kind)?.available ?? '0', 18)
            const ledger = pendingRows.length ? await fundingLedger(currency!, start ?? Date.now() - 3600000) : []
            return { items: rows.map(x => {
                const pending = status(x.status) === 'PENDING'
                const size = raw(x.size, 18)
                const created = Number(x.createdTime ?? 0)
                // Pending counts as credited only when this record's own size appears as a funding deposit
                // at or after its createdTime, and that size is already available in trade or main.
                const booked = ledger.some(row => row.coin === x.coin && /deposit/i.test(row.type ?? row.groupType ?? '') &&
                    raw(String(row.amount ?? '0').replace(/^-/, ''), 18) === size && Number(row.ts ?? 0) + 60_000 >= created)
                const credited = pending && size > 0n && booked && (available('trade') >= size || available('main') >= size)
                return {
                    currency: x.coin, address: x.toAddress, amount: x.size, walletTxId: txId(x) ?? '',
                    status: credited ? 'SUCCESS' : status(x.status),
                }
            }) }
        },
        async listWithdrawals(currency, start) {
            const rows = await history('withdrawal', currency, start)
            return { items: rows.map(x => ({
                id: x.orderId, currency: x.coin, address: x.toAddress, amount: x.size, walletTxId: txId(x) ?? '', chain: 'sui',
                ...(x.clientOid ? { clientOid: x.clientOid } : {}),
                status: status(x.status),
            })) }
        },
    }
}
