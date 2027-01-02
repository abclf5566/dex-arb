import { decimal, isDecimal, scaledUnits } from '../core/amounts.ts'
import { acquirePathLock } from '../core/concurrency.ts'
import { tradeWallet } from '../core/walletAddress.ts'
import { appendTransition, loadRecords, type LedgerRecord } from '../core/ledger.ts'
import { canonicalCoinTypeMatches } from '../strategies/kucoin-sui-arb/tokens.ts'
import type { ReconcilePorts } from './reconcile.ts'

const units = (v: string, d: number) => scaledUnits(v, d, false)
const signed = (n: bigint, d: number) => n < 0n ? '-' + decimal(-n, d) : decimal(n, d)

function heldSui(last: LedgerRecord) {
    const held = last.knownMovements?.cexSui
    if (held?.startsWith('-') && isDecimal(held.slice(1))) return 0n
    if (isDecimal(held)) return units(held, 9)
    return last.suiDeltaRaw && /^-?\d+$/.test(last.suiDeltaRaw) ? BigInt(last.suiDeltaRaw) : 0n
}

function sellOrders(tradeId: string, orders: Record<string, string>) {
    const entries = Object.entries(orders)
    if (!entries.length) throw Error('correction_order_required')
    return entries.map(([key, id]) => {
        const [market, oid, extra] = key.split(':')
        if (market !== 'SUI' || !oid || extra !== undefined || !id) throw Error('invalid_order_mapping:' + key)
        if (oid !== tradeId && !oid.startsWith(tradeId + '-')) throw Error('order_client_oid_mismatch:' + oid)
        return { oid, id }
    })
}

function buyOrders(rows: LedgerRecord[]) {
    const buys = new Map<string, string | undefined>()
    let placed: string | undefined
    for (const r of rows) {
        if (r.state === 'kucoin_order_placed') {
            placed = r.reference
            if (placed && !buys.has(placed)) buys.set(placed, undefined)
        }
        if (r.state === 'kucoin_order_filled' && placed && r.reference) buys.set(placed, r.reference)
    }
    return buys
}

async function verify(rows: LedgerRecord[], p: ReconcilePorts, sells: ReturnType<typeof sellOrders>) {
    const first = rows[0]
    if (!first.assetId) throw Error('asset_unknown')
    const token = await p.asset(first.symbol, first.assetId)
    if (!canonicalCoinTypeMatches(token.coinType, first.assetId)) throw Error('identity')
    const blockers: string[] = [], evidence: string[] = [], sellOrderIds: string[] = []
    const seen = new Set<string>()
    let buyCost = 0n, netSellUsdt = 0n, totalSoldSui = 0n, suiFees = 0n

    async function check(oid: string, id: string | undefined, side: 'buy' | 'sell') {
        const { market, currency, decimals } = side === 'buy' ? token : { market: 'SUI-USDT', currency: 'SUI', decimals: 9 }
        const o = await p.order(market, oid, id)
        if (!o) return blockers.push('order_not_found:' + oid)
        if ((id !== undefined && o.id !== id) || (o.clientOid !== undefined && o.clientOid !== oid) ||
            o.symbol !== market || o.side !== side || seen.has(o.id)) return blockers.push('order_mismatch:' + oid)
        seen.add(o.id)
        if (o.isActive !== false) return blockers.push('order_active:' + oid)
        const size = units(o.dealSize, decimals), funds = units(o.dealFunds, 18)
        evidence.push(['order', o.id, side, o.dealSize, currency, 'for', o.dealFunds, 'USDT fee', o.fee, o.feeCurrency].join(' '))
        if (size <= 0n || funds <= 0n) return blockers.push('order_unfilled:' + oid)
        if (side === 'sell' && o.size !== undefined && size < units(o.size, 9)) return blockers.push('order_partially_filled:' + oid)
        const fee = units(o.fee, 18)
        if (fee > 0n && o.feeCurrency !== 'USDT' && o.feeCurrency !== currency) return blockers.push('unsupported_fee:' + o.feeCurrency)
        const usdtFee = o.feeCurrency === 'USDT' ? fee : 0n
        const baseFee = o.feeCurrency === currency ? units(o.fee, decimals) : 0n
        if (side === 'buy') {
            if (baseFee > size) return blockers.push('negative_inventory')
            buyCost += funds + usdtFee
            return
        }
        if (rows.some(r => r.correctionOrderId === o.id || r.knownMovements?.sellOrderId === o.id ||
            (r.recordType === 'settlement_correction' && r.reference?.split(',').includes(o.id))))
            return blockers.push('duplicate_settlement_correction:' + o.id)
        sellOrderIds.push(o.id)
        netSellUsdt += funds - usdtFee
        totalSoldSui += size
        suiFees += baseFee
    }

    const buys = buyOrders(rows)
    if (!buys.size) blockers.push('buy_order_missing')
    for (const [oid, id] of buys) await check(oid, id, 'buy')
    for (const { oid, id } of sells) await check(oid, id, 'sell')
    const remaining = heldSui(rows.at(-1)!) - totalSoldSui - suiFees
    return { blockers, evidence, usdt: netSellUsdt - buyCost, netSellUsdt, totalSoldSui,
        unsoldDustRaw: remaining > 0n ? remaining : 0n, reference: sellOrderIds.join(',') }
}

