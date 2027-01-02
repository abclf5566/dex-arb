import { moveFunds } from '../src/execution/corridor/engineHelpers.ts'
import { makeBitgetDefaults, ok } from './bitgetFixture.ts'
import { makeSpotCase } from './spotFixture.ts'
import test from 'node:test'
import assert from 'node:assert/strict'
import { bitgetApi, bitgetMarkets, bitgetPair, stepOf } from '../src/cex/bitgetApi.ts'
import { bitget, discoverBitget } from '../src/cex/bitget.ts'
import { corridorFor } from '../src/adapters/index.ts'
import { isOrderNotFound } from '../src/cex/errors.ts'
import { loopPolicy } from '../src/core/corridors.ts'

const { fake, settings, owner, depositAddr } = makeBitgetDefaults()
const direct = { owner, proxyUrl: 'direct', live: true }
const profile = corridorFor('bitget')
const cetus = '0x06864a6f921804860930db6ddbe2e16acdf8504495ea7481637a1c8b9a8fe54b::cetus::CETUS'
const noDelay = { sleep: async () => {}, random: () => 0 }
const chain = (over: Record<string, string> = {}) => ({
    chain: 'SUI', needTag: 'false', withdrawable: 'true', rechargeable: 'true', withdrawFee: '15.22', extraWithdrawFee: '0',
    minDepositAmount: '0.7', minWithdrawAmount: '380.5', contractAddress: cetus, withdrawMinScale: '8', ...over,
})
const instrument = (over: Record<string, string> = {}) => ({
    symbol: 'CETUSUSDT', category: 'SPOT', baseCoin: 'CETUS', quoteCoin: 'USDT', status: 'online',
    pricePrecision: '5', quantityPrecision: '2', quotePrecision: '7', minOrderAmount: '1', ...over,
})

const publicPair = (baseCoin: string, status = 'online') => ({
    symbol: baseCoin + 'USDT', baseCoin, quoteCoin: 'USDT', status, pricePrecision: '5', quantityPrecision: '2', quotePrecision: '7', minTradeUSDT: '1',
})
const publicMarkets = (coins: unknown[], pair: unknown = instrument()): typeof fetch =>
    async url => Response.json({ code: '00000', data: String(url).includes('/coins') ? coins : [pair] })

test('Bitget spot account, revision and loop caps', () => {
    assert.equal(profile.account, 'spot')
    assert.equal(profile.adapterRevision, 13)
    assert.deepEqual(loopPolicy('bitget-sui'), { legUsd: 6, totalUsd: 12, sequential: false,
        ledger: new URL('../ledger/closed-loop/bitget.jsonl', import.meta.url).pathname })
})

test('Bitget pair format, decimal increments and account validation', () => {
    const invoke = bitgetApi(false)
    assert.equal(bitgetPair('CETUS-USDT'), 'CETUSUSDT')
    assert.throws(() => bitgetPair('CETUS_USDT'), /invalid_bitget_pair/)
    for (const [places, step] of [['0', '1'], ['2', '0.01'], ['6', '0.000001']]) assert.equal(stepOf(places), step)
    assert.throws(() => stepOf(''), /bitget_invalid_pair/)
    assert.throws(() => bitget(profile, direct, invoke) && bitget({ ...profile, account: 'unified' }, direct, invoke), /unsupported_account/)
})

