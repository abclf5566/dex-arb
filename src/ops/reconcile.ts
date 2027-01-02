import { decimal, scaledUnits } from '../core/amounts.ts'
import { acquirePathLock } from '../core/concurrency.ts'
import { appendTransition, isTerminal, loadRecords, type LedgerRecord } from '../core/ledger.ts'
import { ONCHAIN_TX_FAILED_GAS_ONLY } from '../core/outcome.ts'
import type { ExchangePort, Order } from '../core/ports.ts'
import { matchesDepositDigest } from '../execution/corridor/engineHelpers.ts'
import { failedTxGasOnlyDelta, normalizeSuiTxDigest, receivedFromTxReceipt, type TxReceipt } from '../execution/corridor/suiChecks.ts'
import { normalizeSuiHexAddress, tradeWallet } from '../core/walletAddress.ts'
import { SUI_TOKEN, canonicalCoinTypeMatches } from '../strategies/kucoin-sui-arb/tokens.ts'

type Withdrawal = Awaited<ReturnType<ExchangePort['listWithdrawals']>>['items'][number] & { fee?: string; withdrawFee?: string }
type Asset = { currency: string; market: string; coinType: string; decimals: number; lotRaw?: bigint }
// Read-only by construction: no order, transfer, withdrawal or address-creation capability.
export interface ReconcilePorts {
    owner: string
    asset: (symbol: string, assetId: string) => Promise<Asset>
    order: (market: string, clientOid: string, id?: string) => Promise<Order | null>
    deposits: ExchangePort['listDeposits']; withdrawals: ExchangePort['listWithdrawals']
    receipt: (digest: string) => Promise<TxReceipt | null>
    price: (currency: string, at: number) => Promise<number>
}
type Evidence = { orders?: Record<string, string>; txs?: string[]; withdrawals?: string[]; maxDustUsd?: number }
type Proposal = Pick<LedgerRecord, 'state' | 'reason' | 'detail' | 'reference' | 'disposition' | 'realizedUsd' | 'realizedBps' |
    'suiDeltaRaw' | 'remainingSize' | 'dustRaw' | 'knownMovements' | 'outcome'>

const NATIVE: Asset = { currency: 'SUI', market: 'SUI-USDT', coinType: SUI_TOKEN.coinType, decimals: 9 }
const orderStates: Record<string, 'buy' | 'sell'> = { kucoin_order_placed: 'buy', kucoin_sell_submitted: 'sell', kucoin_sui_buy_submitted: 'buy' }
const units = (v: string, d: number) => scaledUnits(v, d, false)
const value = (n: bigint, d: number) => Number(n) / 10 ** d
const signed = (n: bigint, d: number) => (n < 0n ? '-' : '') + decimal(n < 0n ? -n : n, d)

function tradeRows(file: string, tradeId: string) {
    const rows = loadRecords(file).filter(r => r.tradeId === tradeId && r.dryRun === false)
    if (!rows.length) throw Error('trade_not_found')
    return rows
}

