import { withTempDir } from './tempDir.ts'
import test, { type TestContext } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { reconcile, type ReconcilePorts } from '../src/ops/reconcile.ts'
import { unifiedPnl } from '../src/dashboard/unifiedPnl.ts'
import { acquirePathLock } from '../src/core/concurrency.ts'
import { lintLedger, loadRecords, parseRecords, type LedgerRecord } from '../src/core/ledger.ts'
import type { Order } from '../src/core/ports.ts'
import type { TxReceipt } from '../src/execution/corridor/suiChecks.ts'

const TURBOS = '0x5d1f47ea69bb0de31c313d7acf89b890dbb8991ea8e03c6c355171f84bb1ba4a::turbos::TURBOS'
const SUI = '0x2::sui::SUI'
const owner = '0x' + 'a'.repeat(64), venue = '0x' + 'b'.repeat(64)
const GAS = '5b529949cf5f9685d8d95a37', UNWIND = 'e0c8eebfa45ab3cda3720345', PARTIAL = '41157866dc833dbccd422988'
const FAILED_TX = 'BMhLNGCRD5DLwS5R4P6f3RdjLheBQq29zyzeEDGLUfdM', UNWIND_TX = 'CRynWvQD2LiG7GEqr8ynWMn8kWrURXQqUD35FGBH8s1x'
const DEPOSIT_TX = 'FHq1d25ugw9oXv4iJgVXP95LUsb3n6avi92SFscRYCGQ', RETURN_TX = 'G2LcpUrNzQgRYGqasFJmX5XNsS1tcoQu27cySE74rQ5p'
const BYBIT = 'cl2-9adde3b8835ee51e986f'
const ARRIVAL_TX = '2'.repeat(44)

// Real TURBOS incidents up to the point they needed reconciliation.
const incidents: Record<string, { path: 1 | 2; usd: number; corridorId: string; events: object[] }> = {
    [BYBIT]: { path: 2, usd: 10, corridorId: 'bybit-sui', events: [
        { state: 'planned', at: 1798899110000 },
        { state: 'sui_swap_confirmed', reference: DEPOSIT_TX, at: 1798899111000 },
        { state: 'kucoin_sui_buy_submitted', reference: BYBIT + '-buy-sui', at: 1798899113000 },
        { state: 'withdrawal_submitted', reference: '271956524', at: 1798899114000 },
        { state: 'manual_reconcile_required', reason: 'poll_timeout', at: 1798899214000 },
    ] },
    'e0c8eebfa45ab3cda3720345': { path: 1, usd: 14.51, corridorId: 'gate-sui', events: [
        {"edgeBps":118.2279393521712,"state":"planned","at":1798492732573},
        {"reference":"e0c8eebfa45ab3cda3720345-buy","state":"kucoin_order_placed","at":1798492735094},
        {"reference":"1189333693832","state":"kucoin_order_filled","at":1798492735248},
        {"state":"kucoin_withdraw_transfer_pending","at":1798492735251},
        {"reference":"w106778980","state":"withdrawal_submitted","at":1798492736723},
        {"state":"withdrawal_confirmed_onchain","at":1798492779726},
        {"state":"sui_swap_submitted","at":1798492784111},
        {reason:'execution_failed', detail:'unwind_balance_mismatch soldRaw=0 remainingRaw=922493818000000 suiReceivedRaw=0',
            reference:UNWIND_TX, realizedUsd:-14.51, realizedBps:-10000, state:'manual_reconcile_required', at:1798492791476},
    ] },
    '41157866dc833dbccd422988': { path: 2, usd: 41.54, corridorId: 'kucoin-sui', events: [
        {"edgeBps":948.6142392874324,"state":"planned","at":1798446712531},
        {"state":"sui_swap_submitted","at":1798446715097},
        {"reference":"FHq1d25ugw9oXv4iJgVXP95LUsb3n6avi92SFscRYCGQ","state":"sui_swap_confirmed","at":1798446719616},
        {"reference":"FHq1d25ugw9oXv4iJgVXP95LUsb3n6avi92SFscRYCGQ","state":"sui_deposit_submitted","at":1798446719620},
        {"reference":"FHq1d25ugw9oXv4iJgVXP95LUsb3n6avi92SFscRYCGQ","state":"kucoin_deposit_credited","at":1798446810735},
        {"state":"kucoin_sell_transfer_pending","at":1798446810740},
        {"reference":"41157866dc833dbccd422988-sell","sellSize":"968282","state":"kucoin_sell_submitted","at":1798446811193},
        {reason:'execution_failed', detail:'sell_fill_mismatch', realizedUsd:-41.54, realizedBps:-10000,
            state:'manual_reconcile_required', at:1798446815367},
    ] },
    '5b529949cf5f9685d8d95a37': { path: 2, usd: 43.74, corridorId: 'kucoin-sui', events: [
        {"edgeBps":102.48548239597446,"state":"planned","at":1798465087360},
        {"state":"sui_swap_submitted","at":1798465090174},
        {reason:'execution_failed', detail:'invalid effects: tx_failed_or_gas', reference:FAILED_TX, realizedUsd:-43.74,
            realizedBps:-10000, state:'manual_reconcile_required', at:1798465092926},
    ] },
}

