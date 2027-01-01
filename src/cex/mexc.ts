import { mexcApi, mexcMarkets, mexcCurrencies, mexcSpotPairs, mexcPair, mexcPlace, MEXC_SUI_NETWORK, type MexcInvoke } from './mexcApi.ts'
import { contextualOrders, orderRules, type SpotExchange } from './baseExchange.ts'
import { hasCredentials } from './ccxtFactory.ts'
import { ExchangeError } from './errors.ts'
import { spotSymbol } from './unified.ts'
import { suiTransfers, type AddressOptions } from '../adapters/sui.ts'
import { decimal, raw } from '../core/amounts.ts'
import type { Corridor } from '../core/corridors.ts'
import type { Order } from '../core/ports.ts'
import { resolveSuiTargets, validate, type Discovery } from '../execution/corridor/discovery.ts'

type Asset = { asset: string; free: string; locked: string }
type Address = { coin?: string; network?: string; netWork?: string; address?: string; memo?: string }
type History = Address & { status: string | number; amount?: string; transHash?: string; txId?: string; id?: string }

export async function discoverMexc(options: Discovery = {}, injected?: MexcInvoke) {
    const { symbols = 'ALL', decimalsCache = new Map(), includeSuspended = true, fetch: request, proxyUrl } = options
    validate(symbols)
    if (!injected && !hasCredentials('mexc')) throw Error('mexc_credentials_missing')
    const invoke = injected ?? mexcApi(false, request, { proxyUrl })
    const [currencies, pairs] = await Promise.all([mexcCurrencies(invoke), mexcSpotPairs(invoke)])
    return resolveSuiTargets(currencies, new Set(pairs), symbols, includeSuspended, decimalsCache, request)
}

function historyStatus(deposit: boolean, status: string) {
    if (deposit) return status === '5' ? 'SUCCESS' : 'PENDING'
    if (status === '7') return 'SUCCESS'
    if (status === '8') return 'FAILED'
    return status === '9' ? 'CANCELLED' : 'PENDING'
}