async function propose(rows: LedgerRecord[], p: ReconcilePorts, ev: Evidence) {
    const first = rows[0], last = rows.at(-1)!, { path, tradeId, usd } = first
    if (!first.assetId) throw Error('asset_unknown')
    const token = await p.asset(first.symbol, first.assetId)
    if (!canonicalCoinTypeMatches(token.coinType, first.assetId)) throw Error('identity')
    const owner = normalizeSuiHexAddress(p.owner)
    const blockers: string[] = [], evidence: string[] = []
    const has = (s: string) => rows.some(r => r.state === s)
    const ref = (s: string) => rows.find(r => r.state === s)?.reference
    let usdt = 0n, sui = 0n, moved = false, manual = false, reference = last.reference
    const held = { cex: 0n, wallet: 0n }, cexSui = { n: 0n }
    const cexAdd = (a: Asset, n: bigint) => { if (a === NATIVE) { sui += n; cexSui.n += n } else held.cex += n }
    const receipts = new Map<string, TxReceipt>()
    const read = async (digest: string) => {
        const r = receipts.get(digest) ?? await p.receipt(digest)
        if (!r) blockers.push('receipt_unavailable:' + digest)
        else receipts.set(digest, r)
        return r
    }

    const orders = new Map<string, { a: Asset; side?: 'buy' | 'sell'; id?: string }>()
    for (const r of rows) {
        const side = orderStates[r.state]
        if (!side || !r.reference) continue
        // The SUI buyback is also recorded as kucoin_order_placed under the same clientOid. Keep that order on SUI-USDT.
        const buyback = r.reference.endsWith('-buy-sui')
        const native = buyback || r.state === 'kucoin_sui_buy_submitted' || (path === 1 && side === 'sell')
        const filled = r.state === 'kucoin_order_placed' && !buyback ? ref('kucoin_order_filled') : undefined
        orders.set(r.reference, { a: native ? NATIVE : token, side, id: filled })
    }
    for (const [key, id] of Object.entries(ev.orders ?? {})) {
        const [market, oid] = key.includes(':') ? key.split(':') : ['', key]
        const known = orders.get(oid)
        if (known) known.id = id
        else {
            const a = market === 'SUI' ? NATIVE : market === token.currency ? token : undefined
            if (!a) throw Error('invalid_order_mapping:' + key)
            orders.set(oid, { a, id })
            manual = true
        }
    }
    const fillPrices = new Map<Asset, number>(), seen = new Set<string>()
    async function priceFor(a: Asset) {
        try {
            const price = await p.price(a.currency, last.at)
            if (price > 0 && Number.isFinite(price)) return price
        } catch { /* Fall back only to a verified fill for this asset. */ }
        const fill = fillPrices.get(a) ?? 0
        if (!(fill > 0) || !Number.isFinite(fill)) throw Error('historical_price_unavailable')
        return fill
    }
    let sellBackFilled = false
    for (const [oid, { a, side, id }] of orders) {
        const o = await p.order(a.market, oid, id)
        if (!o) { blockers.push('order_not_found:' + oid); continue }
        if ((id && o.id !== id) || (o.clientOid !== undefined && o.clientOid !== oid) || o.symbol !== a.market ||
            !['buy', 'sell'].includes(o.side) || (side && o.side !== side) || seen.has(o.id)) { blockers.push('order_mismatch:' + oid); continue }
        seen.add(o.id)
        if (o.isActive !== false) { blockers.push('order_active:' + oid); continue }
        const size = units(o.dealSize, a.decimals), funds = units(o.dealFunds, 18)
        evidence.push(['order', o.id, o.side, o.dealSize, a.currency, 'for', o.dealFunds, 'USDT fee', o.fee, o.feeCurrency].join(' '))
        if (size > 0n && funds > 0n) {
            fillPrices.set(a, Number(o.dealFunds) / Number(o.dealSize))
            if (a === NATIVE && o.side === 'sell') sellBackFilled = true
        }
        if (size === 0n && funds === 0n) continue
        moved = true
        const sign = o.side === 'buy' ? 1n : -1n
        cexAdd(a, sign * size)
        usdt -= sign * funds
        if (units(o.fee, 18) > 0n) {
            if (o.feeCurrency === 'USDT') usdt -= units(o.fee, 18)
            else if (o.feeCurrency === a.currency) cexAdd(a, -units(o.fee, a.decimals))
            else blockers.push('unsupported_fee:' + o.feeCurrency)
        }
    }

    // Withdrawals: the engine's own, found by ID or remark, plus operator-supplied IDs.
    const out = path === 1 ? token : NATIVE
    const attempted = has(path === 1 ? 'kucoin_withdraw_transfer_pending' : 'kucoin_sui_transfer_pending')
    const ownId = ref('withdrawal_submitted')
    const extra = new Set(ev.withdrawals ?? []), withdrawalDigests = new Set<string>()
    let returnDigest: string | undefined
    if (attempted || ownId || extra.size) {
        let found = false
        for (const a of extra.size ? [token, NATIVE] : [out]) {
            for (const w of (await p.withdrawals(a.currency, first.at)).items as Withdrawal[]) {
                const own = a === out && (ownId ? w.id === ownId : w.remark === tradeId || w.clientOid === tradeId)
                if (!own && !extra.has(w.id)) continue
                if (own) found = true
                else {
                    extra.delete(w.id)
                    // A withdrawal submitted just before a crash has no recorded ID; the operator identifies it.
                    if (!ownId && attempted && a === out && !found) found = true
                    else manual = true
                }
                evidence.push('withdrawal ' + w.id + ' ' + w.amount + ' ' + a.currency + ' ' + w.status)
                if (w.currency !== a.currency || !w.address || normalizeSuiHexAddress(w.address) !== owner) {
                    blockers.push('withdrawal_mismatch:' + w.id); continue
                }
                if (['FAILURE', 'FAILED', 'CANCELLED'].includes(w.status)) continue
                if (w.status !== 'SUCCESS') { blockers.push('withdrawal_pending:' + w.id); continue }
                const digest = normalizeSuiTxDigest(w.walletTxId)
                if (!digest) { blockers.push('withdrawal_tx_unknown:' + w.id); continue }
                const r = await read(digest)
                if (!r) continue
                const got = receivedFromTxReceipt(r, owner, a.coinType), amount = units(w.amount, a.decimals)
                if (got <= 0n || got > amount) { blockers.push('withdrawal_mismatch:' + w.id); continue }
                if (own && ownId) returnDigest = digest
                withdrawalDigests.add(digest)
                // Some venues report the net amount with the fee beside it.
                const fee = w.fee ?? w.withdrawFee
                cexAdd(a, -(got === amount && fee ? amount + units(fee, a.decimals) : amount))
                if (a === NATIVE) sui += got
                else held.wallet += got
                moved = true
            }
        }
        if ((attempted || ownId) && !found) blockers.push('withdrawal_not_found:' + (ownId ?? tradeId))
        for (const id of extra) blockers.push('withdrawal_not_found:' + id)
    }

    if (last.state === 'settled' && !returnDigest && !blockers.length) blockers.push('withdrawal_receipt_missing')

    const digests = new Set<string>()
    for (const r of rows) {
        if (!['sui_swap_confirmed', 'sui_deposit_submitted', 'kucoin_deposit_credited', 'manual_reconcile_required', 'failed'].includes(r.state)) continue
        const d = normalizeSuiTxDigest(r.reference)
        if (d) digests.add(d)
    }
    if (path === 2) for (const r of rows) {
        const d = normalizeSuiTxDigest(r.knownMovements?.depositTransferDigest)
        if (d) digests.add(d)
    }
    for (const t of ev.txs ?? []) {
        const d = normalizeSuiTxDigest(t)
        if (!d) throw Error('invalid_tx:' + t)
        digests.add(d)
    }
    const into = path === 1 ? NATIVE : token
    let gasOnly = 0, deposits = 0
    const depositList = digests.size ? (await p.deposits(into.currency, first.at)).items : []
    for (const d of digests) {
        if (withdrawalDigests.has(d)) continue
        const r = await read(d)
        if (!r) continue
        const gas = failedTxGasOnlyDelta(r, owner)
        if (gas !== undefined) { sui += gas; gasOnly++; evidence.push('tx ' + d + ' FAILURE gas ' + gas); continue }
        if (r.status !== 'SUCCESS') { blockers.push('tx_unexplained:' + d); continue }
        let touched = false
        for (const c of r.balanceChanges) {
            if (normalizeSuiHexAddress(c.owner) !== owner || c.amount === 0n) continue
            touched = true
            if (canonicalCoinTypeMatches(c.coinType, NATIVE.coinType)) sui += c.amount
            else if (canonicalCoinTypeMatches(c.coinType, token.coinType)) held.wallet += c.amount
            else blockers.push('tx_foreign_asset:' + d)
        }
        if (!touched) { blockers.push('tx_unexplained:' + d); continue }
        moved = true
        reference = d
        evidence.push('tx ' + d + ' SUCCESS')
        const dep = depositList.find(x => x.currency === into.currency && matchesDepositDigest(x.walletTxId, d))
        if (!dep) {
            if (rows.some(x => x.reference === d && ['sui_deposit_submitted', 'kucoin_deposit_credited'].includes(x.state)))
                blockers.push('deposit_not_found:' + d)
            continue
        }
        evidence.push('deposit ' + d + ' ' + dep.amount + ' ' + into.currency + ' ' + dep.status)
        if (dep.status !== 'SUCCESS') { blockers.push('deposit_pending:' + d); continue }
        cexAdd(into, units(dep.amount, into.decimals))
        deposits++
    }
    if (has('sui_swap_submitted') && !digests.size) blockers.push('swap_tx_unknown')
    if (has('sui_deposit_submitted') && !deposits && !blockers.some(b => b.startsWith('deposit_'))) blockers.push('deposit_not_found')
    // Earlier unwind slices are not in the ledger; the operator must supply them.
    const sold = /soldRaw=(\d+)/.exec(last.detail ?? '')
    if (path === 1 && sold && BigInt(sold[1]) > 0n && !ev.txs?.length) blockers.push('unwind_slices_missing')

    const left = held.cex + held.wallet, { currency, decimals } = token
    const remaining = { currency, total: signed(left, decimals), cex: signed(held.cex, decimals), wallet: signed(held.wallet, decimals) }
    if (held.cex < 0n || held.wallet < 0n) blockers.push('negative_inventory')
    if (left > 0n && !(token.lotRaw !== undefined && left < token.lotRaw)) {
        const dust = value(left, decimals) * await priceFor(token)
        if (!(dust <= (ev.maxDustUsd ?? 0.05))) blockers.push('inventory_remaining')
    }
    const report = { tradeId, path, symbol: first.symbol, lastState: last.state, events: rows.length, evidence, remaining, blockers }
    const pendingSell = () => ({
        ...report, blockers: [...blockers, 'sell_back_pending'], proposal: null, estimateUsd: null,
        recovery: 'Path 1 cannot use --resume-trade-id (Path 2 only). After selling SUI on the exchange, ' +
            'rerun reconcile with --order SUI:<clientOid>=<orderId>.',
    })
    const returned = path === 1 && deposits > 0
    if (returned && !sellBackFilled) return pendingSell()
    const price = await priceFor(NATIVE)
    if (returned && cexSui.n > 0n && value(cexSui.n, 9) * price > (ev.maxDustUsd ?? 0.05)) return pendingSell()
    const realizedUsd = returned ? value(usdt, 18) : value(usdt, 18) + value(sui, 9) * price
    const knownMovements = { usdtDelta: signed(usdt, 18), suiPriceUsd: String(price), pricedAt: String(last.at), cexSui: signed(cexSui.n, 9) }
    const aborted = !moved, dustRaw = !aborted && left > 0n ? remaining.total : undefined
    const disposition = returned ? 'return_to_cex' : manual ? 'manual_reconcile_liquidated'
        : path === 2 ? (withdrawalDigests.size ? 'replenish_native' : 'manual_reconcile_liquidated') : 'retain_native'
    const originalFailure = last.detail ?? last.reason
    const proposal: Proposal = {
        state: aborted ? 'aborted' : 'settled', outcome: 'reconciled', reason: aborted && gasOnly ? ONCHAIN_TX_FAILED_GAS_ONLY : 'reconciled',
        detail: 'reconciled from ' + last.state + (originalFailure ? ': ' + originalFailure : ''),
        ...(reference ? { reference } : {}), ...(aborted ? {} : { disposition }),
        realizedUsd, realizedBps: realizedUsd / usd * 10000, suiDeltaRaw: String(sui), remainingSize: remaining.total, knownMovements,
        ...(dustRaw ? { dustRaw } : {}),
    }
    return { ...report, proposal: blockers.length ? null : proposal, estimateUsd: realizedUsd, returnDigest }
}