export async function correctSettledTrade(file: string, tradeId: string, connect: (row: LedgerRecord) => ReconcilePorts | Promise<ReconcilePorts>,
    input: { orders: Record<string, string>; reason: string }, confirm = false) {
    const read = () => loadRecords(file).filter(r => r.tradeId === tradeId && r.dryRun === false)
    const initial = read()
    if (!initial.length) throw Error('trade_not_found')
    const reason = input.reason.trim()
    if (!reason) throw Error('invalid_correction_reason')
    if (initial.some(r => r.path !== 1)) throw Error('correction_requires_path1')
    const lock = confirm ? acquirePathLock(file + '.path' + initial[0].path + '.lock') : undefined
    try {
        const rows = lock ? read() : initial
        if (rows.length !== initial.length) throw Error('ledger_changed')
        const first = rows[0], last = rows.at(-1)!
        if (last.state !== 'settled' || !Number.isFinite(last.realizedUsd)) throw Error('correction_requires_settled')
        const sells = sellOrders(tradeId, input.orders)
        const identity = tradeWallet(rows)
        const ports = await connect({ ...first, ...identity })
        const { blockers, evidence, usdt, netSellUsdt, totalSoldSui, unsoldDustRaw, reference } = await verify(rows, ports, sells)
        const report = { tradeId, blockers, evidence }
        if (blockers.length) return { ...report, status: 'blocked' as const, proposal: null }

        const realizedUsd = Number(usdt) / 1e18, previousRealizedUsd = last.realizedUsd!
        const unsoldSuiDust = decimal(unsoldDustRaw, 9)
        const record: LedgerRecord = {
            ...identity, assetId: last.assetId ?? first.assetId, path: 1, tradeId, symbol: last.symbol, usd: last.usd,
            dryRun: false, at: Math.max(Date.now(), last.at + 1), state: 'settled', outcome: 'reconciled', disposition: 'return_to_cex',
            recordType: 'settlement_correction', reason: 'settlement_correction', detail: 'settlement_correction: ' + reason,
            reference, realizedUsd, realizedBps: realizedUsd / first.usd * 10000,
            ...(unsoldDustRaw > 0n ? { remainingSize: unsoldSuiDust } : {}),
            supersedes: { at: last.at, state: last.state, realizedUsd: previousRealizedUsd, ...(last.reference ? { reference: last.reference } : {}) },
            previousRealizedUsd, correctionOrderId: reference, correctionReason: reason,
            knownMovements: {
                usdtDelta: signed(usdt, 18), netSellUsdt: signed(netSellUsdt, 18), soldSui: decimal(totalSoldSui, 9),
                unsoldSuiDust, sellOrderId: reference, previousRealizedUsd: String(previousRealizedUsd),
            },
        }
        if (!lock) return { ...report, status: 'preview' as const, proposal: record }
        if (read().length !== rows.length) throw Error('ledger_changed')
        lock.assertLock()
        appendTransition(record, file)
        return { ...report, status: 'written' as const, record }
    } finally { lock?.release() }
}
