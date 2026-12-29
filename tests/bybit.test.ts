import test, { type TestContext } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { hasCredentials, privateApi, proxyFor, publicClient } from '../src/cex/ccxtFactory.ts'
import { feeService } from '../src/cex/feeReader.ts'
import { bybitFeeSource, bybitApi, bybitMarkets, bybitPair } from '../src/cex/bybitApi.ts'
import { bybit, discoverBybit } from '../src/cex/bybit.ts'
import { corridorFor } from '../src/adapters/index.ts'
import { isOrderNotFound, redactErrorMessage } from '../src/cex/errors.ts'
import { advance, assertStage } from '../src/core/rollout.ts'
import { selectWatchCorridors } from '../scripts/watch.ts'
import { buildDashboardStatus } from '../src/dashboard/exportStatus.ts'
import { exportDashboard } from '../scripts/export-dashboard.ts'

const fake = { apiKey: 'bybit-test-key', apiSecret: 'bybit-test-secret' }
const owner = '0x' + '2b'.repeat(32)
const depositAddr = '0x' + '3c'.repeat(32)
const direct = { owner, proxyUrl: 'direct', live: true }
const profile = corridorFor('bybit')
const noDelay = { sleep: async () => {}, random: () => 0 }

function tempDir(t: TestContext) {
    const dir = mkdtempSync(join(tmpdir(), 'dex-arb-bybit-'))
    t.after(() => rmSync(dir, { recursive: true, force: true }))
    return dir
}

test('Bybit proxy, credentials helper, and private session isolation work cleanly', async () => {
    const env = { BYBIT_PROXY: 'socks5h://127.0.0.1:11002', BYBIT_API_KEY: 'b-key', BYBIT_API_SECRET: 'b-secret' }
    assert.equal(proxyFor('bybit', undefined, env), env.BYBIT_PROXY)
    assert.equal(proxyFor('bybit', 'direct', env), 'direct')
    assert.equal(proxyFor('bybit', undefined, {}), 'direct')
    assert.equal(hasCredentials('bybit', env), true)
    assert.equal(hasCredentials('bybit', { BYBIT_API_KEY: 'only-key' }), false)
    assert.equal(hasCredentials('bybit', {}), false)
    const b = await privateApi('bybit', 'direct', env)
    assert.equal(b, await privateApi('bybit', 'direct', env))
    assert.equal(b.id, 'bybit')
    assert.equal(b.apiKey, env.BYBIT_API_KEY)
    assert.equal((await publicClient('bybit')).apiKey, undefined)
    await assert.rejects(privateApi('bybit', 'direct', {}), /bybit_credentials_missing/)
    await assert.rejects(privateApi('bybit', 'direct', { ...env, BYBIT_API_KEY: 'changed' }), /bybit_restart_required/)
})

test('Bybit dry-run blocks all private reads/writes and network() degrades cleanly to null', async () => {
    const call = bybitApi(false)
    await assert.rejects(call('/v5/asset/coin/query-info', { coin: 'SUI' }, true), /bybit_private_disabled/)
    await assert.rejects(call('/v5/order/create', {}, true, { symbol: 'CETUSUSDT' }), /bybit_private_disabled/)
    const m = bybitMarkets(call, false)
    assert.equal(await m.network('SUI'), null)
    assert.equal(bybitPair('CETUS-USDT'), 'CETUSUSDT')
    assert.throws(() => bybitPair('CETUS_USDT'), /invalid_bybit_pair/)
})