type Withdrawal = Awaited<ReturnType<ReconcilePorts['withdrawals']>>['items'][number] & { fee?: string; withdrawFee?: string }
type Deposit = Awaited<ReturnType<ReconcilePorts['deposits']>>['items'][number]
const tx = (status: string, ...changes: [string, string, bigint][]): TxReceipt =>
    ({ status, balanceChanges: changes.map(([owner, coinType, amount]) => ({ owner, coinType, amount })) })
const order = (id: string, clientOid: string, side: string, dealSize: string, dealFunds: string, fee: string, feeCurrency = 'USDT',
    symbol = 'TURBOS-USDT'): Order => ({ id, clientOid, side, dealSize, dealFunds, fee, feeCurrency, symbol, isActive: false })

function setup(t: TestContext, id: string) {
    const dir = withTempDir('reconcile-', t)
    const { events, ...base } = incidents[id]
    const file = join(dir, base.corridorId + '-exec.jsonl')
    writeFileSync(file, events.map(e => JSON.stringify({ ...e, ...base, tradeId: id, symbol: 'TURBOS', dryRun: false, assetId: TURBOS }) + '\n').join(''))
    const w = { orders: [] as Order[], deposits: [] as Deposit[], withdrawals: [] as Withdrawal[], txs: {} as Record<string, TxReceipt>,
        price: 0.55, priced: [] as number[], byClientId: true }
    const ports: ReconcilePorts = {
        owner,
        asset: async () => ({ currency: 'TURBOS', market: 'TURBOS-USDT', coinType: TURBOS, decimals: 9 }),
        order: async (_m, oid, oidId) => w.orders.find(o => oidId ? o.id === oidId : w.byClientId && o.clientOid === oid) ?? null,
        deposits: async c => ({ items: w.deposits.filter(d => d.currency === c) }),
        withdrawals: async c => ({ items: w.withdrawals.filter(d => d.currency === c) }),
        receipt: async d => w.txs[d] ?? null,
        price: async (c, at) => { w.priced.push(at); return c === 'SUI' ? w.price : 0.000015 },
    }
    const run = (ev = {}, confirm = false) => reconcile(file, id, () => ports, ev, confirm) as unknown as Promise<{
        status: string; blockers: string[]; proposal: LedgerRecord | null; record: LedgerRecord; estimateUsd: number
        remaining: { total: string; cex: string; wallet: string } }>
    return { file, w, run, last: events.at(-1) as { at: number } }
}

