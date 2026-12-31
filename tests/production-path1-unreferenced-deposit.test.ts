import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import test, { type TestContext } from 'node:test'
import { runCli } from '../scripts/exec-kucoin-sui.ts'
import { lintLedger } from '../scripts/maintenance-gates.ts'
import { corridorFor } from '../src/adapters/index.ts'
import type { SpotExchange } from '../src/cex/baseExchange.ts'
import { appendTransition, inFlight, loadRecords, type LedgerRecord } from '../src/core/ledger.ts'
import { address, fixture, owner, sui } from './closedLoopFixture.ts'

const id = '91f54532c710b3c97a8a7298'
const corridor = corridorFor('kucoin')
const wallet = 118_986_661_743n
const markerAt = Date.now() - 3_600_000
const since = markerAt - 120_000
const us = { symbol: 'US', kucoinCurrency: 'US', kucoinSymbol: 'US-USDT', coinType: '0xa::fixture::US', decimals: 9 }
const failed = 'unreferenced_deposit_check_failed'
const deposit = { currency: 'SUI', amount: '1', address, status: 'PENDING', walletTxId: 'other' }

function setup(t: TestContext, state: 'sui_deposit_submitted' | 'deposit_transfer_pending' = 'sui_deposit_submitted') {
    const cwd = process.cwd()
    t.after(() => process.chdir(cwd))
    const f = fixture(t, wallet, '118.38666174', 0.7)
    process.chdir(f.dir)
    const { ledgerPath: file, events, adapter, kucoin } = f
    const row: LedgerRecord = {
        tradeId: id, corridorId: corridor.id, assetId: us.coinType, symbol: us.symbol, path: 1,
        usd: 100, dryRun: false, at: markerAt, state
    }
    appendTransition({ ...row, at: markerAt - 1, state: 'sui_swap_confirmed', reference: 'swap',
        knownMovements: { suiReceivedRaw: String(wallet) } }, file)
    appendTransition(row, file)
    if (state === 'sui_deposit_submitted') appendTransition({ ...row, at: markerAt + 1, state: 'manual_reconcile_required' }, file)
    const bytes = () => readFileSync(file)
    const rows = () => loadRecords(file)
    const api = f.deps.publicClients
    const reads: string[] = []
    const exchange: SpotExchange = {
        ...kucoin, depositAddress: async () => address,
        network: api.fetchKucoinCurrencySui, market: api.fetchKucoinSymbol,
        orderbook: api.fetchKucoinOrderbook, mid: api.fetchKucoinMidPrice,
        listDeposits: async (currency, start) => {
            if (events.includes('transfer')) return kucoin.listDeposits(currency, start)
            assert.deepEqual([currency, start], ['SUI', since])
            reads.push('cex')
            return { items: [], currentPage: 1, totalPage: 0 }
        }
    }
    const deps: NonNullable<Parameters<typeof runCli>[1]> = {
        corridor, testPolicy: f.deps.testPolicy, loadPolicy: () => f.deps.testPolicy,
        discoverTargets: async () => [us], balance: async () => wallet,
        createExchange: exchange, createSuiAdapter: () => adapter,
        intervalMs: 0, timeoutMs: 100, preSignRetryDelayMs: 0, spotCredit: { delayMs: 0, attempts: 1 },
        listTransactions: async ({ filter, include }) => {
            assert.deepEqual(filter, { sender: owner })
            assert.deepEqual(include, { balanceChanges: true })
            reads.push('onchain')
            return { transactions: [], hasNextPage: false }
        }
    }
    const args = ['--exit-path1-trade-id', id, '--venue', 'kucoin', ...f.args]
    const confirm = () => runCli([...args, '--confirm'], deps)
    async function preview() {
        const result = await runCli(args, deps)
        assert.ok('unreferencedDeposit' in result)
        return result
    }
    async function blocked(blocker: string) {
        const before = bytes()
        const result = await preview()
        assert.equal(result.status, 'blocked')
        assert.equal(result.unreferencedDeposit.decision, 'blocked')
        assert.deepEqual(result.blockers, [blocker])
        assert.deepEqual(result.unreferencedDeposit.blockers, [blocker])
        await assert.rejects(confirm(), { message: new RegExp('^' + blocker) })
        assert.deepEqual(bytes(), before)
        assert.ok(!events.includes('transfer'))
        return result.unreferencedDeposit.evidence
    }
    return { deps, exchange, preview, confirm, blocked, adapter, reads, rows, bytes, events, file, row }
}

for (const state of ['sui_deposit_submitted', 'deposit_transfer_pending'] as const) {
    test('KuCoin US clears an unreferenced ' + state + ' once and settles without changing history', async t => {
        const f = setup(t, state)
        const prefix = f.bytes()
        const result = await f.preview()
        assert.equal(result.status, 'preview')
        assert.equal(result.walletSuiRaw, String(wallet))
        assert.equal(result.nextStage, 'transfer')
        assert.equal(result.unreferencedDeposit.decision, 'clear')
        assert.deepEqual(f.bytes(), prefix)
        const settled = await f.confirm()
        assert.ok('status' in settled && settled.status === 'settled')
        assert.deepEqual(f.bytes().subarray(0, prefix.length), prefix)
        assert.deepEqual(f.reads, ['onchain', 'cex', 'onchain', 'cex'])
        const cleared = f.rows().filter(r => r.state === 'unreferenced_deposit_cleared')
        assert.equal(cleared.length, 1)
        const info = cleared[0].knownMovements!
        assert.deepEqual(info, result.unreferencedDeposit.evidence)
        assert.deepEqual([info.markerAt, info.since, info.onchain, info.cex], [String(markerAt), String(since), 'clear', 'clear'])
        assert.deepEqual(lintLedger(f.bytes().toString(), corridor.id), [])
        await assert.rejects(f.confirm(), /already_closed/)
        assert.equal(f.events.filter(x => x === 'transfer').length, 1)
    })
}

