import test from 'node:test'
import assert from 'node:assert/strict'
import { hasCredentials, proxyFor } from '../src/cex/ccxtFactory.ts'
import { bitgetApi, bitgetMarkets, bitgetPair, stepOf } from '../src/cex/bitgetApi.ts'
import { bitget, discoverBitget } from '../src/cex/bitget.ts'
import { corridorFor } from '../src/adapters/index.ts'
import { isOrderNotFound } from '../src/cex/errors.ts'
import { loopPolicy } from '../src/core/closedLoopCaps.ts'
import { policyFor } from '../src/cex/registry.ts'
import { selectWatchCorridors } from '../scripts/watch.ts'
import { corridors } from '../src/core/corridors.ts'

const fake = { apiKey: 'bitget-test-key', apiSecret: 'bitget-test-secret', passphrase: 'bitget-test-pass' }
const owner = '0x' + '2b'.repeat(32)
const depositAddr = '0x' + '3c'.repeat(32)
const direct = { owner, proxyUrl: 'direct', live: true }
const profile = corridorFor('bitget')
const cetus = '0x06864a6f921804860930db6ddbe2e16acdf8504495ea7481637a1c8b9a8fe54b::cetus::CETUS'
const noDelay = { sleep: async () => {}, random: () => 0 }
const chain = (over: Record<string, string> = {}) => ({
    chain: 'SUI', needTag: 'false', withdrawable: 'true', rechargeable: 'true', withdrawFee: '15.22', extraWithdrawFee: '0',
    minDepositAmount: '0.7', minWithdrawAmount: '380.5', contractAddress: cetus, withdrawMinScale: '8', ...over,
})
const ok = (data: unknown) => ({ status: 200, headers: {}, body: JSON.stringify({ code: '00000', msg: 'success', data }) })
const settings = { accountMode: 'unified', assetMode: 'multi_assets', holdMode: 'hedge_mode', accountLevel: 'basic' }
const instrument = (over: Record<string, string> = {}) => ({
    symbol: 'CETUSUSDT', category: 'SPOT', baseCoin: 'CETUS', quoteCoin: 'USDT', status: 'online',
    pricePrecision: '5', quantityPrecision: '2', quotePrecision: '7', minOrderAmount: '1', ...over,
})

test('Bitget needs key, secret and passphrase, and uses the direct proxy by default', async () => {
    const env = { BITGET_API_KEY: 'k', BITGET_API_SECRET: 's', BITGET_API_PASSPHRASE: 'p' }
    assert.equal(policyFor('bitget').passphrase, true)
    assert.equal(hasCredentials('bitget', env), true)
    assert.equal(hasCredentials('bitget', { BITGET_API_KEY: 'k', BITGET_API_SECRET: 's' }), false)
    assert.equal(proxyFor('bitget', undefined, {}), 'direct')
    assert.equal(profile.account, 'spot')
    assert.equal(profile.adapterRevision, 3)
    assert.deepEqual(loopPolicy('bitget-sui'), { legUsd: 6, totalUsd: 12, sequential: false, ledger: new URL('../ledger/closed-loop/bitget.jsonl', import.meta.url).pathname })
})

test('Bitget is skipped without credentials while the other corridors stay selected', () => {
    const bitget = corridors.find(c => c.id === 'bitget-sui')!
    const live = selectWatchCorridors('--venue=all', {}, corridors, 'live')
    assert.deepEqual(live.skipped.find(s => s.corridor === 'bitget-sui'), { corridor: 'bitget-sui', reason: 'bitget_credentials_missing' })
    assert.ok(!live.profiles.includes(bitget))
    assert.ok(live.profiles.some(c => c.id === 'kucoin-sui') && live.profiles.some(c => c.id === 'gate-sui'))
    const partial = selectWatchCorridors('--venue=all', { BITGET_API_KEY: 'k', BITGET_API_SECRET: 's' }, corridors, 'live')
    assert.equal(partial.skipped.find(s => s.corridor === 'bitget-sui')?.reason, 'bitget_credentials_missing')
    const dry = selectWatchCorridors('--venue=all', {}, corridors, 'dry-run')
    assert.equal(dry.skipped.find(s => s.corridor === 'bitget-sui')?.reason, 'bitget_credentials_missing')
    const withKeys = selectWatchCorridors('--venue=all',
        { BITGET_API_KEY: 'k', BITGET_API_SECRET: 's', BITGET_API_PASSPHRASE: 'p' }, corridors, 'live')
    assert.ok(withKeys.profiles.includes(bitget))
})