test('legacy execution failures expose their original reasons without changing detail or disk', async t => {
    const { file, run } = setup(t, UNWIND)
    const data = readFileSync(file, 'utf8').replace('soldRaw=0', 'soldRaw=42')
    writeFileSync(file, data)
    const last = loadRecords(file).at(-1)!
    assert.equal(last.reason, 'unwind_balance_mismatch')
    assert.equal(last.detail, 'unwind_balance_mismatch soldRaw=42 remainingRaw=922493818000000 suiReceivedRaw=0')
    assert.ok((await run()).blockers.includes('unwind_slices_missing'))
    assert.equal(readFileSync(file, 'utf8'), data)
})

test('parseRecords unwraps legacy failures only when detail is available', () => {
    const rows = ['sell_fill_mismatch', 'invalid effects: tx_failed_or_gas', '', undefined]
        .map(detail => JSON.stringify({ reason: 'execution_failed', detail }) + '\n').join('')
    assert.deepEqual(parseRecords(rows), [
        { reason: 'sell_fill_mismatch', detail: 'sell_fill_mismatch' },
        { reason: 'invalid effects: tx_failed_or_gas', detail: 'invalid effects: tx_failed_or_gas' },
        { reason: 'execution_failed', detail: '' },
        { reason: 'execution_failed' },
    ])
})

test('TURBOS gas-only failure previews as aborted, writes once on confirm and is idempotent', async t => {
    const { file, w, run, last } = setup(t, GAS)
    w.txs[FAILED_TX] = tx('FAILURE', [owner, SUI, 1_872_851n])
    w.price = 0.5505
    const before = readFileSync(file, 'utf8')
    const preview = await run()
    assert.equal(preview.status, 'preview')
    assert.equal(readFileSync(file, 'utf8'), before)
    assert.deepEqual(w.priced, [last.at])
    assert.equal(preview.proposal?.state, 'aborted')
    assert.equal(preview.proposal?.reason, 'onchain_tx_failed_gas_only')
    assert.equal(preview.proposal?.suiDeltaRaw, '1872851')
    assert.ok(Math.abs(preview.proposal!.realizedUsd! - 0.0010310044755) < 1e-12)
    const done = await run({}, true)
    assert.equal(done.status, 'written')
    assert.equal(done.record.outcome, 'reconciled')
    assert.deepEqual(lintLedger(readFileSync(file, 'utf8'), 'kucoin-sui'), [])
    const after = readFileSync(file, 'utf8')
    assert.equal((await run({}, true)).status, 'already_closed')
    assert.equal(readFileSync(file, 'utf8'), after)
})

test('reconcile retains the failure message when a new row has only a reason', async t => {
    const { file, w, run } = setup(t, GAS)
    const rows = loadRecords(file)
    delete rows.at(-1)!.detail
    writeFileSync(file, rows.map(r => JSON.stringify(r) + '\n').join(''))
    w.txs[FAILED_TX] = tx('FAILURE', [owner, SUI, 1_872_851n])
    assert.equal((await run()).proposal?.detail, 'reconciled from manual_reconcile_required: invalid effects: tx_failed_or_gas')
})

test('TURBOS Gate unwind settles as retain_native using the recorded order ID', async t => {
    const { w, run } = setup(t, UNWIND)
    w.byClientId = false
    w.orders.push(order('1189333693832', UNWIND + '-buy', 'buy', '940000', '14.45', '940', 'TURBOS'))
    w.withdrawals.push({ id: 'w106778980', status: 'SUCCESS', amount: '939060', currency: 'TURBOS', address: owner, walletTxId: ARRIVAL_TX })
    w.txs[ARRIVAL_TX] = tx('SUCCESS', [owner, TURBOS, 922_493_818_000_000n])
    w.txs[UNWIND_TX] = tx('SUCCESS', [venue, SUI, 176_572_836n], [owner, SUI, 26_462_254_817n], [owner, TURBOS, -922_493_818_000_000n])
    const r = await run({}, true)
    assert.equal(r.status, 'written', JSON.stringify(r))
    const { state, disposition, suiDeltaRaw } = r.record
    assert.deepEqual({ state, disposition, suiDeltaRaw }, { state: 'settled', disposition: 'retain_native', suiDeltaRaw: '26462254817' })
    assert.ok(Math.abs(r.record.realizedUsd! - (26.462254817 * 0.55 - 14.45)) < 1e-9)
})

