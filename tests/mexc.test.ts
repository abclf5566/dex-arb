import { withTempDir } from './tempDir.ts'
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { maintenanceGates } from '../scripts/maintenance-gates.ts'
import { selectWatchCorridors } from '../scripts/watch.ts'
import { corridorFor } from '../src/adapters/index.ts'
import { hasCredentials, proxyFor, type Transport } from '../src/cex/ccxtFactory.ts'
import { ExchangeError, redactCredentials } from '../src/cex/errors.ts'
import { mexc, discoverMexc } from '../src/cex/mexc.ts'
import { mexcApi, mexcMarkets, mexcPair, mexcSpotPairs, MEXC_STAGE2_PENDING, type MexcInvoke } from '../src/cex/mexcApi.ts'
import { catalog, corridors } from '../src/core/corridors.ts'
import { SUI_TOKEN } from '../src/strategies/kucoin-sui-arb/tokens.ts'

const profile = corridorFor('mexc')
const owner = '0x' + '12'.repeat(32), address = '0x' + '34'.repeat(32)
const options = { owner, live: true, proxyUrl: 'direct', sleep: async () => {} }
const credentials = { apiKey: 'test-api-key', apiSecret: 'test-secret' }
const symbol = 'SUI-USDT'
const pair = (baseAsset: string) => ({
    symbol: baseAsset + 'USDT', baseAsset, quoteAsset: 'USDT', status: '1', isSpotTradingAllowed: true,
    baseAssetPrecision: 2, quoteAssetPrecision: 4, makerCommission: '0.0001', takerCommission: '0.0005',
})
const symbols = [pair('SUI'), pair('ABC'), { ...pair('OFF'), status: '2' }, { ...pair('NO'), isSpotTradingAllowed: false }]
const chain = { netWork: 'sUi', withdrawFee: '0.1', withdrawMin: '1', depositEnable: true, withdrawEnable: true }
const coins = [{ coin: 'SUI', networkList: [chain] }, { coin: 'USDT', networkList: [] },
    { coin: 'ABC', networkList: [{ ...chain, contract: '0xAbC::token::T' }] }]
const reply = (data: unknown, status = 200) => ({ headers: {}, status, body: JSON.stringify(data) })
const withdrawal = { currency: 'SUI', amount: '2', chain: 'sui', address: owner, remark: 'tracking' }
const order = { symbol, side: 'sell', type: 'market', size: '1.239', clientOid: 'client' } as const

function fixture(send: Transport, live = true, marketSymbols = symbols) {
    const seen: string[] = []
    const invoke = mexcApi(live, async () => Response.json({ symbols: marketSymbols }), {
        credentials, sleep: options.sleep,
        transport: async (method, path, headers, body) => {
            seen.push(method + ' ' + path.split('?')[0])
            if (path.includes('/exchangeInfo')) return reply({ symbols: marketSymbols })
            if (path.includes('/capital/config/getall')) return reply(coins)
            return send(method, path, headers, body)
        },
    })
    return { invoke, seen, exchange: mexc(profile, { ...options, live }, invoke) }
}

test('direct key/secret credentials, negative codes and header redaction', () => {
    assert.equal(proxyFor('mexc', undefined, {}), 'direct')
    assert.equal(hasCredentials('mexc', { MEXC_API_KEY: 'k', MEXC_API_SECRET: 's' }), true)
    assert.equal(hasCredentials('mexc', { MEXC_API_KEY: 'k' }), false)
    assert.equal(redactCredentials('X-MEXC-APIKEY: hidden', []), '[redacted]')
    assert.equal(new ExchangeError('mexc', 400, -2013, '').code, '-2013')
    assert.equal(mexcPair('sui-usdt'), 'SUIUSDT')
})

