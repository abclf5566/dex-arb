import assert from 'node:assert/strict'
import net from 'node:net'
import test from 'node:test'
import { DIRECT, LOCAL_SOCKS, privateApi, publicClient } from '../src/cex/ccxtFactory.ts'

const credentials = { apiKey: 'dummy', apiSecret: 'dummy', passphrase: 'dummy' }

test('direct KuCoin public and private requests force IPv4 on the socket', async t => {
    const url = 'http://localhost:8080'
    const pub = await publicClient('kucoin')
    const priv = await privateApi('kucoin', DIRECT, {}, { credentials })
    const connections = t.mock.method(net, 'connect', () => { throw Error('offline') })
    await assert.rejects(pub.fetch(url))
    await priv.loadFetchImplementation()
    const dispatcher = priv.fetchDispatcher
    assert.ok(dispatcher)
    priv.fetchDispatcher = undefined
    await assert.rejects(priv.fetch(url))
    assert.equal(priv.fetchDispatcher, dispatcher)
    for (const call of connections.mock.calls) {
        const options = call.arguments[0] as unknown as net.TcpNetConnectOpts
        assert.equal(options.family, 4)
        assert.equal(options.autoSelectFamily, false)
    }
    assert.equal(connections.mock.calls.length, 2)
})

test('other venues and SOCKS keep the unmodified CCXT loader', async () => {
    for (const venue of ['gate', 'bybit', 'bitget', 'kucoin'] as const) {
        const api = await privateApi(venue, venue === 'kucoin' ? LOCAL_SOCKS : DIRECT, {}, { credentials })
        assert.equal(api.loadFetchImplementation, Object.getPrototypeOf(api).loadFetchImplementation)
        assert.equal(api.setFetchProxyOptions, Object.getPrototypeOf(api).setFetchProxyOptions)
        assert.equal(api.fetchDispatcher, undefined)
    }
})
