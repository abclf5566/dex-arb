import test from 'node:test'
import assert from 'node:assert/strict'
import { bybitApi } from '../src/cex/bybitApi.ts'
import { bitgetApi } from '../src/cex/bitgetApi.ts'
import { mexcApi } from '../src/cex/mexcApi.ts'
import { gateApi } from '../src/cex/gateApi.ts'
import { createKucoinPrivateClient } from '../src/cex/kucoinPrivateClient.ts'
import { credentialEnv, venueIds } from '../src/cex/registry.ts'
import { corridorFor } from '../src/adapters/index.ts'
import { mexc as createMexc } from '../src/cex/mexc.ts'

// Dry-run shares the API credentials for reads, so every state-changing endpoint must be refused before any request.
test('dry-run refuses order, transfer, withdrawal and address-creation writes on all venues', async t => {
    const saved = venueIds.flatMap(id => Object.values(credentialEnv(id))).map(name => [name, process.env[name]] as const)
    t.after(() => { for (const [name, value] of saved) if (value === undefined) delete process.env[name]; else process.env[name] = value })
    for (const id of venueIds) for (const field of ['KEY', 'SECRET', 'PASSPHRASE'])
        process.env[id.toUpperCase() + '_API_' + field] = 'fixture-' + field.toLowerCase()

    const seen: string[] = []
    const transport = async (_m: string, path: string) => {
        seen.push(path)
        return { status: 500, headers: {}, body: '{}' }
    }
    const bybit = bybitApi(false), bitget = bitgetApi(false), gate = gateApi(false), mexc = mexcApi(false, undefined, { transport })
    const owner = '0x' + '12'.repeat(32)
    const adapter = createMexc(corridorFor('mexc'), { owner, live: false, proxyUrl: 'direct' }, mexc)
    const writes: [string, () => Promise<unknown>][] = [
        ['bybit_private_disabled', () => bybit('/v5/order/create', {}, true, { symbol: 'CETUSUSDT' })],
        ['bybit_private_disabled', () => bybit('/v5/asset/transfer/inter-transfer', {}, true, {})],
        ['bybit_private_disabled', () => bybit('/v5/asset/withdraw/create', {}, true, {})],
        ['bitget_private_disabled', () => bitget('write', api => api.createOrder('CETUS/USDT', 'market', 'buy', 1))],
        ['bitget_private_disabled', () => bitget('write', api => api.transfer('USDT', 1, 'funding', 'uta'))],
        ['bitget_private_disabled', () => bitget('write', api => api.withdraw('SUI', 5, '0x'+'2b'.repeat(32), { network: 'SUI' }))],
        ['mexc_private_disabled', () => mexc('write', api => api.createOrder('SUI/USDT', 'market', 'sell', 1))],
        ['mexc_private_disabled', () => mexc('write', api => api.withdraw('SUI', 5, '0x' + '2b'.repeat(32), { netWork: 'SUI' }))],
        ['mexc_private_disabled', () => adapter.placeOrder({ symbol: 'SUI-USDT', side: 'sell', type: 'market', size: '1.239', clientOid: 'client' })],
        ['mexc_private_disabled', () => adapter.submitWithdrawal({ currency: 'SUI', amount: '2', chain: 'sui', address: owner, remark: 'tracking' })],
        ['gate_private_disabled', () => gate('/spot/orders', {}, true, {})],
        ['gate_private_disabled', () => gate('/withdrawals', {}, true, {})],
        ['gate_private_disabled', () => gate('/wallet/deposit_address', { currency: 'SUI' }, true)],
    ]
    const kucoin = createKucoinPrivateClient({ live: false })
    writes.push(
        ['kucoin_private_disabled', () => kucoin.placeOrder({ symbol: 'CETUS-USDT', side: 'sell', type: 'market', size: '1', clientOid: 'x' }, {}),],
        ['kucoin_private_disabled', () => kucoin.innerTransfer({ clientOid: 'x', currency: 'USDT', from: 'main', to: 'trade', amount: '1' })],
        ['kucoin_private_disabled', () => kucoin.createDepositAddress!('SUI', 'sui')],
    )
    for (const [reason, send] of writes) await assert.rejects(send, new RegExp(reason))
    assert.deepEqual(seen, [])

    // Read-only private endpoints pass the dry-run guard and reach the injected transport.
    for (const read of [
        () => bybitApi(false, undefined, { transport })('/v5/account/fee-rate', { category: 'spot' }, true),
        () => bitgetApi(false, undefined, { transport })('read', api => api.fetchBalance()),
        () => mexcApi(false, undefined, { transport })('read', api => api.spotPrivateGetCapitalDepositAddress({ coin: 'SUI' })),
        () => gateApi(false, undefined, { transport })('/spot/accounts', { currency: 'USDT' }, true),
        () => createKucoinPrivateClient({ live: false, transport }).getAccounts('USDT'),
    ]) {
        const error = await read().then(() => '', (e: Error) => e.message)
        assert.doesNotMatch(error, /private_disabled/)
    }
    assert.equal(seen.length, 5, seen.join(' '))
})