test('CCXT loads spot only and caches exchangeInfo and currency config per client', async () => {
    const { invoke, seen } = fixture(async () => reply({}, 500))
    await invoke('read', async api => {
        await api.loadMarkets()
        const shared: MexcInvoke = async (_, send) => send(api)
        const markets = mexcMarkets(shared, true)
        assert.deepEqual(await mexcSpotPairs(shared), ['SUI-USDT', 'ABC-USDT'])
        const rules = await markets.market(symbol)
        assert.deepEqual([rules.baseIncrement, rules.priceIncrement, rules.quoteIncrement], ['0.01', '0.0001', '0.0001'])
        assert.deepEqual([rules.minFunds, rules.takerFeeBps], ['1', 5])
        assert.equal((await markets.market('OFF-USDT')).enableTrading, false)
        const network = await markets.network('SUI')
        assert.equal(network?.contractAddress, SUI_TOKEN.coinType)
        assert.deepEqual([network?.withdrawalMinFee, network?.withdrawalMinSize], ['0.1', '1'])
        assert.equal((await markets.network('ABC'))?.contractAddress, '0xAbC::token::T')
    })
    assert.ok(!seen.some(p => p.includes('contract/detail')))
    for (const caseValue of ['/exchangeInfo', '/config/getall'] as const) assert.equal(seen.filter(p => p.endsWith(caseValue)).length, 1, 'case: ' + String(caseValue))
})

test('missing or zero base minimum falls back to the lot without changing the step or minimum value', async () => {
    const minima = [undefined, '', '0', '0.0', '0.00', '0.025']
    const pairs = minima.map((baseSizePrecision, i) => ({
        ...pair('ABC' + i), baseSizePrecision, baseAssetPrecision: 3, quoteAmountPrecision: '5',
    }))
    const { invoke } = fixture(async () => reply({}, 500), false, pairs)
    const markets = mexcMarkets(invoke, false)
    for (const { symbol, baseSizePrecision } of pairs) {
        const rules = await markets.market(symbol)
        assert.equal(rules.baseMinSize, baseSizePrecision === '0.025' ? '0.025' : undefined)
        assert.equal(rules.baseIncrement, '0.001')
        assert.equal(rules.minFunds, '5')
    }
})

test('spot account totals use free + locked and no internal transfer', async () => {
    const { exchange, seen } = fixture(async () => reply({ balances: [{ asset: 'SUI', free: '2.01', locked: '0.1' }] }))
    assert.throws(() => mexc({ ...profile, account: 'main' }, options), /unsupported_account/)
    assert.throws(() => mexc({ ...profile, chain: 'eth' }, options), /unsupported_account/)
    assert.equal(exchange.singleAccount, true)
    assert.deepEqual(await exchange.getAccounts('SUI'), [{ currency: 'SUI', type: 'main', available: '2.01', balance: '2.11' }])
    await assert.rejects(exchange.innerTransfer({ from: 'main', to: 'trade', amount: '1', clientOid: 'id', currency: 'SUI' }),
        /mexc_single_account_no_transfer/)
    assert.equal(seen.at(-1), 'GET /api/v3/account')
    assert.ok(seen.every(p => p.startsWith('GET ')))
})

test('GET by coin accepts Sui in either field and never creates a missing address', async () => {
    const missing = /deposit_address_missing/
    const cases = [
        [[{ network: 'ETH', address: owner }, { network: 'Sui', address }], address],
        [[{ netWork: 'sui', address }], address], [[{ network: 'other', netWork: 'SUI', address }], address],
        [[], missing], [[{ network: 'BTC', address }], missing], [[{ network: 'SUI', address: owner }], /invalid_deposit_address/],
    ] as const
    const rows = cases.map(([response]) => response)
    const { exchange, seen } = fixture(async (_, path) => {
        const params = new URL(path, 'https://test.invalid').searchParams
        assert.equal(params.get('coin'), 'SUI')
        for (const caseValue of ['network', 'netWork'] as const) assert.equal(params.has(caseValue), false, 'case: ' + String(caseValue))
        return reply(rows.shift())
    }, false)
    for (const [, expected] of cases) {
        const result = exchange.depositAddress('SUI', owner)
        if (expected instanceof RegExp) await assert.rejects(result, expected)
        else assert.equal(await result, expected)
    }
    assert.deepEqual(seen, Array(6).fill('GET /api/v3/capital/deposit/address'))
})