export function mexc(profile: Corridor, options: AddressOptions, injected?: MexcInvoke): SpotExchange {
    if (profile.account !== 'spot' || profile.chain !== 'sui') throw Error('unsupported_account')
    const invoke = injected ?? mexcApi(options.live, undefined, { proxyUrl: options.proxyUrl })
    const markets = mexcMarkets(invoke, options.live || !!injected || hasCredentials('mexc'))

    async function history(deposit: boolean, currency?: string, start?: number) {
        if (!currency) throw Error('missing_currency')
        const since = start === undefined ? undefined : Math.max(0, start - 60_000)
        const rows = await invoke('read', api => deposit
            ? api.fetchDeposits(currency, since, 100) : api.fetchWithdrawals(currency, since, 100))
        return rows.flatMap(row => {
            const info = row.info as History
            const network = info.netWork || info.network || row.network
            if (network?.toUpperCase() !== MEXC_SUI_NETWORK || (info.coin?.split('-')[0] ?? row.currency) !== currency) return []
            return [{
                id: row.id || info.id || '', currency, address: info.address || row.address || '', chain: 'sui',
                amount: String(info.amount ?? row.amount ?? ''), walletTxId: info.transHash || info.txId || row.txid || '',
                status: historyStatus(deposit, String(info.status)),
            }]
        })
    }

    const isDecimal = (value: unknown): value is string => typeof value === 'string' && /^\d+(?:\.\d+)?$/.test(value)

    async function tradeFee(orderId: string, pair: string) {
        for (let attempt = 0; attempt < 3; attempt++) {
            if (attempt) {
                if ('sleep' in options && typeof options.sleep === 'function') await options.sleep(100)
                else await new Promise(resolve => setTimeout(resolve, 100))
            }
            const trades = await invoke('read', api => api.fetchOrderTrades(orderId, spotSymbol(api, pair)))
            const fills = trades.map(t => t.info).filter(info => info?.orderId === orderId)
            if (!fills.length || fills.some(f => !isDecimal(f.commission) ||
                typeof f.commissionAsset !== 'string' || !f.commissionAsset.trim())) continue
            const feeCurrency = fills[0].commissionAsset
            if (fills.some(f => f.commissionAsset !== feeCurrency)) throw Error('mexc_mixed_fee_assets')
            const scale = fills.reduce((max, f) => Math.max(max, f.commission.split('.')[1]?.length ?? 0), 0)
            const total = fills.reduce((sum, f) => sum + raw(f.commission, scale), 0n)
            return { fee: decimal(total, scale), feeCurrency }
        }
        throw Error('mexc_fee_unavailable')
    }

    async function lookup(symbol: string, oid: string, id?: string): Promise<Order> {
        const pair = mexcPair(symbol)
        const x = await invoke('lookup', api => api.fetchOrder(id ?? '', spotSymbol(api, pair), id ? {} : { clientOrderId: oid }))
        if (!x.id || id && x.id !== id || x.clientOrderId !== oid || x.info?.symbol !== pair ||
            !['open', 'closed', 'canceled'].includes(x.status ?? '') || !x.side || !x.type) throw Error('mexc_order_mismatch')
        const byCost = x.type === 'market' && x.side === 'buy'
        const dealSize = String(x.info.executedQty ?? x.filled ?? '')
        let fee = '0', feeCurrency = x.fee?.currency ?? ''
        if (isDecimal(dealSize) && /[1-9]/.test(dealSize)) {
            const cost = String(x.fee?.cost ?? '')
            if (feeCurrency.trim() && isDecimal(cost)) fee = cost
            else ({ fee, feeCurrency } = await tradeFee(x.id, pair))
            if (feeCurrency === 'MX' || (feeCurrency !== 'USDT' && feeCurrency + 'USDT' !== pair))
                throw Error('mexc_unsupported_fee_asset')
        }
        return {
            id: x.id, clientOid: oid, symbol, side: x.side, type: x.type, isActive: x.status === 'open',
            ...(x.type === 'limit' ? { timeInForce: x.timeInForce } : {}),
            ...(byCost ? { funds: x.info.origQuoteOrderQty } : { size: x.info.origQty }),
            dealSize, dealFunds: String(x.info.cummulativeQuoteQty ?? x.cost ?? ''), fee, feeCurrency,
        }
    }
    const orders = contextualOrders('mexc', options.live, markets.market, lookup, order => mexcPlace(invoke, order), options.onLookupMiss)
    // Snap before contextualOrders checks the order against the same planning snapshot.
    const rules = orderRules(orders.market, options.live)

    return {
        singleAccount: true,
        ...markets,
        ...orders,
        market: rules.market,
        async placeOrder(order) {
            if (!options.live) throw Error('mexc_private_disabled')
            return orders.placeOrder((await rules.prepare(order)).snapped)
        },
        async getAccounts(currency) {
            if (!currency) throw Error('missing_currency')
            const balance = await invoke('read', api => api.fetchBalance({ type: 'spot' }))
            const rows = (balance.info as { balances: Asset[] }).balances
            return rows.filter(x => x.asset === currency).map(x => ({
                currency, type: 'main' as const, available: x.free, balance: decimal(raw(x.free, 18) + raw(x.locked, 18), 18),
            }))
        },
        async innerTransfer() { throw Error('mexc_single_account_no_transfer') },
        ...suiTransfers(options, 1, async currency => {
            // raw-endpoint: GET existing addresses by coin only. Filtering by SUI could exclude "Sui".
            const rows: Address[] = await invoke('read', api => api.spotPrivateGetCapitalDepositAddress({ coin: currency }))
            let best: { address: string; normalized: string } | undefined
            for (const { network, netWork, coin, memo, address } of rows) {
                if (![network, netWork].some(n => n?.toUpperCase() === MEXC_SUI_NETWORK)) continue
                if ((coin && coin !== currency) || memo || !address) continue
                const normalized = address.toLowerCase().replace(/^0x/, '').padStart(64, '0')
                if (!best || normalized < best.normalized || (normalized === best.normalized && address < best.address))
                    best = { address, normalized }
            }
            return best?.address
        }, async x => {
            if (!options.live) throw Error('mexc_private_disabled')
            const { memo } = x as typeof x & { memo?: string }
            try {
                const tx = await invoke('write', api => api.withdraw(x.currency, Number(x.amount), x.address, {
                    netWork: MEXC_SUI_NETWORK, ...(memo ? { tag: memo } : {}),
                }))
                return { id: tx.id }
            } catch (error) {
                if (error instanceof ExchangeError && error.code === '10212')
                    throw Error('mexc_withdraw_address_not_whitelisted (code=10212)')
                throw error
            }
        }),
        async listDeposits(currency, start) { return { items: await history(true, currency, start) } },
        async listWithdrawals(currency, start) { return { items: await history(false, currency, start) } },
    }
}
