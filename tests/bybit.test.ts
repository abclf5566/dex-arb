import { makeSpotCase } from './spotFixture.ts'
import { withTempDir, restoreAfter } from './tempDir.ts'
import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { bybitFeeSource, bybitApi, bybitMarkets, bybitPair } from '../src/cex/bybitApi.ts'
import { bybit, discoverBybit } from '../src/cex/bybit.ts'
import { corridorFor } from '../src/adapters/index.ts'
import { isOrderNotFound } from '../src/cex/errors.ts'
import { advance, assertStage } from '../src/core/rollout.ts'
import { buildDashboardStatus } from '../src/dashboard/exportStatus.ts'
import { exportDashboard } from '../scripts/export-dashboard.ts'

const fake = { apiKey: 'bybit-test-key', apiSecret: 'bybit-test-secret' }
const owner = '0x' + '2b'.repeat(32)
const depositAddr = '0x' + '3c'.repeat(32)
const direct = { owner, proxyUrl: 'direct', live: true }
const profile = corridorFor('bybit')
const noDelay = { sleep: async () => {}, random: () => 0 }

test('Bybit dry-run network() degrades cleanly to null without account fees', async () => {
    const call = bybitApi(false)
    const m = bybitMarkets(call, false)
    assert.equal(await m.network('SUI'), null)
    assert.equal(bybitPair('CETUS-USDT'), 'CETUSUSDT')
    assert.throws(() => bybitPair('CETUS_USDT'), /invalid_bybit_pair/)
})

test('Bybit v5 CCXT transport signs HMAC headers', async () => {
    const seenHeaders: Record<string, string>[] = []
    const call = bybitApi(true, undefined, {
        ...noDelay, credentials: fake,
        transport: async (method, path, headers) => {
            seenHeaders.push(headers)
            if (method === 'GET' && path.includes('query-account-coins-balance'))
                return { status: 200, headers: {}, body: JSON.stringify({ retCode: 0, retMsg: 'OK', result: { balance: [] } }) }
            throw Error('unexpected request')
        }
    })
    assert.deepEqual(await call('/v5/asset/transfer/query-account-coins-balance', { accountType: 'UNIFIED', coin: 'USDT' }, true), { balance: [] })
    assert.ok(seenHeaders[0]['X-BAPI-API-KEY'] === fake.apiKey && seenHeaders[0]['X-BAPI-SIGN'] && seenHeaders[0]['X-BAPI-TIMESTAMP'])
})

test('Bybit maps the SUI withdrawal receipt and exposes only decimal string fees', async () => {
    const row = {
        coin: 'SUI', chain: 'SUI', amount: '9.97', txID: '7t4qUgwvPvd5ooXT3iHdJK9nJbJrkm8CooivQtTu8BRY',
        status: 'success', toAddress: '0x2bb8a7650efca55edd0af4ed7ffe8b120438c78da912a4315e7c1ad3e6dbdd07',
        tag: '', withdrawFee: '0.02', createTime: '1798899114000', updateTime: '1798899182000',
        withdrawId: '271956524', withdrawType: 0, tax: '0', taxRate: '0', taxType: '', expectedBroadcastAt: '0',
    }
    const ex = bybit(profile, direct, async <T>(path: string) => {
        assert.equal(path, '/v5/asset/withdraw/query-record')
        return { rows: [row, ...[undefined, 0.02, '-1', '2e-2', ''].map(withdrawFee => ({ ...row, withdrawFee }))] } as T
    })
    const { items } = await ex.listWithdrawals('SUI')
    assert.deepEqual(items[0], {
        id: '271956524', status: 'SUCCESS', walletTxId: row.txID, withdrawFee: '0.02',
        amount: '9.97', currency: 'SUI', chain: 'sui', address: row.toAddress,
    })
    for (const item of items.slice(1)) assert.ok(!Object.hasOwn(item, 'withdrawFee'))
})

