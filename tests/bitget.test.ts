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

test('Bitget needs key, secret and passphrase, and uses the direct proxy by default', async () => {
    const env = { BITGET_API_KEY: 'k', BITGET_API_SECRET: 's', BITGET_API_PASSPHRASE: 'p' }
    assert.equal(policyFor('bitget').passphrase, true)
    assert.equal(hasCredentials('bitget', env), true)
    assert.equal(hasCredentials('bitget', { BITGET_API_KEY: 'k', BITGET_API_SECRET: 's' }), false)
    assert.equal(proxyFor('bitget', undefined, {}), 'direct')
    assert.equal(profile.account, 'spot')
    assert.deepEqual(loopPolicy('bitget-sui'), { legUsd: 2.5, totalUsd: 5, sequential: false, ledger: '/tmp/dex-arb-bitget-sui-loop.jsonl' })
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
    const call = bitgetApi(false)
    const saved = ['BITGET_API_KEY', 'BITGET_API_SECRET', 'BITGET_API_PASSPHRASE'].map(n => [n, process.env[n]] as const)
    for (const [n] of saved) delete process.env[n]
    try {
        await assert.rejects(call('/api/v2/spot/account/assets', { coin: 'SUI' }, true), /bitget_credentials_missing/)
    } finally {
        for (const [n, v] of saved) if (v === undefined) delete process.env[n]; else process.env[n] = v
    }
    await assert.rejects(call('/api/v2/spot/trade/place-order', {}, true, { symbol: 'CETUSUSDT' }), /bitget_private_disabled/)
    assert.equal(bitgetPair('CETUS-USDT'), 'CETUSUSDT')
    assert.throws(() => bitgetPair('CETUS_USDT'), /invalid_bitget_pair/)
    assert.equal(stepOf('0'), '1')
    assert.equal(stepOf('2'), '0.01')
    assert.equal(stepOf('6'), '0.000001')
    assert.throws(() => stepOf(''), /bitget_invalid_pair/)
    assert.throws(() => bitget(profile, direct, call) && bitget({ ...profile, account: 'unified' }, direct, call), /unsupported_account/)
})

test('Bitget v2 transport signs ACCESS headers with the passphrase, retries GET 429 and never retries writes', async () => {
    const sleeps: number[] = []
    const seen: Record<string, string>[] = []
    let attempts = 0
    const call = bitgetApi(true, undefined, {
        ...noDelay, credentials: fake, sleep: async ms => { sleeps.push(ms) },
        transport: async (method, path, headers) => {
            attempts++
            seen.push(headers)
            if (method === 'GET' && path.includes('account/assets') && attempts < 3)
                return { status: 429, headers: { 'retry-after': '1' }, body: JSON.stringify({ code: '429', msg: 'Too Many Requests' }) }
            if (method === 'GET' && path.includes('account/assets'))
                return { status: 200, headers: {}, body: JSON.stringify({ code: '00000', msg: 'success', data: [] }) }
            return { status: 400, headers: {}, body: JSON.stringify({ code: '43012', msg: 'Insufficient balance' }) }
        },
    })
    assert.deepEqual(await call('/api/v2/spot/account/assets', { coin: 'USDT' }, true), [])
    assert.deepEqual(sleeps, [1000, 2000])
    const h = seen[0]
    assert.equal(h['ACCESS-KEY'], fake.apiKey)
    assert.equal(h['ACCESS-PASSPHRASE'], fake.passphrase)
    assert.ok(h['ACCESS-SIGN'] && /^\d{13}$/.test(h['ACCESS-TIMESTAMP']))
    await assert.rejects(call('/api/v2/spot/trade/place-order', {}, true, { symbol: 'CETUSUSDT' }), /bitget_43012/)
    assert.equal(attempts, 4)
})

test('Bitget lookup miss 43001 is verified absence evidence', async () => {
    const call = bitgetApi(true, undefined, {
        ...noDelay, credentials: fake,
        transport: async () => ({ status: 400, headers: {}, body: JSON.stringify({ code: '43001', msg: 'The order does not exist' }) }),
    })
    let err: unknown
    try { await call('/api/v2/spot/trade/orderInfo', { clientOid: 'x' }, true) } catch (e) { err = e }
    assert.equal(isOrderNotFound(err), true)
})