test('Bitget transport signs ACCESS headers with the passphrase', async () => {
    const seen: Record<string, string>[] = []
    const invoke = bitgetApi(true, undefined, { credentials: fake, transport: async (_, _path, headers) => {
        seen.push(headers)
        return ok(settings)
    } })
    await invoke('read', api => api.privateUtaGetV3AccountSettings())
    const h = seen.find(x => x['ACCESS-KEY'])!
    assert.equal(h['ACCESS-KEY'], fake.apiKey)
    assert.equal(h['ACCESS-PASSPHRASE'], fake.passphrase)
    assert.ok(h['ACCESS-SIGN'] && /^\d{13}$/.test(h['ACCESS-TIMESTAMP']))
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
    const request = (async (url: string, init: RequestInit) => {
        const href = String(url)
        if (href.includes('graphql') || init?.body) {
            assert.ok(JSON.parse(String(init.body)).variables.type)
            return new Response(JSON.stringify({ data: { coinMetadata: { decimals: 9 } } }))
        }
        if (href.includes('/coins')) return new Response(JSON.stringify({ code: '00000', data: [
            { coin: 'CETUS', chains: [chain()] },
            { coin: 'IKA', chains: [chain({ rechargeable: 'false', contractAddress: '0x7262::ika::IKA' })] },
            { coin: 'OFF', chains: [chain()] },
            { coin: 'ETH', chains: [{ ...chain(), chain: 'ERC20' }] },
        ] }))
        return new Response(JSON.stringify({ code: '00000', data: [
            publicPair('CETUS'), publicPair('IKA'), publicPair('OFF', 'halt'),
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
    const spot = makeSpotCase('bitget')
    const coins = [{ coin: 'CETUS', chains: [chain()] }, { coin: 'SUI', chains: [chain({ contractAddress: '0x2::sui::SUI' })] }, { coin: 'USDT', chains: [] }]
    const transport = async (method: string, path: string, _h: Record<string, string>, body: string) => {
        seen.push({ method, path, body })
        if (path.includes('/api/v3/account/settings')) return ok(settings)
        if (path.includes('/api/v2/spot/public/symbols') || path.includes('/api/v3/market/instruments'))
            return ok([instrument()])
        if (path.includes('/api/v3/account/fee-rate') || path.includes('/api/v2/common/trade-rate'))
            return ok({ makerFeeRate: '0.001', takerFeeRate: '0.001' })
        if (path.includes('/margin/currencies')) return ok([])
        if (path.includes('/api/v2/spot/public/coins')) return ok(coins)
        if (path.includes('/api/v3/account/funding-assets')) return ok([{ coin: 'USDT', available: '12.5', frozen: '0', balance: '12.5' }])
        if (path.includes('/api/v3/account/assets'))
            return ok({ assets: [{ coin: 'USDT', available: '50.25', locked: '1', balance: '51.25', equity: '51.25' }] })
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
            { orderId: 'd1', recordId: 'tx-dep', coin: 'SUI', chain: 'SUI', dest: 'on_chain', size: '5', status: 'success',
                toAddress: depositAddr, createdTime: String(Date.now()) },
            { orderId: 'd2', recordId: 'inner', coin: 'SUI', chain: '', dest: 'internal_transfer', size: '5', status: 'success',
                toAddress: '1', createdTime: String(Date.now()) },
        ])
        if (path.includes('/api/v3/account/withdrawal-records')) return ok([{
            orderId: 'wd-9', recordId: 'tx-wd', coin: 'SUI', chain: 'SUI', dest: 'on_chain', size: '5', status: 'pending',
            toAddress: owner, clientOid: 'r1', fee: '-0.01', createdTime: String(Date.now()),
        }])
        throw Error('unexpected:' + method + ' ' + path)
    }
    const invoke = bitgetApi(true, publicMarkets(coins), { ...noDelay, credentials: fake, transport })
    const ex = bitget(profile, { ...direct, ...spot.options }, invoke)
    const { rules, net } = await spot.checkMarket(ex)
    assert.deepEqual({ priceIncrement: rules.priceIncrement, minFunds: rules.minFunds, enableTrading: rules.enableTrading },
        { priceIncrement: '0.00001', minFunds: '1', enableTrading: true })
    assert.equal(net?.contractAddress, cetus)
    assert.equal(net?.withdrawalMinSize, '380.5')
    const moved = await ex.innerTransfer({ clientOid: 't1', currency: 'USDT', from: 'main', to: 'trade', amount: '10' })
    assert.deepEqual(moved, { orderId: 'tr-1', transferredAmount: '10' })
    const transfer = JSON.parse(seen.find(c => c.path.includes('/transfer') && c.method === 'POST')!.body)
    assert.deepEqual({ fromType: transfer.fromType, toType: transfer.toType, allowBorrow: transfer.allowBorrow },
        { fromType: 'spot', toType: 'uta', allowBorrow: 'no' })
    await spot.checkLookup(ex, owner, depositAddr)
    await assert.rejects(ex.placeOrder({ clientOid: 'o0', symbol: 'CETUS-USDT', side: 'buy', type: 'market', funds: '0.5' }),
        /bitget_below_minimum/)
    const filled = await spot.checkBuy(ex)
    assert.equal(placed.qty, '10.1234')
    assert.equal(Object.hasOwn(placed, 'createMarketBuyOrderRequiresPrice'), false)
    assert.equal(placed.category, 'SPOT')
    assert.equal(filled.funds, '10.1234')

    const withdrawal = { currency: 'SUI', amount: '5', chain: 'sui', remark: 'r1' }
    await assert.rejects(ex.submitWithdrawal({ ...withdrawal, address: depositAddr }), /invalid_destination/)
    assert.deepEqual(await ex.submitWithdrawal({ ...withdrawal, address: owner }), { withdrawalId: 'wd-9' })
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
    const pair = { ...publicPair('DEEP'), takerFeeRate: '0.001', makerFeeRate: '0.001' }
    const request = publicMarkets([{ coin: 'DEEP', chains: [chain({ extraWithdrawFee: '0.1' })] }], pair)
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

const magma = { currency: 'MAGMA', amount: '1.756998226', from: 'main', to: 'trade', clientOid: 'magma-1' } as const
function magmaCase(main: string, trade: string, failures = 0) {
    const coin = magma.currency, coins = [{ coin, chains: [chain({ withdrawMinScale: '8' })] }]
    const pair = instrument({ symbol: 'MAGMAUSDT', baseCoin: coin })
    const amounts: string[] = [], waits: number[] = []
    const invoke = bitgetApi(true, publicMarkets(coins, pair), { ...noDelay, credentials: fake, transport: async (method, path, _, body) => {
        if (path.includes('/settings')) return ok(settings)
        if (path.includes('/margin/currencies')) return ok([])
        if (path.includes('/coins')) return ok(coins)
        if (path.includes('/symbols') || path.includes('/instruments')) return ok([pair])
        if (path.includes('/api/v3/account/funding-assets')) return ok([{ coin, available: main, balance: main }])
        if (path.includes('/api/v3/account/assets')) return ok({ assets: [{ coin, available: trade, balance: trade }] })
        if (method !== 'POST' || !path.includes('/api/v3/account/transfer')) throw Error('unexpected:' + path)
        amounts.push(String(JSON.parse(body).amount))
        if (amounts.length <= failures) {
            main = '1.712345679'
            const error = { code: '43117', msg: 'Exceeded max transferable quantity', data: null }
            return { status: 400, headers: {}, body: JSON.stringify(error) }
        }
        trade = amounts.at(-1)!
        return ok({ transferId: 'tr-magma' })
    } })
    const ex = bitget(profile, { ...direct, sleep: async ms => { waits.push(ms) } }, invoke)
    return { ex, amounts, waits }
}

for (const [main, trade, orderId] of [['2', '0', 'tr-magma'], ['0', '1.75699822', 'bitget-transfer-noop']]) {
    test('Bitget moveFunds accepts 8-decimal MAGMA credit for ' + orderId, async t => {
        const { ex, amounts } = magmaCase(main, trade)
        const transfer = t.mock.method(ex, 'innerTransfer')
        await moveFunds(ex, () => {}, 0, magma)
        assert.deepEqual(await transfer.mock.calls[0].result, { orderId, transferredAmount: '1.75699822' })
        assert.deepEqual(amounts, main === '0' ? [] : ['1.75699822'])
    })
}

test('Bitget 43117 backs off and clamps MAGMA to the refreshed funding balance', async () => {
    const { ex, amounts, waits } = magmaCase(magma.amount, '0', 1)
    assert.deepEqual(await ex.innerTransfer(magma), { orderId: 'tr-magma', transferredAmount: '1.71234567' })
    assert.deepEqual(amounts, ['1.75699822', '1.71234567'])
    assert.ok(waits.length === 1 && waits[0] > 0)
})

test('Bitget preserves the fourth 43117 rejection', async () => {
    const { ex, amounts, waits } = magmaCase(magma.amount, '0', 4)
    await assert.rejects(ex.innerTransfer(magma), /bitget_43117/)
    assert.equal(amounts.length, 4)
    assert.equal(waits.length, 3)
})