test('Bybit v5 CCXT transport signs HMAC headers, retries GET 429, never retries writes, and redacts secrets', async () => {
    const sleeps: number[] = []
    const seenHeaders: Record<string, string>[] = []
    let attempts = 0
    const call = bybitApi(true, undefined, {
        ...noDelay, credentials: fake, sleep: async ms => { sleeps.push(ms) },
        transport: async (method, path, headers) => {
            attempts++
            seenHeaders.push(headers)
            if (method === 'GET' && path.includes('query-account-coins-balance') && attempts < 3)
                return { status: 429, headers: { 'retry-after': '2' }, body: JSON.stringify({ retCode: 10006, retMsg: 'Too many visits' }) }
            if (method === 'GET' && path.includes('query-account-coins-balance'))
                return { status: 200, headers: {}, body: JSON.stringify({ retCode: 0, retMsg: 'OK', result: { balance: [] } }) }
            return {
                status: 200, headers: {},
                body: JSON.stringify({ retCode: 170131, retMsg: 'Insufficient balance apiKey=' + fake.apiKey + ' ' + fake.apiSecret }),
            }
        }
    })
    assert.deepEqual(await call('/v5/asset/transfer/query-account-coins-balance', { accountType: 'UNIFIED', coin: 'USDT' }, true), { balance: [] })
    assert.deepEqual(sleeps, [2000, 2000])
    assert.ok(seenHeaders[0]['X-BAPI-API-KEY'] === fake.apiKey && seenHeaders[0]['X-BAPI-SIGN'] && seenHeaders[0]['X-BAPI-TIMESTAMP'])
    let writeErr: unknown
    try { await call('/v5/order/create', {}, true, { category: 'spot', symbol: 'CETUSUSDT', side: 'Sell', orderType: 'Market', qty: '1' }) }
    catch (err) { writeErr = err }
    assert.ok(writeErr instanceof Error)
    assert.match(writeErr.message, /bybit_170131.*code=170131.*Insufficient balance/)
    assert.ok(!writeErr.message.includes(fake.apiKey) && !writeErr.message.includes(fake.apiSecret))
    assert.equal(attempts, 4)
    assert.equal(redactErrorMessage('X-BAPI-SIGN=secret123 BYBIT_API_SECRET=abc', ['secret123']), '[redacted] [redacted]')
})