test('GET by coin selects the smallest normalized SUI address in either response order', async () => {
    const smaller = '0x2bf900154ee79e64e33affa541314ec57273006069874c63653e209589892932'
    const larger = '0xf95f4531cd72c34facb11db67bac1a06aeebceee28a52ec2c813ee68b9954663'
    const row = { coin: 'SUI', network: 'Sui', netWork: 'SUI', memo: '' }
    const responses = [[larger, smaller], [smaller, larger], ['0xB', '0xa'], ['0x10', '0xF']]
    const { exchange, seen } = fixture(async () => reply([
        { ...row, coin: 'ABC', address: '0x1' }, { ...row, memo: 'required', address: '0x2' },
        ...responses.shift()!.map(address => ({ ...row, address })),
    ]), false)
    // The public transfer adapter normalizes the address returned by the lookup.
    for (const expected of [smaller, smaller, '0x' + 'a'.padStart(64, '0'), '0x' + 'f'.padStart(64, '0')])
        assert.equal(await exchange.depositAddress('SUI', owner), expected)
    assert.deepEqual(seen, Array(4).fill('GET /api/v3/capital/deposit/address'))
})

test('withdrawal requires owner, sends netWork and never retries rejection or uncertain failure', async () => {
    const responses = [reply({ id: 'w1' }), reply({ code: 10212 }, 400), reply({ code: 429 }, 429)]
    const { exchange, seen } = fixture(async (method, path) => {
        assert.equal(method, 'POST')
        assert.match(path, /[?&]netWork=SUI&/)
        assert.ok(!path.includes('memo=tracking'))
        return responses.shift()!
    })
    await assert.rejects(exchange.submitWithdrawal({ ...withdrawal, address }), /invalid_destination/)
    assert.equal(seen.length, 0)
    assert.deepEqual(await exchange.submitWithdrawal(withdrawal), { withdrawalId: 'w1' })
    for (const caseValue of [/mexc_withdraw_address_not_whitelisted \(code=10212\)/, /status=429/] as const) await assert.rejects(exchange.submitWithdrawal(withdrawal), caseValue, 'case: ' + String(caseValue))
    assert.equal(seen.filter(p => p.startsWith('POST ')).length, 3)
})

test('history recognizes SUI records and uses transaction hashes in preference to txId', async () => {
    const row = { coin: 'SUI-SUI', netWork: 'SUI', address, amount: '2', txId: 'fallback', transactionFee: '0.1' }
    const { exchange } = fixture(async (_, path) => path.includes('/deposit/')
        ? reply([{ ...row, status: '5', transHash: 'digest' }, { ...row, status: 5, netWork: 'ETH' }])
        : reply(['7', '8', '9', '10', '1'].map((status, id) => ({ ...row, id: String(id), status }))))
    const deposits = (await exchange.listDeposits('SUI')).items
    assert.deepEqual(deposits.map(x => [x.status, x.walletTxId]), [['SUCCESS', 'digest']])
    const withdrawals = (await exchange.listWithdrawals('SUI')).items
    assert.deepEqual(withdrawals.map(x => x.status), ['SUCCESS', 'FAILED', 'CANCELLED', 'PENDING', 'PENDING'])
    assert.equal(withdrawals[0].walletTxId, 'fallback')
})

test('orders floor before submission, enforce 1 USDT and keep the client ID for lookups', async () => {
    const sent: URLSearchParams[] = []
    const { exchange } = fixture(async (method, path) => {
        const params = new URL(path, 'https://test.invalid').searchParams
        if (method === 'GET') {
            assert.equal(params.get('orderId'), '123')
            if (path.includes('/myTrades')) return reply([{ symbol: 'SUIUSDT', orderId: '123', commission: '0.001', commissionAsset: 'USDT' }])
            return reply({ symbol: 'SUIUSDT', clientOrderId: 'client', orderId: '123', type: 'MARKET', side: 'SELL',
                origQty: '1.23', status: 'FILLED', executedQty: '1.23', cummulativeQuoteQty: '2' })
        }
        sent.push(params)
        return reply({ symbol: 'SUIUSDT', orderId: '123' })
    })
    const buy = { symbol, type: 'market', side: 'buy', clientOid: 'client', funds: '2.12349' } as const
    await assert.rejects(exchange.placeOrder({ ...buy, funds: '0.99999' }), /mexc_below_minimum/)
    assert.equal((await exchange.placeOrder(order)).orderId, '123')
    assert.equal((await exchange.getOrder('123')).dealSize, '1.23')
    await exchange.placeOrder(buy)
    await exchange.placeOrder({ ...order, side: 'buy', type: 'limit', timeInForce: 'IOC', price: '1.12349' })
    assert.deepEqual([sent[0].get('quantity'), sent[1].get('quoteOrderQty')], ['1.23', '2.1234'])
    assert.equal(sent[1].has('quantity'), false)
    assert.deepEqual([sent[2].get('price'), sent[2].get('type')], ['1.1234', 'IMMEDIATE_OR_CANCEL'])
    assert.ok(sent.every(p => p.get('newClientOrderId') === 'client'))
})