test('Bitget discovery keeps online USDT pairs on the SUI chain and resolves on-chain decimals', async () => {
    const queried: string[] = []
    const request = (async (_url: string, init: RequestInit) => {
        queried.push(JSON.parse(String(init.body)).variables.type)
        return new Response(JSON.stringify({ data: { coinMetadata: { decimals: 9 } } }))
    }) as typeof fetch
    const coins = [
        { coin: 'CETUS', chains: [chain()] },
        { coin: 'IKA', chains: [chain({ rechargeable: 'false', contractAddress: '0x7262::ika::IKA' })] },
        { coin: 'OFF', chains: [chain()] },
        { coin: 'ETH', chains: [{ ...chain(), chain: 'ERC20' }] },
    ]
    const pairs = [
        { symbol: 'CETUSUSDT', baseCoin: 'CETUS', quoteCoin: 'USDT', status: 'online' },
        { symbol: 'IKAUSDT', baseCoin: 'IKA', quoteCoin: 'USDT', status: 'online' },
        { symbol: 'OFFUSDT', baseCoin: 'OFF', quoteCoin: 'USDT', status: 'halt' },
    ]
    const call = async <T>(path: string) => (path.endsWith('/coins') ? coins : pairs) as T
    const all = await discoverBitget({ fetch: request, includeSuspended: true }, call)
    assert.deepEqual(all.map(x => [x.symbol, x.coinType, x.decimals]), [['CETUS', cetus, 9], ['IKA', '0x' + '0'.repeat(60) + '7262::ika::IKA', 9]])
    const strict = await discoverBitget({ fetch: request, includeSuspended: false }, call)
    assert.deepEqual(strict.map(x => x.symbol), ['CETUS'])
})