test('Bybit adapter handles markets, lot/minOrderAmt, marketUnit orders, cumFeeDetail, FUND<->UNIFIED, and deposits/withdrawals', async () => {
    const calls: { path: string; params?: Record<string, string>; body?: Record<string, unknown> }[] = []
    let depositReads = 0, orderReads = 0
    const misses: [number, string][] = []
    const mockCall = async <T>(path: string, params: Record<string, string> = {}, _priv = false, body?: object): Promise<T> => {
        calls.push({ path, params, body: body as Record<string, unknown> | undefined })
        if (path === '/v5/market/instruments-info') {
            return {
                list: [{
                    symbol: 'CETUSUSDT', baseCoin: 'CETUS', quoteCoin: 'USDT', status: 'Trading',
                    lotSizeFilter: { basePrecision: '0.1', quotePrecision: '0.0001', minOrderQty: '10', minOrderAmt: '1' },
                    priceFilter: { tickSize: '0.0001' },
                }],
            } as T
        }
        if (path === '/v5/account/fee-rate') return { list: [{ symbol: 'CETUSUSDT', takerFeeRate: '0.001', makerFeeRate: '0.001' }] } as T
        if (path === '/v5/asset/coin/query-info') {
            return {
                rows: [{
                    coin: 'CETUS',
                    chains: [{
                        chain: 'SUI', contractAddress: '0x06864a6f921804860930db6ddbe2e16acdf8504495ea7481637a1c8b9a8fe54b::cetus::CETUS',
                        minAccuracy: '6', chainDeposit: '1', chainWithdraw: '1', withdrawFee: '2.5', withdrawMin: '10',
                    }],
                }],
            } as T
        }
        if (path === '/v5/asset/transfer/query-account-coins-balance') {
            const bal = params.accountType === 'FUND' ? '12.5' : '50.25'
            return { balance: [{ coin: params.coin, walletBalance: bal, transferBalance: bal }] } as T
        }
        if (path === '/v5/asset/transfer/inter-transfer') return { transferId: (body as { transferId: string }).transferId, status: 'SUCCESS' } as T
        if (path === '/v5/asset/deposit/query-address') {
            depositReads++
            return { coin: 'CETUS', chains: depositReads === 1 ? [] : [{ chain: 'SUI', addressDeposit: depositAddr, tagDeposit: '' }] } as T
        }
        if (path === '/v5/order/create') return { orderId: 'ord-1' } as T
        if (path === '/v5/order/realtime') return { list: [] } as T
        if (path === '/v5/order/history') {
            orderReads++
            if (orderReads === 1) return { list: [] } as T
            const placed = calls.find(c => c.path === '/v5/order/create')!.body!
            return {
                list: [{
                    orderId: 'ord-1', orderLinkId: String(placed.orderLinkId), symbol: 'CETUSUSDT',
                    side: 'Buy', orderType: 'Market', orderStatus: 'Filled', qty: '10.1234', marketUnit: 'quoteCoin',
                    cumExecQty: '100', cumExecValue: '10.12', cumFeeDetail: { CETUS: '0.1' },
                }],
            } as T
        }
        if (path === '/v5/asset/withdraw/create') return { id: 'wd-9' } as T
        if (path === '/v5/asset/deposit/query-record') {
            return { rows: [{ coin: 'SUI', chain: 'SUI', amount: '5', txID: 'tx-dep', status: 3, toAddress: depositAddr }] } as T
        }
        if (path === '/v5/asset/withdraw/query-record') {
            return { rows: [{ withdrawId: 'wd-9', coin: 'SUI', chain: 'SUI', amount: '5', txID: 'tx-wd', status: 'success', toAddress: owner }] } as T
        }
        throw Error('unexpected:' + path)
    }

    const ex = bybit(profile, { ...direct, sleep: async () => {}, onLookupMiss: (s, c) => misses.push([s, c]) }, mockCall)
    assert.equal(ex.singleAccount, undefined)
    const rules = await ex.market('CETUS-USDT')
    assert.equal(rules.takerFeeBps, 10)
    assert.equal(rules.baseIncrement, '0.1')
    assert.equal(rules.quoteIncrement, '0.0001')
    const net = await ex.network('CETUS')
    assert.equal(net?.isDepositEnabled, true)
    assert.equal(net?.withdrawalMinFee, '2.5')

    const accts = await ex.getAccounts('USDT')
    assert.deepEqual(accts, [
        { currency: 'USDT', type: 'main', available: '12.5', balance: '12.5' },
        { currency: 'USDT', type: 'trade', available: '50.25', balance: '50.25' },
    ])
    const xfer = await ex.innerTransfer({ clientOid: 't1', currency: 'USDT', from: 'main', to: 'trade', amount: '10' })
    assert.match(xfer.orderId, /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-a[0-9a-f]{3}-[0-9a-f]{12}$/)
    assert.equal(await ex.depositAddress('CETUS', owner), depositAddr)

    assert.equal(await ex.getOrderByClientOid('missing-oid', 'CETUS-USDT'), null)
    assert.deepEqual(misses, [[200, '0']])

    await assert.rejects(ex.placeOrder({ clientOid: 'o0', symbol: 'CETUS-USDT', side: 'sell', type: 'market', size: '5' }), /bybit_below_minimum/)
    await assert.rejects(ex.placeOrder({ clientOid: 'o0', symbol: 'CETUS-USDT', side: 'buy', type: 'market', funds: '10.12345' }), /bybit_rules_changed/)

    const { orderId } = await ex.placeOrder({ clientOid: 'o1', symbol: 'CETUS-USDT', side: 'buy', type: 'market', funds: '10.1234' })
    assert.equal(orderId, 'ord-1')
    const createBody = calls.find(c => c.path === '/v5/order/create')!.body!
    assert.equal(createBody.marketUnit, 'quoteCoin')
    assert.equal(createBody.qty, '10.1234')

    const filled = await ex.getOrder('ord-1', 'CETUS-USDT')
    assert.equal(filled.isActive, false)
    assert.equal(filled.fee, '0.1')
    assert.equal(filled.feeCurrency, 'CETUS')

    await assert.rejects(ex.submitWithdrawal({ currency: 'SUI', amount: '5', address: depositAddr, chain: 'sui', remark: 'r1' }), /invalid_destination/)
    const wd = await ex.submitWithdrawal({ currency: 'SUI', amount: '5', address: owner, chain: 'sui', remark: 'r1' })
    assert.equal(wd.withdrawalId, 'wd-9')
    assert.equal((await ex.listDeposits('SUI')).items[0].status, 'SUCCESS')
    assert.equal((await ex.listWithdrawals('SUI')).items[0].status, 'SUCCESS')
})