test('Bitget Path 2 values MAGMA dust at zero and uses the SUI fill when historical prices fail', async t => {
    const file = join(withTempDir('reconcile-', t), 'bitget-sui-exec.jsonl'), tradeId = 'magma', assetId = '0xc::magma::MAGMA'
    const base = { tradeId, assetId, corridorId: 'bitget-sui', path: 2, usd: 6, symbol: 'MAGMA', dryRun: false }
    const events = [{ state: 'sui_deposit_submitted', reference: DEPOSIT_TX }, { state: 'kucoin_sell_submitted', reference: 'magma-sell' },
        { state: 'kucoin_sui_buy_submitted', reference: 'magma-buy-sui' }, { state: 'withdrawal_submitted', reference: 'w' },
        { state: 'manual_reconcile_required', reason: 'settlement_invariant_failed' }]
    writeFileSync(file, events.map((e, at) => JSON.stringify({ ...base, ...e, at }) + '\n').join(''))
    const prices: string[] = [], fills = [order('s', 'magma-sell', 'sell', '1.7', '5.42151706', '0', 'USDT', 'MAGMA-USDT'),
        order('b', 'magma-buy-sui', 'buy', '10.52946', '5.42151706', '0', 'USDT', 'SUI-USDT')]
    const result = await reconcile(file, tradeId, () => ({
        owner, asset: async () => ({ currency: 'MAGMA', market: 'MAGMA-USDT', coinType: assetId, decimals: 9, lotRaw: 100_000_000n }),
        order: async (_, oid) => fills.find(o => o.clientOid === oid) ?? null,
        deposits: async () => ({ items: [{ currency: 'MAGMA', amount: '1.75699822', address: venue, walletTxId: DEPOSIT_TX, status: 'SUCCESS' }] }),
        withdrawals: async () => ({ items: [{ id: 'w', currency: 'SUI', amount: '10.52946', address: owner, walletTxId: RETURN_TX, status: 'SUCCESS' }] }),
        receipt: async d => d === RETURN_TX ? tx('SUCCESS', [owner, SUI, 10_141_411_880n]) : tx('SUCCESS', [owner, SUI, -11_791_858_644n]),
        price: async c => { prices.push(c); throw Error('historical_price_unavailable') },
    }), {}, true)
    assert.equal(result.status, 'written')
    assert.deepEqual('blockers' in result && result.blockers, [])
    assert.deepEqual(prices, ['SUI'])
    const row = loadRecords(file).at(-1)!, price = 5.42151706 / 10.52946
    assert.equal(row.state, 'settled')
    assert.equal(row.dustRaw, '0.05699822')
    assert.equal(row.remainingSize, row.dustRaw)
    assert.equal(row.suiDeltaRaw, '-1650446764')
    assert.equal(row.knownMovements?.suiPriceUsd, String(price))
    assert.equal(row.realizedUsd, -1.650446764 * price)
})

test('Bybit Path 2 preview deducts a separate withdrawal fee once and preserves the fee-absent result', async t => {
    const { w, run } = setup(t, BYBIT)
    const walletTxId = '7t4qUgwvPvd5ooXT3iHdJK9nJbJrkm8CooivQtTu8BRY'
    w.txs[DEPOSIT_TX] = tx('SUCCESS', [owner, SUI, -10_054_069_594n])
    w.orders.push(order('b1', BYBIT + '-buy-sui', 'buy', '9.99', '5.5', '0', 'USDT', 'SUI-USDT'))
    w.txs[walletTxId] = tx('SUCCESS', [owner, SUI, 9_970_000_000n])
    w.withdrawals.push({ id: '271956524', status: 'SUCCESS', currency: 'SUI', address: owner, amount: '9.97', walletTxId })
    assert.equal((await run()).proposal?.suiDeltaRaw, '-64069594')
    w.withdrawals[0].withdrawFee = '0.02'
    assert.equal((await run()).proposal?.suiDeltaRaw, '-84069594')
})