test('Bitget preview blocks writes but allows private reads; decimal places become increments', async () => {
    const invoke = bitgetApi(false)
    const saved = ['BITGET_API_KEY', 'BITGET_API_SECRET', 'BITGET_API_PASSPHRASE'].map(n => [n, process.env[n]] as const)
    for (const [n] of saved) delete process.env[n]
    try {
        await assert.rejects(invoke('read', api => api.fetchBalance()), /bitget_credentials_missing/)
    } finally {
        for (const [n, v] of saved) if (v === undefined) delete process.env[n]; else process.env[n] = v
    }
    await assert.rejects(invoke('write', api => api.createOrder('CETUS/USDT', 'market', 'buy', 1)), /bitget_private_disabled/)
    assert.equal(bitgetPair('CETUS-USDT'), 'CETUSUSDT')
    assert.throws(() => bitgetPair('CETUS_USDT'), /invalid_bitget_pair/)
    assert.equal(stepOf('0'), '1')
    assert.equal(stepOf('2'), '0.01')
    assert.equal(stepOf('6'), '0.000001')
    assert.throws(() => stepOf(''), /bitget_invalid_pair/)
    assert.throws(() => bitget(profile, direct, invoke) && bitget({ ...profile, account: 'unified' }, direct, invoke), /unsupported_account/)
})

test('Bitget transport signs ACCESS headers with the passphrase, retries GET 429 and never retries writes', async () => {
    const sleeps: number[] = []
    const seen: Record<string, string>[] = []
    let attempts = 0
    let assetHits = 0
    const pub = (async (url: string) => {
        const href = String(url)
        if (href.includes('/coins')) return new Response(JSON.stringify({ code: '00000', data: [] }))
        return new Response(JSON.stringify({ code: '00000', data: [] }))
    }) as typeof fetch
    const invoke = bitgetApi(true, pub, {
        ...noDelay, credentials: fake, sleep: async ms => { sleeps.push(ms) },
        transport: async (method, path, headers) => {
            attempts++
            seen.push(headers)
                        if (path.includes('/margin/currencies')) return ok([])
            if (path.includes('/coins')) return ok([{ coin: 'SUI', chains: [chain()] }, { coin: 'USDT', chains: [] }])
            if (path.includes('/symbols') || path.includes('/instruments')) return ok([instrument({ symbol: 'SUIUSDT', baseCoin: 'SUI' })])
            if (path.includes('/api/v3/account/settings')) return ok(settings)
            if (method === 'GET' && path.includes('/api/v3/account/assets') && assetHits++ < 2)
                return { status: 429, headers: { 'retry-after': '1' }, body: JSON.stringify({ code: '429', msg: 'Too Many Requests' }) }
            if (method === 'GET' && path.includes('/api/v3/account/assets'))
                return ok({ assets: [] })
            return { status: 400, headers: {}, body: JSON.stringify({ code: '43012', msg: 'Insufficient balance' }) }
        },
    })
    const bal = await invoke('read', api => api.fetchBalance())
    assert.deepEqual((bal.info as { data: { assets: unknown[] } }).data.assets, [])
    assert.deepEqual(sleeps, [1000, 2000])
    const h = seen.find(x => x['ACCESS-KEY'])!
    assert.equal(h['ACCESS-KEY'], fake.apiKey)
    assert.equal(h['ACCESS-PASSPHRASE'], fake.passphrase)
    assert.ok(h['ACCESS-SIGN'] && /^\d{13}$/.test(h['ACCESS-TIMESTAMP']))
    await assert.rejects(invoke('write', api => api.withdraw('SUI', 5, owner, { network: 'SUI' })), /bitget_43012/)
    assert.equal(seen.length >= 1, true)
})