test('Bybit order miss 110001 maps to OrderNotFoundError and rollout contract validates Bybit evidence', async t => {
    const call = bybitApi(true, undefined, {
        ...noDelay, credentials: fake,
        transport: async () => ({ status: 200, headers: {}, body: JSON.stringify({ retCode: 110001, retMsg: 'Order does not exist' }) }),
    })
    let err: unknown
    try { await call('/v5/order/realtime', { category: 'spot', symbol: 'CETUSUSDT', orderLinkId: 'x' }, true) }
    catch (e) { err = e }
    assert.equal(isOrderNotFound(err), true)

    const cwd = process.cwd(), prev = process.env.BYBIT_API_KEY
    t.after(() => {
        process.chdir(cwd)
        if (prev === undefined) delete process.env.BYBIT_API_KEY
        else process.env.BYBIT_API_KEY = prev
    })
    process.env.BYBIT_API_KEY = 'fixture-bybit'
    process.chdir(tempDir(t))
    advance(profile, 'checks', { passed: true })
    advance(profile, 'contract', { addressVerified: true, balances: true, lot: '0.1', tick: '0.0001', miss: { status: 200, code: '0' } }, owner)
    assertStage(profile, 'contract', owner)
    process.chdir(tempDir(t))
    advance(profile, 'checks', { passed: true })
    assert.throws(() => advance(profile, 'contract', { addressVerified: false, balances: true, lot: '0.1', tick: '0.0001', miss: { status: 200, code: '0' } }, owner),
        /invalid_rollout_evidence/)
})

test('discoverBybit resolves canonical Sui coinType and decimals via GraphQL', async () => {
    const cetusType = '0x06864a6f921804860930db6ddbe2e16acdf8504495ea7481637a1c8b9a8fe54b::cetus::CETUS'
    const mockCall = async <T>(path: string): Promise<T> => {
        if (path === '/v5/asset/coin/query-info')
            return { rows: [{ coin: 'CETUS', chains: [{ chain: 'SUI', contractAddress: cetusType, minAccuracy: '6', chainDeposit: '1', chainWithdraw: '1', withdrawFee: '1', withdrawMin: '1' }] }] } as T
        return { list: [{ symbol: 'CETUSUSDT', baseCoin: 'CETUS', quoteCoin: 'USDT', status: 'Trading' }] } as T
    }
    const mockFetch = async () => new Response(JSON.stringify({ data: { coinMetadata: { decimals: 9 } } }), { status: 200 })
    const targets = await discoverBybit({ symbols: 'ALL', fetch: mockFetch as typeof fetch }, mockCall)
    assert.deepEqual(targets, [{ symbol: 'CETUS', kucoinSymbol: 'CETUS-USDT', kucoinCurrency: 'CETUS', coinType: cetusType, decimals: 9 }])
})