test('settled Path 2 corrects a shared wallet inflow once using the recorded withdrawal receipt', async t => {
    const { file, w, run, last } = setup(t, BYBIT)
    const rows = loadRecords(file)
    const settled = { ...rows.pop()!, state: 'settled' as const, disposition: 'replenish_native' as const,
        reference: DEPOSIT_TX, suiDeltaRaw: '10639024080', realizedUsd: 5.85 }
    delete settled.reason
    rows.push(settled)
    const save = () => writeFileSync(file, rows.map(r => JSON.stringify(r) + '\n').join(''))
    save()
    const before = readFileSync(file, 'utf8')
    w.txs[DEPOSIT_TX] = tx('SUCCESS', [owner, SUI, -6_000_000_000n])
    w.orders.push(order('buy', BYBIT + '-buy-sui', 'buy', '6.01', '3.3', '0', 'USDT', 'SUI-USDT'))
    w.withdrawals.push(
        { id: 'other', status: 'SUCCESS', currency: 'SUI', address: owner, amount: '10.63472408', walletTxId: ARRIVAL_TX },
        { id: '271956524', status: 'SUCCESS', currency: 'SUI', address: owner, amount: '6.01', walletTxId: RETURN_TX + ':0' })
    w.txs[ARRIVAL_TX] = tx('SUCCESS', [owner, SUI, 10_634_724_080n])
    assert.equal((await run()).status, 'blocked')
    assert.deepEqual((await run({}, true)).blockers, ['receipt_unavailable:' + RETURN_TX])
    w.txs[RETURN_TX] = tx('SUCCESS', [owner, SUI, 6_004_300_000n], [venue, SUI, -6_004_300_000n])
    const { status, proposal } = await run()
    assert.equal(status, 'correction_preview')
    assert.ok(proposal)
    assert.equal(proposal.recordType, 'settlement_correction')
    assert.equal(proposal.reason, 'settlement_correction')
    assert.equal(proposal.outcome, 'reconciled')
    assert.equal(proposal.state, 'settled')
    assert.equal(proposal.correctionOrderId, RETURN_TX)
    assert.equal(proposal.correctionReason, 'path2_return_receipt_correction')
    assert.equal(proposal.disposition, settled.disposition)
    assert.equal(proposal.previousRealizedUsd, settled.realizedUsd)
    assert.deepEqual(proposal.supersedes, { at: last.at, state: 'settled', realizedUsd: settled.realizedUsd, reference: DEPOSIT_TX })
    assert.equal(proposal.suiDeltaRaw, '4300000')
    assert.equal(proposal.knownMovements?.cexSui, '0')
    const expected = 0.0043 * w.price - 3.3
    assert.equal(proposal.realizedUsd, expected)
    assert.equal(proposal.realizedBps, expected / settled.usd * 10000)
    assert.equal(readFileSync(file, 'utf8'), before)

    settled.suiDeltaRaw = '4300000'
    save()
    assert.equal((await run({}, true)).status, 'unchanged')
    assert.deepEqual(loadRecords(file), rows)
    writeFileSync(file, before)
    const done = await run({}, true)
    assert.equal(done.status, 'written')
    assert.equal(done.record.realizedUsd, expected)
    const after = readFileSync(file, 'utf8')
    assert.ok(after.startsWith(before))
    assert.deepEqual(lintLedger(after, 'bybit-sui'), [])
    assert.equal(loadRecords(file).length, rows.length + 1)
    const { operations } = unifiedPnl({ ledgers: [{ corridorId: 'bybit-sui', rows: loadRecords(file) }] }, done.record.at)
    assert.equal(operations.closedLoopRealizedUsd, Number(expected.toFixed(6)))
    assert.equal((await run({}, true)).status, 'already_closed')
    assert.equal(readFileSync(file, 'utf8'), after)
})