test('Bybit adapter handles markets, lot/minOrderAmt, marketUnit orders, cumFeeDetail, FUND<->UNIFIED, and deposits/withdrawals', async () => {
    const calls: { path: string; params?: Record<string, string>; body?: Record<string, unknown> }[] = []
    let depositReads = 0, orderReads = 0
    const spot = makeSpotCase('bybit')
    const records = { coin: 'SUI', chain: 'SUI', amount: '5' }
    const replies: Record<string, unknown> = {
        '/v5/market/instruments-info': { list: [{
            symbol: 'CETUSUSDT', baseCoin: 'CETUS', quoteCoin: 'USDT', status: 'Trading',
            lotSizeFilter: { basePrecision: '0.1', quotePrecision: '0.0001', minOrderQty: '10', minOrderAmt: '1' },
            priceFilter: { tickSize: '0.0001' },
        }] },
        '/v5/account/fee-rate': { list: [{ symbol: 'CETUSUSDT', takerFeeRate: '0.001', makerFeeRate: '0.001' }] },
        '/v5/asset/coin/query-info': { rows: [{ coin: 'CETUS', chains: [{
            chain: 'SUI', contractAddress: '0x06864a6f921804860930db6ddbe2e16acdf8504495ea7481637a1c8b9a8fe54b::cetus::CETUS',
            minAccuracy: '6', chainDeposit: '1', chainWithdraw: '1', withdrawFee: '2.5', withdrawMin: '10',
        }] }] },
        '/v5/order/create': { orderId: 'ord-1' },
        '/v5/order/realtime': { list: [] },
        '/v5/asset/withdraw/create': { id: 'wd-9' },
        '/v5/asset/deposit/query-record': { rows: [{ ...records, txID: 'tx-dep', status: 3, toAddress: depositAddr }] },
        '/v5/asset/withdraw/query-record': { rows: [{ ...records, withdrawId: 'wd-9', txID: 'tx-wd', status: 'success', toAddress: owner }] },
    }
    const mockCall = async <T>(path: string, params: Record<string, string> = {}, _priv = false, body?: object): Promise<T> => {
        calls.push({ path, params, body: body as Record<string, unknown> | undefined })
        if (Object.hasOwn(replies, path)) return structuredClone(replies[path]) as T
        if (path === '/v5/asset/transfer/query-account-coins-balance') {
            const bal = params.accountType === 'FUND' ? '12.5' : '50.25'
            return { balance: [{ coin: params.coin, walletBalance: bal, transferBalance: bal }] } as T
        }
        if (path === '/v5/asset/transfer/inter-transfer') return { transferId: (body as { transferId: string }).transferId, status: 'SUCCESS' } as T
        if (path === '/v5/asset/deposit/query-address') {
            depositReads++
            return { coin: 'CETUS', chains: depositReads === 1 ? [] : [{ chain: 'SUI', addressDeposit: depositAddr, tagDeposit: '' }] } as T
        }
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
        throw Error('unexpected:' + path)
    }

    const ex = bybit(profile, { ...direct, ...spot.options }, mockCall)
    assert.equal(ex.singleAccount, undefined)
    const { net } = await spot.checkMarket(ex)
    assert.equal(net?.isDepositEnabled, true)
    const xfer = await ex.innerTransfer({ clientOid: 't1', currency: 'USDT', from: 'main', to: 'trade', amount: '10' })
    assert.match(xfer.orderId, /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-a[0-9a-f]{3}-[0-9a-f]{12}$/)
    await spot.checkLookup(ex, owner, depositAddr)
    await assert.rejects(ex.placeOrder({ clientOid: 'o0', symbol: 'CETUS-USDT', side: 'sell', type: 'market', size: '5' }), /bybit_below_minimum/)
    await assert.rejects(ex.placeOrder({ clientOid: 'o0', symbol: 'CETUS-USDT', side: 'buy', type: 'market', funds: '10.12345' }), /bybit_rules_changed/)

    await spot.checkBuy(ex)
    const createBody = calls.find(c => c.path === '/v5/order/create')!.body!
    assert.equal(createBody.marketUnit, 'quoteCoin')
    assert.equal(createBody.qty, '10.1234')


    const withdrawal = { currency: 'SUI', amount: '5', chain: 'sui', remark: 'r1' }
    await assert.rejects(ex.submitWithdrawal({ ...withdrawal, address: depositAddr }), /invalid_destination/)
    const wd = await ex.submitWithdrawal({ ...withdrawal, address: owner })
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

    restoreAfter(t, ['BYBIT_API_KEY'], true)
    process.env.BYBIT_API_KEY = 'fixture-bybit'
    process.chdir(withTempDir('dex-arb-bybit-', t))
    advance(profile, 'checks', { passed: true })
    advance(profile, 'contract', { addressVerified: true, balances: true, lot: '0.1', tick: '0.0001', miss: { status: 200, code: '0' } }, owner)
    assertStage(profile, 'contract', owner)
    process.chdir(withTempDir('dex-arb-bybit-', t))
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

test('missing BYBIT credentials allow dashboard export', async t => {
    const dir = withTempDir('dex-arb-bybit-', t)
    const out = join(dir, 'status.json')
    for (const caseValue of ['kucoin-sui-exec.jsonl', 'gate-sui-exec.jsonl'] as const) writeFileSync(join(dir, caseValue), '')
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
    await bybit.trade('CETUS-USDT')
    assert.equal(rates, 1)
    const net = () => bybit.network!('CETUS')
    assert.equal((await net())?.isDepositEnabled, false)
    enabled = '1'
    assert.equal((await net())?.isWithdrawEnabled, true)
})

test('a malformed Bybit lookup never produces proof of absence', async () => {
    const ex = bybit(profile, {...direct, onLookupMiss: () => assert.fail('false proof')}, async <T>() => ({} as T))
    await assert.rejects(ex.getOrderByClientOid('test', 'CETUS-USDT'), /bybit_invalid_order_list/)
})