test('MEXC IOC lookup uses exact commissions from matching fills only when needed', async () => {
    const ids = { symbol: 'DEEPUSDT', orderId: 'C02__767761393427357696053', clientOrderId: 'cl1-07c7e47855ecdde2d046-buy' }
    const buy = { ...ids, origQty: '293.59', executedQty: '293.59', cummulativeQuoteQty: '2.98316799',
        status: 'FILLED', type: 'IMMEDIATE_OR_CANCEL', side: 'BUY' }
    const fill = { ...ids, id: '767761393427357696X1', orderListId: -1, price: '0.010161', qty: '293.59', quoteQty: '2.98316799',
        commission: '0.002386534392', commissionAsset: 'USDT', time: 1798830816000, isBuyer: true, isMaker: false, isBestMatch: true, isSelfTrade: false }
    const base = { ...fill, commissionAsset: 'DEEP' }
    let reads = 0, existing = false, fills: unknown[]
    const { invoke } = fixture(async (method, path) => {
        assert.equal(method, 'GET')
        if (path.startsWith('/api/v3/order?')) return reply(buy)
        assert.match(path, /^\/api\/v3\/myTrades\?/)
        assert.equal(new URL(path, 'https://test.invalid').searchParams.get('orderId'), ids.orderId)
        reads++
        return reply(fills)
    }, true, [pair('DEEP')])
    const exchange = mexc(profile, options, async (mode, send) => {
        const result = await invoke(mode, send)
        if (existing && mode === 'lookup') Object.assign(result as object, { fee: { cost: '0.01', currency: 'DEEP' } })
        return result
    })
    async function lookup(rows: unknown[], hasFee = false) {
        existing = hasFee
        fills = rows
        reads = 0
        const result = await exchange.getOrderByClientOid(ids.clientOrderId, 'DEEP-USDT')
        return [result?.fee, result?.feeCurrency, reads]
    }
    assert.deepEqual(await lookup([fill, { ...base, orderId: 'other' }]), ['0.002386534392', 'USDT', 1])
    assert.deepEqual(await lookup([fill, { ...fill, id: '2', commission: '0.100000000000000001' }]), ['0.102386534392000001', 'USDT', 1])
    assert.deepEqual(await lookup([base]), [fill.commission, 'DEEP', 1])
    await assert.rejects(lookup([{ ...fill, commissionAsset: 'MX' }]), /mexc_unsupported_fee_asset/)
    await assert.rejects(lookup([base, fill]), /mexc_mixed_fee_assets/)
    for (const rows of [[], [{ ...fill, commission: undefined }], [{ ...fill, commission: 'bad' }], [{ ...fill, commissionAsset: '' }]]) {
        await assert.rejects(lookup(rows), /mexc_fee_unavailable/)
        assert.equal(reads, 3)
    }
    assert.deepEqual(await lookup([], true), ['0.01', 'DEEP', 0])
    Object.assign(buy, { executedQty: '0.00', cummulativeQuoteQty: '0', status: 'CANCELED' })
    assert.deepEqual(await lookup([]), ['0', '', 0])
})