test('Bitget lookup miss 25204 is verified absence evidence', async () => {
    const invoke = bitgetApi(true, undefined, {
        ...noDelay, credentials: fake,
        transport: async (_m, path) => path.includes('/settings') ? ok(settings)
            : ({ status: 400, headers: {}, body: JSON.stringify({ code: '25204', msg: 'Order does not exist' }) }),
    })
    let err: unknown
    try { await invoke('lookup', api => api.fetchOrder('', 'CETUS/USDT', { clientOid: 'x' })) } catch (e) { err = e }
    assert.equal(isOrderNotFound(err), true)
})

test('Bitget discovery keeps online USDT pairs on the SUI chain and resolves on-chain decimals', async () => {
    const queried: string[] = []
    const request = (async (url: string, init: RequestInit) => {
        const href = String(url)
        if (href.includes('graphql') || init?.body) {
            queried.push(JSON.parse(String(init.body)).variables.type)
            return new Response(JSON.stringify({ data: { coinMetadata: { decimals: 9 } } }))
        }
        if (href.includes('/coins')) return new Response(JSON.stringify({ code: '00000', data: [
            { coin: 'CETUS', chains: [chain()] },
            { coin: 'IKA', chains: [chain({ rechargeable: 'false', contractAddress: '0x7262::ika::IKA' })] },
            { coin: 'OFF', chains: [chain()] },
            { coin: 'ETH', chains: [{ ...chain(), chain: 'ERC20' }] },
        ] }))
        return new Response(JSON.stringify({ code: '00000', data: [
            { symbol: 'CETUSUSDT', baseCoin: 'CETUS', quoteCoin: 'USDT', status: 'online', pricePrecision: '5', quantityPrecision: '2', quotePrecision: '7', minTradeUSDT: '1' },
            { symbol: 'IKAUSDT', baseCoin: 'IKA', quoteCoin: 'USDT', status: 'online', pricePrecision: '5', quantityPrecision: '2', quotePrecision: '7', minTradeUSDT: '1' },
            { symbol: 'OFFUSDT', baseCoin: 'OFF', quoteCoin: 'USDT', status: 'halt', pricePrecision: '5', quantityPrecision: '2', quotePrecision: '7', minTradeUSDT: '1' },
        ] }))
    }) as typeof fetch
    const all = await discoverBitget({ fetch: request, includeSuspended: true })
    assert.deepEqual(all.map(x => [x.symbol, x.coinType, x.decimals]), [['CETUS', cetus, 9], ['IKA', '0x' + '0'.repeat(60) + '7262::ika::IKA', 9]])
    const strict = await discoverBitget({ fetch: request, includeSuspended: false })
    assert.deepEqual(strict.map(x => x.symbol), ['CETUS'])
})

