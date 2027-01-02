import { test } from 'node:test'
import assert from 'node:assert/strict'
import { writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { executePath1, executePath2 } from '../src/execution/corridor/engine.ts'
import { createKucoinPrivateClient } from '../src/cex/kucoinPrivateClient.ts'
import { resolveLiveDepositAddress } from '../src/cex/kucoin.ts'
import { appendTransition, loadRecords, type LedgerRecord } from '../src/core/ledger.ts'
import { budget, catalog, exposure, inventory, supervise } from '../src/core/corridors.ts'
import { advance, assertStage, verifyLoop } from '../src/core/rollout.ts'
import { primary, corridorFor } from '../src/adapters/index.ts'
import { quantize } from '../src/cex/precision.ts'
import { runClosedLoopTest } from '../src/cli/closedLoopTest.ts'
import { fixture, first, second, owner, sui, address } from './closedLoopFixture.ts'

const pending: LedgerRecord = {
    tradeId: 'uncertain', path: 1, corridorId: primary.id, assetId: first.target.coinType, symbol: first.symbol,
    usd: 2, at: Date.now(), dryRun: false, state: 'manual_reconcile_required', realizedUsd: -100
}

test('manual loss reserves capital and only blocks this contract until reconciliation', async t => {
    const f = fixture(t)
    appendTransition(pending, f.ledgerPath)
    await assert.rejects(executePath1(first, f.deps), /manual_reconcile_required/)
    await assert.rejects(executePath2(second, { ...f.deps, testCapitalCents: 399 }), /corridor_cap_exceeded/)
    const result = await executePath2(second, { ...f.deps, testCapitalCents: 400 })
    assert.equal(result.state, 'settled')
    assert.equal(exposure(loadRecords(f.ledgerPath), primary.id).used, 200)
    appendTransition({ ...pending, dryRun: true, state: 'settled' }, f.ledgerPath)
    assert.equal(exposure(loadRecords(f.ledgerPath), primary.id).used, 200)
    appendTransition({ ...pending, state: 'settled', realizedUsd: 0 }, f.ledgerPath)
    assert.equal(exposure(loadRecords(f.ledgerPath), primary.id).used, 0)
})
test('active paths cannot both reserve the last two dollars', async t => {
    const deps = { ...fixture(t).deps, testCapitalCents: 200 }
    const results = await Promise.allSettled([executePath1(first, deps), executePath2(second, deps)])
    assert.equal(results.filter(r => r.status === 'fulfilled' && r.value.state === 'settled').length, 1)
    assert.ok(results.some(r => r.status === 'rejected' && /corridor_cap_exceeded/.test(r.reason)))
})
test('a paused worker or synchronous error does not interrupt an independent worker', async () => {
    const other = { ...primary, id: 'other' }
    const results = await supervise([primary, other], c => {
        if (c === primary) throw Error('incomplete ledger')
        return Promise.resolve('healthy')
    })
    assert.equal(results[0].status, 'rejected')
    assert.deepEqual(results[1], { status: 'fulfilled', value: 'healthy' })
    assert.throws(() => exposure([pending], other.id), /ledger_corridor_mismatch/)
    assert.equal(exposure([{ ...pending, assetId: undefined }], primary.id).paused, true)
})
test('each Sui wallet can allocate its full budget independently', () => {
    const enabled = catalog().filter(c => c.enabled !== false)
    const shared = enabled.filter(c => c.wallet === 'sui-test-01')
    assert.deepEqual(shared.map(c => c.allocationBps), [2500, 2500, 2500, 2500])
    for (const c of shared) assert.equal(budget(c, '10003'), 2500)
    const mexc = enabled.find(c => c.id === 'mexc-sui')!
    assert.equal(mexc.wallet, 'sui-mexc-01')
    assert.equal(budget(mexc, '10003'), 10003)
})
test('only enabled corridors count toward the same wallet’s allocation limit', t => {
    const { dir } = fixture(t)
    assert.throws(() => budget(primary, '0'), /capital_not_configured/)
    writeFileSync(join(dir, primary.id + '.json'), JSON.stringify(primary))
    const other = { ...primary, id: 'other', exchange: 'other', allocationBps: 7501, enabled: false }
    writeFileSync(join(dir, 'other.json'), JSON.stringify(other))
    assert.equal(catalog(dir).length, 2)
    assert.throws(() => budget(other, '10000'), /corridor_disabled/)
    writeFileSync(join(dir, 'other.json'), JSON.stringify({ ...other, enabled: true }))
    assert.throws(() => catalog(dir), /invalid_allocation/)
})
test('inventory retains the refill threshold after commitments', () => {
    assert.equal(inventory(primary, 2_000_000_000n, 1n, 10n).retain, true)
    assert.equal(inventory(primary, 2_000_000_000n, 1n).retain, false)
})
for (const midTrade of [false, true]) test('atomic Path 1 retains SUI when low, mid-trade=' + midTrade, async t => {
    const f = fixture(t)
    const { balance } = f.deps
    const build = t.mock.method(f.adapter, 'build')
    const deposits = t.mock.method(f.kucoin, 'getDepositAddress')
    f.deps.balance = async (a, coin) => coin === sui && (!midTrade || f.events.includes('withdraw')) ? 950_000_000n : balance(a, coin)
    const result = await executePath1({ ...first, returnSuiToCex: true }, f.deps)
    assert.equal(result.state, 'settled', result.detail)
    assert.equal(result.disposition, 'retain_native')
    assert.equal(build.mock.calls[0].arguments[0].recipient, owner)
    assert.equal(deposits.mock.calls.length, midTrade ? 1 : 0)
    assert.equal(f.orders.has('first-sell'), false)
})
test('insufficient available cash rejects the buy before any order or transfer', async t => {
    const f = fixture(t)
    f.kucoin.getAccounts = async () => [{ currency: 'USDT', type: 'trade', available: '1.99999999' }]
    const result = await executePath1(first, f.deps)
    assert.equal(result.reason, 'insufficient_kucoin_usdt')
    assert.equal(f.orders.size, 0)
})
test('directional tick and quantity increments use integer arithmetic', () => {
    const rules = { enableTrading: true, feeCategory: 1, baseIncrement: '0.25', priceIncrement: '0.05', quoteIncrement: '0.01' }
    const buy = { clientOid: 't', type: 'limit', side: 'buy', symbol: 'T-USDT', size: '1.99', price: '0.134' } as const
    assert.deepEqual(quantize(buy, rules), { ...buy, size: '1.75', price: '0.1' })
    assert.equal(quantize({ ...buy, side: 'sell' }, rules).price, '0.15')
    assert.throws(() => quantize(buy, { ...rules, priceIncrement: undefined }), /invalid_increment/)
    assert.throws(() => quantize({ ...buy, size: '0.01' }, rules), /invalid_order_size/)
})
test('V3 creates only a missing MAIN address and reports the exchange lookup code', async () => {
    const requests: string[] = []
    const misses: unknown[] = []
    const client = createKucoinPrivateClient({
        credentials: { apiKey: 'mock-key', apiSecret: 'mock-secret', passphrase: 'mock-pass' },
        onLookupMiss: (...args) => misses.push(args),
        transport: async (method, path, _, body) => {
            requests.push(method + ' ' + path)
            if (path.includes('client-order')) return { status: 400, headers: {}, body: JSON.stringify({ code: '400100', msg: 'order_not_exist' }) }
            if (method === 'POST') assert.deepEqual(JSON.parse(body!), { chain: 'sui', currency: 'SUI', to: 'main' })
            const data = method === 'GET' ? [] : { address, to: 'MAIN', chainId: 'sui' }
            return { status: 200, headers: {}, body: JSON.stringify({ code: '200000', data }) }
        }
    })
    assert.equal(await resolveLiveDepositAddress(client, 'SUI', owner), address)
    assert.match(requests[0], /GET .*v3\/deposit-addresses/)
    assert.equal(requests[1], 'POST /api/v3/deposit-address/create')
    assert.equal(await client.getOrderByClientOid('missing', 'NAVX-USDT'), null)
    assert.deepEqual(misses, [[400, '400100']])
})
test('rollout receipts bind to the corridor, revision and account, in order', t => {
    const cwd = process.cwd(), previous = process.env.KUCOIN_API_KEY
    t.after(() => {
        process.chdir(cwd)
        if (previous === undefined) delete process.env.KUCOIN_API_KEY
        else process.env.KUCOIN_API_KEY = previous
    })
    process.chdir(fixture(t).dir)
    process.env.KUCOIN_API_KEY = 'fixture'
    assert.throws(() => advance(primary, 'loop', {}, owner), /rollout_required_contract/)
    advance(primary, 'checks', { passed: true })
    assert.throws(() => advance(primary, 'contract', {}, owner), /invalid_rollout_evidence/)
    advance(primary, 'contract', { depositVerified: true, balances: true, lot: '0.01', tick: '0.01', miss: { status: 400, code: '400100' } }, owner)
    assert.throws(() => assertStage(primary, 'loop', owner), /rollout_required_loop/)
    advance(primary, 'loop', { ids: ['a','b'] }, owner)
    assertStage(primary, 'loop', owner)
    assert.throws(() => assertStage(primary, 'loop', 'other'), /rollout_required_loop/)
    assert.throws(() => assertStage({ ...primary, adapterRevision: primary.adapterRevision+1 }, 'loop', owner), /rollout_required_loop/)
})
test('only both fully accounted paths with real deposit and sale transitions qualify', async t => {
    const f = fixture(t)
    const result = await runClosedLoopTest([...f.args, '--execute'], f.deps)
    const ids = result.results.map(r => r.tradeId)
    const rows = loadRecords(f.ledgerPath)
    assert.deepEqual(verifyLoop(primary, rows, ids), { ids })
    assert.throws(() => verifyLoop(primary, rows.filter(r => r.state !== 'kucoin_deposit_credited'), ids), /incomplete_loop/)
    assert.throws(() => verifyLoop(primary, rows.map(r => ({ ...r, dryRun: true })), ids), /incomplete_loop/)
    assert.throws(() => verifyLoop(primary, [...rows, pending], ids), /unresolved_loop/)
})

test('a generic 404 from a stale route cannot pass the contract or authorize an order', async () => {
    let observed = false
    const client = createKucoinPrivateClient({
        credentials: { apiKey: 'mock-key', apiSecret: 'mock-secret', passphrase: 'mock-pass' },
        onLookupMiss: () => { observed = true },
        transport: async () => ({ status: 404, headers: {}, body: JSON.stringify({ code: '404000', msg: 'route missing' }) })
    })
    await assert.rejects(client.getOrderByClientOid('missing', 'NAVX-USDT'), /status=404 code=404000/)
    assert.equal(observed, false)
})

test('KuCoin contract accepts the HF data:null miss only with HTTP 200 and keeps legacy 400100', t => {
    const cwd = process.cwd(), previous = process.env.KUCOIN_API_KEY
    t.after(() => {
        process.chdir(cwd)
        if (previous === undefined) delete process.env.KUCOIN_API_KEY
        else process.env.KUCOIN_API_KEY = previous
    })
    process.env.KUCOIN_API_KEY = 'fixture'
    const base = { depositVerified: true, balances: true, lot: '0.01', tick: '0.01' }
    const contract = (miss: { status: number; code: string }) => {
        process.chdir(fixture(t).dir)
        advance(primary, 'checks', { passed: true })
        advance(primary, 'contract', { ...base, miss }, owner)
        assertStage(primary, 'contract', owner)
    }
    contract({ status: 200, code: '200000' })
    for (const status of [200, 400, 404]) contract({ status, code: '400100' })
    for (const miss of [{ status: 400, code: '200000' }, { status: 404, code: '200000' }, { status: 200, code: '400006' }]) {
        process.chdir(fixture(t).dir)
        advance(primary, 'checks', { passed: true })
        assert.throws(() => advance(primary, 'contract', { ...base, miss }, owner), /invalid_rollout_evidence/)
    }
    process.chdir(fixture(t).dir)
    advance(primary, 'checks', { passed: true })
    assert.throws(() => advance(primary, 'contract', { ...base, depositVerified: false, miss: { status: 200, code: '200000' } }, owner),
        /invalid_rollout_evidence/)
})

test('Gate contract accepts ORDER_NOT_FOUND and CLIENT_ID_NOT_FOUND misses only with 200/400/404 and a verified address', t => {
    const cwd = process.cwd(), previous = process.env.GATE_API_KEY
    t.after(() => {
        process.chdir(cwd)
        if (previous === undefined) delete process.env.GATE_API_KEY
        else process.env.GATE_API_KEY = previous
    })
    process.env.GATE_API_KEY = 'fixture'
    const gateProfile = corridorFor('gate')
    const base = { addressVerified: true, balances: true, lot: '0.01', tick: '0.01' }
    for (const code of ['ORDER_NOT_FOUND', 'CLIENT_ID_NOT_FOUND']) for (const status of [200, 400, 404]) {
        process.chdir(fixture(t).dir)
        advance(gateProfile, 'checks', { passed: true })
        advance(gateProfile, 'contract', { ...base, miss: { status, code } }, owner)
        assertStage(gateProfile, 'contract', owner)
    }
    const rejected = [
        { ...base, miss: { status: 500, code: 'CLIENT_ID_NOT_FOUND' } },
        { ...base, miss: { status: 404, code: 'INVALID_PARAM_VALUE' } },
        { ...base, miss: { status: 404, code: 'ORDER_NOT_FOUND ' } },
        { ...base, addressVerified: false, miss: { status: 404, code: 'CLIENT_ID_NOT_FOUND' } },
        { ...base }
    ]
    for (const evidence of rejected) {
        process.chdir(fixture(t).dir)
        advance(gateProfile, 'checks', { passed: true })
        assert.throws(() => advance(gateProfile, 'contract', evidence, owner), /invalid_rollout_evidence/)
    }
})
