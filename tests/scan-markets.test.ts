import test from 'node:test'
import assert from 'node:assert/strict'
import { bitgetApi, bitgetMarkets, bitgetSpotPairs } from '../src/cex/bitgetApi.ts'
import { privateApi, publicClient } from '../src/cex/ccxtFactory.ts'
import { depth } from '../src/cex/unified.ts'

test('spot books use public depth endpoints and leave market indexes unloaded', async () => {
  const book = { current: 123456789, bids: [['1', '3']], asks: [['2', '4']] }
  for (const [venue, id, path, body] of [
    ['kucoin', 'SUI-USDT', '/market/orderbook/level2_100', { code: '200000', data: book }],
    ['gate', 'SUI_USDT', '/spot/order_book', book],
    ['bybit', 'SUIUSDT', '/v5/market/orderbook', { retCode: 0, result: { b: book.bids, a: book.asks } }],
    ['mexc', 'SUIUSDT', '/depth', book],
    ['bitget', 'SUIUSDT', '/spot/market/orderbook', { code: '00000', data: book }],
  ] as const) {
    const paths: string[] = []
    const api = await publicClient(venue, async url => {
      paths.push(new URL(String(url)).pathname)
      return Response.json(body)
    })
    assert.deepEqual(await depth(api, id, 100), { bids: [[1, 3]], asks: [[2, 4]] })
    assert.equal(paths.length, 1)
    assert.ok(paths[0].endsWith(path), paths[0])
    assert.equal(api.markets, undefined)
  }
})

test('Bitget concurrent public and private loads share one spot snapshot and its precision', async t => {
  const instrument = {
    symbol: 'DEEPUSDT', baseCoin: 'DEEP', quoteCoin: 'USDT', status: 'online', pricePrecision: '5',
    quantityPrecision: '2', quotePrecision: '4', minOrderAmount: '1', takerFeeRate: '0.001',
  }
  let lists = 0, instruments = 0
  t.mock.method(globalThis, 'fetch', async (url: string) => {
    const path = new URL(String(url)).pathname
    if (path.endsWith('/symbols')) lists++
    else if (path.endsWith('/instruments')) {
      assert.equal(new URL(String(url)).searchParams.get('category'), 'SPOT')
      instruments++
    } else assert.ok(path.endsWith('/coins') || path.endsWith('/margin/currencies'), path)
    return Response.json({ code: '00000', data: /\/(symbols|instruments)$/.test(path) ? [instrument] : [] })
  })
  const env = { BITGET_API_KEY: 'fixture', BITGET_API_SECRET: 'fixture', BITGET_API_PASSPHRASE: 'fixture' }
  const pub = await publicClient('bitget')
  const priv = await privateApi('bitget', 'direct', env)
  const invoke = bitgetApi(false)
  const [pairs, rules] = await Promise.all([
    bitgetSpotPairs(invoke), bitgetMarkets(invoke, false).market('DEEP-USDT'), priv.loadMarkets(),
  ])
  assert.deepEqual(pairs, ['DEEP-USDT'])
  assert.deepEqual([lists, instruments], [1, 1])
  assert.notEqual(pub, priv)
  assert.equal(pub.markets, priv.markets)
  assert.equal(pub.markets_by_id, priv.markets_by_id)
  assert.equal(rules.baseIncrement, '0.01')
  assert.equal(rules.quoteIncrement, '0.0001')
  assert.equal(rules.minFunds, '1')
  assert.equal(priv.amountToPrecision('DEEP/USDT', 12.3456), '12.34')
  assert.equal(priv.priceToPrecision('DEEP/USDT', 0.12345), '0.12345')
})

test('MEXC clients share public exchangeInfo without sharing private currency data', async t => {
  let calls = 0
  t.mock.method(globalThis, 'fetch', async (url: string) => {
    assert.ok(new URL(String(url)).pathname.endsWith('/exchangeInfo'))
    calls++
    return Response.json({ symbols: [] })
  })
  const pub = await publicClient('mexc')
  const priv = await privateApi('mexc', 'direct', { MEXC_API_KEY: 'fixture', MEXC_API_SECRET: 'fixture' })
  const [a, b] = await Promise.all([pub.fetchSpotMarkets(), priv.fetchSpotMarkets()])
  assert.equal(calls, 1)
  assert.equal(a, b)
  assert.notEqual(pub.currencies, priv.currencies)
})