test('Bitget adapter maps UTA precision, funding/unified accounts, transfers, addresses, orders and recordId', async () => {
    const seen: { method: string; path: string; body: string }[] = []
    let depositReads = 0
    let placed: Record<string, unknown> = {}
    const misses: [number, string][] = []
    const transport = async (method: string, path: string, _h: Record<string, string>, body: string) => {
        seen.push({ method, path, body })
        if (path.includes('/api/v3/account/settings')) return ok(settings)
        if (path.includes('/api/v2/spot/public/symbols') || path.includes('/api/v3/market/instruments'))
            return ok([instrument()])
        if (path.includes('/api/v3/account/fee-rate') || path.includes('/api/v2/common/trade-rate'))
            return ok({ makerFeeRate: '0.001', takerFeeRate: '0.001' })
        if (path.includes('/margin/currencies')) return ok([])
        if (path.includes('/api/v2/spot/public/coins')) return ok([{ coin: 'CETUS', chains: [chain()] }, { coin: 'SUI', chains: [chain({ contractAddress: '0x2::sui::SUI' })] }, { coin: 'USDT', chains: [] }])
        if (path.includes('/api/v3/account/funding-assets')) return ok([{ coin: 'USDT', available: '12.5', frozen: '0', balance: '12.5' }])
        if (path.includes('/api/v3/account/assets')) return ok({ assets: [{ coin: 'USDT', available: '50.25', locked: '1', balance: '51.25', equity: '51.25' }] })
        if (path.includes('/api/v3/account/transfer')) return ok({ transferId: 'tr-1', clientOid: 't1' })
        if (path.includes('/api/v3/account/deposit-address')) {
            depositReads++
            return ok(depositReads === 1 ? { coin: 'CETUS', chain: 'SUI', address: '', tag: null }
                : { coin: 'CETUS', chain: 'SUI', address: depositAddr, tag: null })
        }
        if (path.includes('/api/v3/trade/place-order')) {
            placed = JSON.parse(body || '{}')
            return ok({ orderId: 'ord-1', clientOid: placed.clientOid })
        }
        if (path.includes('/api/v3/trade/order-info')) {
            if (path.includes('missing-oid')) return { status: 400, headers: {}, body: JSON.stringify({ code: '25204', msg: 'Order does not exist' }) }
            return ok({
                orderId: 'ord-1', clientOid: String(placed.clientOid), symbol: 'CETUSUSDT', side: 'buy', orderType: 'market',
                orderStatus: 'filled', qty: '10.1234', cumExecQty: '100', cumExecValue: '10.12',
                feeDetail: [{ feeCoin: 'CETUS', fee: '-0.1' }],
            })
        }
        if (path.includes('/api/v3/account/withdrawal') && method === 'POST') return ok({ orderId: 'wd-9', clientOid: 'r1' })
        if (path.includes('/api/v3/account/deposit-records')) return ok([
            { orderId: 'd1', recordId: 'tx-dep', coin: 'SUI', chain: 'SUI', dest: 'on_chain', size: '5', status: 'success', toAddress: depositAddr, createdTime: String(Date.now()) },
            { orderId: 'd2', recordId: 'inner', coin: 'SUI', chain: '', dest: 'internal_transfer', size: '5', status: 'success', toAddress: '1', createdTime: String(Date.now()) },
        ])
        if (path.includes('/api/v3/account/withdrawal-records')) return ok([{
            orderId: 'wd-9', recordId: 'tx-wd', coin: 'SUI', chain: 'SUI', dest: 'on_chain', size: '5', status: 'pending',
            toAddress: owner, clientOid: 'r1', fee: '-0.01', createdTime: String(Date.now()),
        }])
        throw Error('unexpected:' + method + ' ' + path)
    }
    const pub = (async (url: string) => {
        const href = String(url)
        const data = href.includes('/coins')
            ? [{ coin: 'CETUS', chains: [chain()] }, { coin: 'SUI', chains: [chain({ contractAddress: '0x2::sui::SUI' })] }, { coin: 'USDT', chains: [] }]
            : [instrument()]
        return new Response(JSON.stringify({ code: '00000', data }))
    }) as typeof fetch
    const invoke = bitgetApi(true, pub, { ...noDelay, credentials: fake, transport })
    const ex = bitget(profile, { ...direct, sleep: async () => {}, onLookupMiss: (s, c) => misses.push([s, c]) }, invoke)
    const rules = await ex.market('CETUS-USDT')
    assert.equal(rules.takerFeeBps, 10)
    assert.equal(rules.baseIncrement, '0.01')
    assert.equal(rules.quoteIncrement, '0.0000001')
    assert.equal(rules.priceIncrement, '0.00001')
    assert.equal(rules.minFunds, '1')
    assert.equal(rules.enableTrading, true)
    const net = await ex.network('CETUS')
    assert.equal(net?.contractAddress, cetus)
    assert.equal(net?.withdrawalMinFee, '15.22')
    assert.equal(net?.withdrawalMinSize, '380.5')

    assert.deepEqual(await ex.getAccounts('USDT'), [
        { currency: 'USDT', type: 'main', available: '12.5', balance: '12.5' },
        { currency: 'USDT', type: 'trade', available: '50.25', balance: '51.25' },
    ])
    assert.deepEqual(await ex.innerTransfer({ clientOid: 't1', currency: 'USDT', from: 'main', to: 'trade', amount: '10' }), { orderId: 'tr-1' })
    const transfer = JSON.parse(seen.find(c => c.path.includes('/transfer') && c.method === 'POST')!.body)
    assert.equal(transfer.fromType, 'spot')
    assert.equal(transfer.toType, 'uta')
    assert.equal(transfer.allowBorrow, 'no')
    assert.equal(await ex.depositAddress('CETUS', owner), depositAddr)

    assert.equal(await ex.getOrderByClientOid('missing-oid', 'CETUS-USDT'), null)
    assert.deepEqual(misses, [[400, '25204']])
    await assert.rejects(ex.placeOrder({ clientOid: 'o0', symbol: 'CETUS-USDT', side: 'buy', type: 'market', funds: '0.5' }),
        /bitget_below_minimum/)
    const { orderId } = await ex.placeOrder({ clientOid: 'o1', symbol: 'CETUS-USDT', side: 'buy', type: 'market', funds: '10.1234' })
    assert.equal(orderId, 'ord-1')
    assert.equal(placed.qty, '10.1234')
    assert.equal(Object.hasOwn(placed, 'createMarketBuyOrderRequiresPrice'), false)
    assert.equal(placed.category, 'SPOT')
    const filled = await ex.getOrder('ord-1', 'CETUS-USDT')
    assert.equal(filled.isActive, false)
    assert.equal(filled.funds, '10.1234')
    assert.equal(filled.fee, '0.1')
    assert.equal(filled.feeCurrency, 'CETUS')

    await assert.rejects(ex.submitWithdrawal({ currency: 'SUI', amount: '5', address: depositAddr, chain: 'sui', remark: 'r1' }),
        /invalid_destination/)
    assert.deepEqual(await ex.submitWithdrawal({ currency: 'SUI', amount: '5', address: owner, chain: 'sui', remark: 'r1' }),
        { withdrawalId: 'wd-9' })
    const wd = JSON.parse(seen.find(c => c.method === 'POST' && c.path.includes('/withdrawal'))!.body)
    assert.equal(wd.accountType, 'funding')
    assert.equal(wd.chain, 'SUI')
    const deposits = (await ex.listDeposits('SUI')).items
    assert.deepEqual(deposits.map(x => [x.walletTxId, x.status]), [['tx-dep', 'SUCCESS']])
    const withdrawals = (await ex.listWithdrawals('SUI')).items
    assert.deepEqual(withdrawals.map(x => [x.id, x.walletTxId, x.clientOid, x.status]), [['wd-9', 'tx-wd', 'r1', 'PENDING']])
    assert.ok(seen.every(c => !c.path.includes('/api/v2/spot/account') && !c.path.includes('/api/v2/spot/wallet') && !c.path.includes('/api/v2/spot/trade')))
})