test('Bitget adapter maps precision, funding/spot accounts, transfers, addresses, orders and txId records', async () => {
    const calls: { path: string; params?: Record<string, string>; body?: Record<string, unknown> }[] = []
    let depositReads = 0
    const misses: [number, string][] = []
    const mock = async <T>(path: string, params: Record<string, string> = {}, _priv = false, body?: object): Promise<T> => {
        calls.push({ path, params, body: body as Record<string, unknown> | undefined })
        if (path === '/api/v2/spot/public/symbols') return [{
            symbol: 'CETUSUSDT', baseCoin: 'CETUS', quoteCoin: 'USDT', status: 'online', pricePrecision: '5',
            quantityPrecision: '2', quotePrecision: '7', minTradeUSDT: '1', takerFeeRate: '0.001', makerFeeRate: '0.001',
        }] as T
        if (path === '/api/v2/common/trade-rate') return { makerFeeRate: '0.001', takerFeeRate: '0.001' } as T
        if (path === '/api/v2/spot/public/coins') return [{ coin: 'CETUS', chains: [chain()] }] as T
        if (path === '/api/v2/account/funding-assets') return [{ coin: params.coin, available: '12.5', frozen: '' }] as T
        if (path === '/api/v2/spot/account/assets') return [{ coin: params.coin, available: '50.25', frozen: '1', locked: '0' }] as T
        if (path === '/api/v2/spot/wallet/transfer') return { transferId: 'tr-1', clientOid: 't1' } as T
        if (path === '/api/v2/spot/wallet/deposit-address') {
            depositReads++
            return (depositReads === 1 ? { coin: 'CETUS', chain: 'SUI', address: '' }
                : { coin: 'CETUS', chain: 'SUI', address: depositAddr, tag: '' }) as T
        }
        if (path === '/api/v2/spot/trade/place-order') return { orderId: 'ord-1' } as T
        if (path === '/api/v2/spot/trade/orderInfo') {
            if (params.clientOid === 'missing-oid') return [] as T
            const placed = calls.find(c => c.path === '/api/v2/spot/trade/place-order')!.body!
            return [{
                orderId: 'ord-1', clientOid: String(placed.clientOid), symbol: 'CETUSUSDT', side: 'buy', orderType: 'market',
                status: 'filled', size: '10.1234', baseVolume: '100', quoteVolume: '10.12',
                feeDetail: JSON.stringify({ newFees: { c: 0, d: 0, r: -0.1, t: -0.1 } }),
            }] as T
        }
        if (path === '/api/v2/spot/wallet/withdrawal') return { orderId: 'wd-9' } as T
        if (path === '/api/v2/spot/wallet/deposit-records') return [
            { orderId: 'd1', tradeId: 'tx-dep', coin: 'SUI', chain: 'SUI', dest: 'on_chain', size: '5', status: 'success', toAddress: depositAddr },
            { orderId: 'd2', tradeId: 'inner', coin: 'SUI', chain: '', dest: 'internal_transfer', size: '5', status: 'success', toAddress: '1' },
        ] as T
        if (path === '/api/v2/spot/wallet/withdrawal-records') return [{
            orderId: 'wd-9', tradeId: 'tx-wd', coin: 'SUI', chain: 'SUI', dest: 'on_chain', size: '5', status: 'pending',
            toAddress: owner, clientOid: 'r1',
        }] as T
        throw Error('unexpected:' + path)
    }
    const ex = bitget(profile, { ...direct, sleep: async () => {}, onLookupMiss: (s, c) => misses.push([s, c]) }, mock)
    assert.equal(ex.singleAccount, undefined)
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
    assert.equal(net?.isWithdrawEnabled, true)

    assert.deepEqual(await ex.getAccounts('USDT'), [
        { currency: 'USDT', type: 'main', available: '12.5', balance: '12.5' },
        { currency: 'USDT', type: 'trade', available: '50.25', balance: '51.25' },
    ])
    assert.deepEqual(await ex.innerTransfer({ clientOid: 't1', currency: 'USDT', from: 'main', to: 'trade', amount: '10' }), { orderId: 'tr-1' })
    assert.deepEqual(calls.find(c => c.path === '/api/v2/spot/wallet/transfer')!.body,
        { fromType: 'p2p', toType: 'spot', amount: '10', coin: 'USDT', clientOid: 't1' })
    assert.equal(await ex.depositAddress('CETUS', owner), depositAddr)

    assert.equal(await ex.getOrderByClientOid('missing-oid', 'CETUS-USDT'), null)
    assert.deepEqual(misses, [[200, '00000']])
    await assert.rejects(ex.placeOrder({ clientOid: 'o0', symbol: 'CETUS-USDT', side: 'buy', type: 'market', funds: '0.5' }),
        /bitget_below_minimum/)
    const { orderId } = await ex.placeOrder({ clientOid: 'o1', symbol: 'CETUS-USDT', side: 'buy', type: 'market', funds: '10.1234' })
    assert.equal(orderId, 'ord-1')
    assert.equal(calls.find(c => c.path === '/api/v2/spot/trade/place-order')!.body!.size, '10.1234')
    const filled = await ex.getOrder('ord-1', 'CETUS-USDT')
    assert.equal(filled.isActive, false)
    assert.equal(filled.funds, '10.1234')
    assert.equal(filled.fee, '0.1')
    assert.equal(filled.feeCurrency, 'CETUS')

    await assert.rejects(ex.submitWithdrawal({ currency: 'SUI', amount: '5', address: depositAddr, chain: 'sui', remark: 'r1' }),
        /invalid_destination/)
    assert.deepEqual(await ex.submitWithdrawal({ currency: 'SUI', amount: '5', address: owner, chain: 'sui', remark: 'r1' }),
        { withdrawalId: 'wd-9' })
    const deposits = (await ex.listDeposits('SUI')).items
    assert.deepEqual(deposits.map(x => [x.walletTxId, x.status]), [['tx-dep', 'SUCCESS']])
    const withdrawals = (await ex.listWithdrawals('SUI')).items
    assert.deepEqual(withdrawals.map(x => [x.id, x.walletTxId, x.clientOid, x.status]), [['wd-9', 'tx-wd', 'r1', 'PENDING']])
})

test('Bitget public market rules use the symbol fee and reject withdrawal burn fees', async () => {
    const call = async <T>(path: string) => (path.endsWith('/symbols') ? [{
        symbol: 'DEEPUSDT', baseCoin: 'DEEP', quoteCoin: 'USDT', status: 'online', pricePrecision: '5', quantityPrecision: '2',
        quotePrecision: '7', minTradeUSDT: '1', takerFeeRate: '0.001', makerFeeRate: '0.001',
    }] : [{ coin: 'DEEP', chains: [chain({ extraWithdrawFee: '0.1' })] }]) as T
    const m = bitgetMarkets(call, false)
    assert.equal((await m.market('DEEP-USDT')).tradeSource, 'public')
    await assert.rejects(m.network('DEEP'), /bitget_extra_withdraw_fee/)
})