test('HTTP 400 with -2013 proves a missing order, while 503 and -2011 do not', async () => {
    const misses: unknown[] = []
    const missing = { code: -2013, msg: 'Order does not exist.' }
    const responses = [reply(missing, 400), reply(missing, 503), reply({ code: -2011 }, 400)]
    const { invoke } = fixture(async (_, path) => {
        assert.match(path, /origClientOrderId=missing/)
        return responses.shift()!
    })
    const exchange = mexc(profile, { ...options, onLookupMiss: (...args) => misses.push(args) }, invoke)
    assert.equal(await exchange.getOrderByClientOid('missing', symbol), null)
    for (const caseValue of [/status=503/, /status=400/] as const) await assert.rejects(exchange.getOrderByClientOid('missing', symbol), caseValue, 'case: ' + String(caseValue))
    assert.deepEqual(misses, [[400, '-2013']])
})

test('dry-run refuses all writes before any request', async () => {
    const { exchange, seen } = fixture(async () => reply({}), false)
    await assert.rejects(exchange.placeOrder(order), /mexc_private_disabled/)
    await assert.rejects(exchange.submitWithdrawal(withdrawal), /mexc_private_disabled/)
    assert.deepEqual(seen, [])
})

test('private discovery requires credentials even in preview', async t => {
    const key = process.env.MEXC_API_KEY
    delete process.env.MEXC_API_KEY
    t.after(() => { if (key !== undefined) process.env.MEXC_API_KEY = key })
    await assert.rejects(discoverMexc({ live: false }), /mexc_credentials_missing/)
})

test('discovery verifies canonical contracts with coinMetadata and cannot infer identity from tickers', async () => {
    const { invoke } = fixture(async () => reply({}))
    const queried: string[] = []
    const request: typeof fetch = async (url, init) => {
        assert.equal(String(url), 'https://graphql.mainnet.sui.io/graphql')
        queried.push(JSON.parse(String(init?.body)).variables.type)
        return Response.json({ data: { coinMetadata: queried.length === 1 ? { decimals: 7 } : null } })
    }
    const canonical = '0x' + 'abc'.padStart(64, '0') + '::token::T'
    const targets = await discoverMexc({ fetch: request }, invoke)
    assert.deepEqual(targets.map(x => [x.symbol, x.coinType, x.decimals]), [['ABC', canonical, 7]])
    assert.deepEqual(await discoverMexc({ fetch: request }, invoke), [])
    assert.deepEqual(queried, [canonical, canonical])
    await assert.rejects(discoverMexc({ symbols: ['SUI'] }, invoke), /invalid_symbols/)
})

test('MEXC is enabled for watch with its full wallet allocation', () => {
    assert.equal(profile.enabled, true)
    assert.equal(profile.allocationBps, 10000)
    const env = { MEXC_API_KEY: 'k', MEXC_API_SECRET: 's' }
    assert.deepEqual(selectWatchCorridors('--venue=mexc', env).profiles, [profile])
    assert.deepEqual(selectWatchCorridors('--venue=mexc', {}, corridors, 'dry-run').profiles, [profile])
    assert.deepEqual(selectWatchCorridors('--venue=all', env, [profile]), { profiles: [profile], skipped: [] })
})

test('watch skips disabled corridors before checking credentials', () => {
    const disabled = { ...profile, enabled: false }
    for (const mode of ['live', 'dry-run', 'implicit'] as const) {
        const result = selectWatchCorridors('--venue=all', { MEXC_API_KEY: 'k', MEXC_API_SECRET: 's' }, [disabled], mode)
        assert.deepEqual(result, { profiles: [], skipped: [{ corridor: profile.id, reason: 'corridor_disabled' }] })
    }
})

test('Stage 2 confirmations clear the gate and the catalog still rejects non-boolean enabled', t => {
    assert.deepEqual(MEXC_STAGE2_PENDING, { suiNetwork: false, missCodes: false })
    const root = withTempDir('mexc-gate-', t)
    const dir = join(root, 'config/corridors')
    mkdirSync(dir, { recursive: true })
    const gate = maintenanceGates(root).find(([name]) => name.includes('MEXC'))![1]
    assert.deepEqual(gate(), [])
    writeFileSync(join(dir, 'mexc-sui.json'), JSON.stringify({ ...profile, enabled: 'false' }))
    assert.throws(() => catalog(dir), /invalid_corridor/)
})