test('Bitget public market rules use the symbol fee and reject withdrawal burn fees', async () => {
    const request = (async (url: string) => {
        const href = String(url)
        if (href.includes('/coins')) return new Response(JSON.stringify({ code: '00000', data: [{ coin: 'DEEP', chains: [chain({ extraWithdrawFee: '0.1' })] }] }))
        return new Response(JSON.stringify({ code: '00000', data: [{
            symbol: 'DEEPUSDT', baseCoin: 'DEEP', quoteCoin: 'USDT', status: 'online', pricePrecision: '5', quantityPrecision: '2',
            quotePrecision: '7', minTradeUSDT: '1', takerFeeRate: '0.001', makerFeeRate: '0.001',
        }] }))
    }) as typeof fetch
    const m = bitgetMarkets(bitgetApi(false, request), false)
    assert.equal((await m.market('DEEP-USDT')).tradeSource, 'public')
    await assert.rejects(m.network('DEEP'), /bitget_extra_withdraw_fee/)
})

test('Bitget clears a cached Classic route after 40085 so the next read probes UTA again', async () => {
    const saved = ['BITGET_API_KEY', 'BITGET_API_SECRET', 'BITGET_API_PASSPHRASE'].map(n => [n, process.env[n]] as const)
    process.env.BITGET_API_KEY = fake.apiKey
    process.env.BITGET_API_SECRET = fake.apiSecret
    process.env.BITGET_API_PASSPHRASE = fake.passphrase
    const paths: string[] = []
    let probes = 0
    const transport = async (_m: string, path: string) => {
        paths.push(path)
        if (path.includes('/margin/currencies')) return ok([])
        if (path.includes('/coins')) return ok([{ coin: 'USDT', chains: [] }])
        if (path.includes('/symbols') || path.includes('/instruments')) return ok([instrument()])
        if (path.includes('/api/v3/account/settings')) {
            probes++
            if (probes === 1) return { status: 400, headers: {}, body: JSON.stringify({ code: '40018', msg: 'Invalid IP' }) }
            return ok(settings)
        }
        if (path.includes('/api/v2/spot/account/assets'))
            return { status: 400, headers: {}, body: JSON.stringify({ code: '40085', msg: 'You are in Unified Account mode' }) }
        if (path.includes('/api/v3/account/assets')) return ok({ assets: [{ coin: 'USDT', available: '1', locked: '0', balance: '1' }] })
        throw Error('unexpected:' + path)
    }
    try {
        const invoke = bitgetApi(true, undefined, { ...noDelay, transport })
        const bal = await invoke('read', async api => {
            await assert.rejects(api.fetchBalance(), /40085|40018/)
            assert.equal(api.options.uta, undefined)
            return api.fetchBalance()
        })
        assert.equal((bal.info as { data: { assets: { available: string }[] } }).data.assets[0].available, '1')
        assert.ok(probes >= 2, paths.join(' '))
        assert.ok(paths.some(p => p.includes('/api/v3/account/assets')), paths.join(' '))
    } finally {
        for (const [n, v] of saved) if (v === undefined) delete process.env[n]; else process.env[n] = v
    }
})