test('missing BYBIT credentials gracefully degrades --venue=all and dashboard export without affecting KuCoin+Gate', async t => {
    const sample = [profile, corridorFor('gate'), corridorFor('kucoin')]
    const withoutBybit = selectWatchCorridors('--venue=all', { KUCOIN_API_KEY: 'k', GATE_API_KEY: 'g' }, sample)
    assert.deepEqual(withoutBybit.profiles.map(c => c.id), ['gate-sui', 'kucoin-sui'])
    assert.deepEqual(withoutBybit.skipped, [{ corridor: 'bybit-sui', reason: 'bybit_credentials_missing' }])

    const withBybit = selectWatchCorridors('--venue=all', { BYBIT_API_KEY: 'bk', BYBIT_API_SECRET: 'bs' }, sample)
    assert.deepEqual(withBybit.profiles.map(c => c.id), ['bybit-sui', 'gate-sui', 'kucoin-sui'])
    assert.deepEqual(withBybit.skipped, [])

    assert.deepEqual(selectWatchCorridors('--venue=bybit', {}).profiles.map(c => c.id), ['bybit-sui'])

    const dir = tempDir(t)
    const out = join(dir, 'status.json')
    writeFileSync(join(dir, 'kucoin-sui-exec.jsonl'), '')
    writeFileSync(join(dir, 'gate-sui-exec.jsonl'), '')
    const exported = await exportDashboard(['--out', out, '--ledger-dir', dir])
    assert.equal(exported.capital.venues.bybit, undefined)
    assert.ok(readFileSync(out, 'utf8').includes('"schemaVersion": 1'))

    const withLiveBybit = buildDashboardStatus({
        now: Date.UTC(2026, 11, 28, 8, 0, 0),
        ledgers: [{ corridorId: 'kucoin-sui', rows: [] }, { corridorId: 'gate-sui', rows: [] }, { corridorId: 'bybit-sui', rows: [] }],
        live: { suiPriceUsd: 2, walletSui: 10, venues: { kucoin: { usdt: 50, sui: 1 }, gate: { usdt: 40, sui: 0 }, bybit: { usdt: 60, sui: 5 } } },
    })
    assert.deepEqual(withLiveBybit.capital.venues.bybit, { usdt: 60, sui: 5 })
    assert.equal(withLiveBybit.capital.totalUsd, 182)
})

test('Bybit preview accepts dedicated read credentials only and skips implicit private discovery', async () => {
    const trade = { BYBIT_API_KEY: 'k', BYBIT_API_SECRET: 's' }
    const fees = { BYBIT_FEE_KEY: 'k', BYBIT_FEE_SECRET: 's' }
    const select = (env: Record<string, string>, mode: 'live' | 'dry-run' | 'implicit') =>
        selectWatchCorridors('--venue=all', env, [profile], mode)
    assert.equal(select(trade, 'dry-run').skipped[0].reason, 'bybit_fee_credentials_missing')
    assert.equal(select(fees, 'live').profiles.length, 0)
    assert.equal(select(fees, 'dry-run').profiles[0], profile)
    assert.equal(select(fees, 'implicit').skipped[0].reason, 'explicit_dry_run_required')
    await assert.rejects(discoverBybit({live: false}), /bybit_fee_credentials_missing/)
})

test('Bybit preview caches fees but rechecks both transfer switches after reopening', async () => {
    let rates = 0, enabled = '0'
    const bybit = bybitFeeSource({}, async <T>(path: string, _params?: Record<string,string>, privateRead?:boolean, body?:object) => {
        assert.equal(privateRead, true)
        assert.equal(body, undefined)
        if (path === '/v5/account/fee-rate') {
            rates++
            return { list: [{ symbol: 'CETUSUSDT', takerFeeRate: '0.001', makerFeeRate: '0.001' }] } as T
        }
        assert.equal(path, '/v5/asset/coin/query-info')
        return { rows: [{ coin: 'CETUS', chains: [{ chain: 'SUI', minAccuracy: '6', chainDeposit: enabled, chainWithdraw: enabled }] }] } as T
    })
    const ask = feeService({bybit})
    const query = { venue: 'bybit', id: 1, kind: 'trade', symbol: 'CETUS-USDT' } as const
    await Promise.all([ask(query), ask(query)])
    assert.equal(rates, 1)
    const net = () => ask({...query, kind: 'network', symbol: 'CETUS'})
    assert.equal((await net() as {isDepositEnabled:boolean}).isDepositEnabled, false)
    enabled = '1'
    assert.equal((await net() as {isWithdrawEnabled:boolean}).isWithdrawEnabled, true)
    await assert.rejects(ask({...query, kind: 'network', symbol: 'CETUS/USDT'}), /invalid_fee_query/)
})

test('a malformed Bybit lookup never produces proof of absence', async () => {
    const ex = bybit(profile, {...direct, onLookupMiss: () => assert.fail('false proof')}, async <T>() => ({} as T))
    await assert.rejects(ex.getOrderByClientOid('test', 'CETUS-USDT'), /bybit_invalid_order_list/)
})