test('follows empty GraphQL pages and detects normalized SUI credits at the inclusive cutoff', async t => {
    const f = setup(t)
    const change = { coinType: '0x' + '2'.padStart(64, '0') + '::sui::SUI', address: '0X' + address.slice(2), amount: '1' }
    f.deps.listTransactions = async ({ after }) => after === undefined
        ? { transactions: [], hasNextPage: true, endCursor: 'next' }
        : { transactions: [{ Transaction: { timestampMs: since, balanceChanges: [change] } }], hasNextPage: false }
    const evidence = await f.blocked('unreferenced_deposit_onchain_match')
    assert.equal(evidence.onchainPages, '2')
    assert.equal(evidence.cex, 'clear')
})

test('ignores older credits, other assets, debits and other recipients', async t => {
    const f = setup(t)
    const change = { coinType: sui, address, amount: '1' }
    f.deps.listTransactions = async () => ({ hasNextPage: false, transactions: [
        { Transaction: { timestampMs: since - 1, balanceChanges: [change] } },
        { Transaction: { timestampMs: markerAt, balanceChanges: [
            { ...change, coinType: us.coinType }, { ...change, amount: '-1' }, { ...change, address: owner }
        ] } }
    ] })
    assert.equal((await f.preview()).unreferencedDeposit.decision, 'clear')
})

test('even a pending SUI deposit blocks a second transfer', async t => {
    const f = setup(t)
    f.exchange.listDeposits = async () => ({ items: [deposit] })
    await f.blocked('unreferenced_deposit_cex_match')
})

for (const side of ['onchain', 'cex']) test(side + ' read failure retries and blocks with redacted evidence', async t => {
    const f = setup(t)
    let calls = 0
    const fail = async () => { calls++; throw Error('network failure apiKey=do-not-print') }
    if (side === 'onchain') f.deps.listTransactions = fail
    else f.exchange.listDeposits = fail
    const evidence = await f.blocked(failed)
    assert.equal(calls, 8)
    assert.equal(evidence[side], 'failed')
    assert.match(evidence[side + 'Error'], /network failure/)
    assert.doesNotMatch(JSON.stringify(evidence), /do-not-print/)
})

for (const issue of ['timestamp', 'cursor', 'cycle', 'items', 'pagination', 'lister', 'address', 'timeout']) {
    test('incomplete evidence blocks both modes for ' + issue, async t => {
        const f = setup(t)
        if (issue === 'timestamp') f.deps.listTransactions = async () => ({
            hasNextPage: false, transactions: [{ Transaction: { timestampMs: null, balanceChanges: [] } }]
        })
        if (issue === 'cursor' || issue === 'cycle') f.deps.listTransactions = async () =>
            ({ hasNextPage: true, transactions: [], endCursor: issue === 'cycle' ? 'same' : null })
        if (issue === 'items') f.exchange.listDeposits = async () => ({} as never)
        if (issue === 'pagination') f.exchange.listDeposits = async () => ({ items: [], totalPage: 2, currentPage: 1 })
        if (issue === 'lister') delete f.deps.listTransactions
        if (issue === 'address') f.exchange.depositAddress = async () => { throw Error('kucoin_private_disabled') }
        if (issue === 'timeout') {
            f.deps.timeoutMs = 5
            f.exchange.listDeposits = () => new Promise(() => {})
        }
        await f.blocked(failed)
    })
}

test('a clearance alone requires fresh checks, then a referenced submission resumes credit only', async t => {
    const f = setup(t)
    const build = f.adapter.build, deposits = f.exchange.listDeposits
    f.adapter.build = async () => { throw Error('build_failed') }
    await assert.rejects(f.confirm(), /build_failed/)
    assert.equal(inFlight(f.rows())[0].state, 'unreferenced_deposit_cleared')
    f.adapter.build = build
    f.exchange.listDeposits = async () => ({ items: [deposit] })
    await f.blocked('unreferenced_deposit_cex_match')
    f.exchange.listDeposits = async (...args) => {
        if (f.events.includes('transfer')) throw Error('credit_interrupted')
        return deposits(...args)
    }
    await assert.rejects(f.confirm(), /credit_interrupted/)
    assert.equal(f.reads.filter(x => x === 'onchain').length, 4)
    delete f.deps.listTransactions
    f.exchange.listDeposits = deposits
    const preview = await f.preview()
    assert.equal(preview.nextStage, 'credit')
    assert.equal(preview.unreferencedDeposit.decision, 'not_applicable')
    const result = await f.confirm()
    assert.ok('status' in result && result.status === 'settled')
    assert.equal(f.rows().filter(r => r.state === 'unreferenced_deposit_cleared').length, 1)
    assert.equal(f.events.filter(x => x === 'transfer').length, 1)
})

test('a referenced pending transfer after clearance stays blocked even after manual reconciliation is requested', async t => {
    const f = setup(t)
    appendTransition({ ...f.row, state: 'unreferenced_deposit_cleared' }, f.file)
    appendTransition({ ...f.row, state: 'deposit_transfer_pending', reference: 'built' }, f.file)
    await assert.rejects(f.preview(), /exit_state_mismatch/)
    await assert.rejects(f.confirm(), /exit_state_mismatch/)
    appendTransition({ ...f.row, state: 'manual_reconcile_required' }, f.file)
    await f.blocked('manual_reconcile_required')
    assert.deepEqual(f.reads, [])
})