test('Bitget loads spot markets once per client and never requests mix contracts', async () => {
    const paths: string[] = []
    const original = globalThis.fetch
    globalThis.fetch = (async (url: string) => {
        const path = new URL(String(url)).pathname
        paths.push(path)
        if (path.includes('/coins')) return new Response(JSON.stringify({ code: '00000', data: [{ coin: 'CETUS', chains: [chain()] }] }))
        if (path.includes('/margin/currencies')) return new Response(JSON.stringify({ code: '00000', data: [] }))
        return new Response(JSON.stringify({ code: '00000', data: [instrument()] }))
    }) as typeof fetch
    try {
        const invoke = bitgetApi(false)
        const markets = bitgetMarkets(invoke, false)
        await markets.market('CETUS-USDT')
        await markets.market('CETUS-USDT')
        await markets.network('CETUS')
        await markets.network('CETUS')
        const symbols = paths.filter(p => p.includes('/spot/public/symbols') || p.includes('/market/instruments')).length
        assert.equal(paths.filter(p => p.includes('/mix/')).length, 0, paths.join(' '))
        assert.equal(paths.filter(p => p.includes('/spot/public/symbols')).length, 1, paths.join(' '))
        assert.ok(symbols >= 1)
    } finally {
        globalThis.fetch = original
    }
})