export async function reconcile(file: string, tradeId: string, connect: (row: LedgerRecord) => ReconcilePorts | Promise<ReconcilePorts>,
    ev: Evidence = {}, confirm = false) {
    const rows = tradeRows(file, tradeId), last = rows.at(-1)!
    const correction = last.state === 'settled' && last.path === 2
    if ((isTerminal(last) && !correction) || rows.some(r => r.recordType === 'settlement_correction'))
        return { tradeId, status: 'already_closed', record: last }
    const lock = confirm ? acquirePathLock(file + '.path' + last.path + '.lock') : undefined
    try {
        if (lock && tradeRows(file, tradeId).length !== rows.length) throw Error('ledger_changed')
        const identity = tradeWallet(rows)
        const report = await propose(rows, await connect({ ...rows[0], ...identity }), ev)
        if (!correction && !lock) return { ...report, status: 'preview' }
        if (!report.proposal) return { ...report, status: 'blocked' }
        const { path, symbol, usd, assetId } = last
        const record: LedgerRecord = { ...report.proposal, path, tradeId, symbol, usd, dryRun: false, ...identity, assetId, at: Date.now() }
        if (correction) {
            const { at, state, realizedUsd, reference } = last
            if (!Number.isFinite(realizedUsd)) throw Error('invalid_settlement')
            if (record.suiDeltaRaw === last.suiDeltaRaw) return { ...report, status: 'unchanged', proposal: null }
            record.recordType = record.reason = 'settlement_correction'
            record.correctionOrderId = report.returnDigest
            record.correctionReason = 'path2_return_receipt_correction'
            record.supersedes = { at, state, realizedUsd: realizedUsd!, reference }
            record.previousRealizedUsd = realizedUsd
            record.disposition = last.disposition
            if (!lock) return { ...report, status: 'correction_preview', proposal: record }
        }
        lock!.assertLock()
        if (tradeRows(file, tradeId).length !== rows.length) throw Error('ledger_changed')
        appendTransition(record, file)
        return { ...report, status: 'written', record }
    } finally { lock?.release() }
}