test('TURBOS partial sell reports remaining inventory and closes only after it is liquidated', async t => {
    const { file, w, run } = setup(t, PARTIAL)
    w.txs[DEPOSIT_TX] = tx('SUCCESS', [owner, SUI, -76_262_630_772n], [venue, TURBOS, 2_904_848_213_303_681n])
    w.deposits.push({ walletTxId: DEPOSIT_TX, status: 'SUCCESS', amount: '2904848.21', currency: 'TURBOS', address: venue })
    w.orders.push(order('s1', PARTIAL + '-sell', 'sell', '936393', '14.2', '0.0142'))
    const open = await run({}, true)
    assert.equal(open.status, 'blocked')
    assert.deepEqual(open.blockers, ['inventory_remaining'])
    assert.equal(open.remaining.cex, '1968455.21')
    assert.equal(loadRecords(file).at(-1)?.state, 'manual_reconcile_required')

    w.orders.push(order('s2', 'manual-1', 'sell', '1968455', '29.8', '0.0298'))
    w.txs[RETURN_TX] = tx('SUCCESS', [owner, SUI, 52_500_000_000n])
    w.orders.push(order('b1', 'manual-2', 'buy', '52.6', '29', '0.029', 'USDT', 'SUI-USDT'))
    w.withdrawals.push({ id: 'w9', status: 'SUCCESS', amount: '52.5', fee: '0.1', currency: 'SUI', address: owner, walletTxId: RETURN_TX })
    const done = await run({ orders: { 'TURBOS:manual-1': 's2', 'SUI:manual-2': 'b1' }, withdrawals: ['w9'] }, true)
    assert.equal(done.status, 'written', JSON.stringify(done))
    assert.equal(done.record.disposition, 'manual_reconcile_liquidated')
    assert.equal(done.record.dustRaw, '0.21')
    assert.equal(done.record.suiDeltaRaw, '-23762630772')
    assert.ok(Math.abs(done.record.realizedUsd! - (14.927 - 23.762630772 * 0.55)) < 1e-9)
})

test('missing, pending or mismatched evidence blocks the write', async t => {
    const gas = setup(t, GAS)
    assert.deepEqual((await gas.run({}, true)).blockers, ['receipt_unavailable:' + FAILED_TX])
    const { w, run } = setup(t, UNWIND)
    assert.ok((await run()).blockers.includes('order_not_found:' + UNWIND + '-buy'))
    w.orders.push(order('1189333693832', 'someone-else', 'buy', '1', '1', '0'))
    w.withdrawals.push({ id: 'w106778980', status: 'PENDING', amount: '1', currency: 'TURBOS', address: owner })
    w.txs[UNWIND_TX] = tx('FAILURE', [owner, SUI, -100n])
    assert.deepEqual((await run()).blockers, ['order_mismatch:' + UNWIND + '-buy', 'withdrawal_pending:w106778980'])
    w.orders[0] = { ...w.orders[0], clientOid: UNWIND + '-buy' }
    w.withdrawals[0] = { ...w.withdrawals[0], status: 'SUCCESS', amount: '100000', walletTxId: ARRIVAL_TX }
    w.orders[0].dealSize = '100000'
    w.txs[ARRIVAL_TX] = tx('SUCCESS', [owner, TURBOS, 100_000n * 10n ** 9n])
    const r = await run()
    assert.deepEqual(r.blockers, ['inventory_remaining'])
    assert.equal(r.remaining.wallet, '100000')
})

test('confirm refuses while the engine holds the path lock', async t => {
    const { file, run } = setup(t, GAS)
    const lock = acquirePathLock(file + '.path2.lock')
    try { await assert.rejects(run({}, true), /concurrent_lock/) } finally { lock.release() }
    await assert.rejects(reconcile(file, 'nope', () => { throw Error('unused') }), /trade_not_found/)
})
