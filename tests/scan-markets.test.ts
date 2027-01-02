import test from 'node:test'
import assert from 'node:assert/strict'
import { bitgetApi, bitgetMarkets, bitgetSpotPairs } from '../src/cex/bitgetApi.ts'
import { privateApi, publicClient } from '../src/cex/ccxtFactory.ts'
import { depth } from '../src/cex/unified.ts'

test('loadMarkets preserves spot precision and limits for SUI and DEEP on each venue', async () => {
  const bases = ['SUI', 'DEEP']
  for (const venue of ['kucoin', 'gate', 'bybit', 'bitget', 'mexc'] as const) {
    const api = await publicClient(venue, async input => {
      const { pathname, searchParams } = new URL(String(input))
      switch (venue) {
        case 'kucoin':
          if (pathname.endsWith('/currencies')) return Response.json({ code: '200000', data: [] })
          if (pathname.endsWith('/allTickers')) return Response.json({ code: '200000', data: { ticker: [] } })
          assert.ok(pathname.endsWith('/symbols'), pathname)
          return Response.json({ code: '200000', data: bases.map(baseCurrency => ({
            symbol: baseCurrency + '-USDT', baseCurrency, quoteCurrency: 'USDT', enableTrading: true,
            baseIncrement: '0.01', priceIncrement: '0.0001', baseMinSize: '0.1', quoteMinSize: '1',
          })) })
        case 'gate':
          if (pathname.endsWith('/spot/currencies') || pathname.endsWith('/margin/currency_pairs')) return Response.json([])
          assert.ok(pathname.endsWith('/spot/currency_pairs'), pathname)
          return Response.json(bases.map(base => ({
            id: base + '_USDT', base, quote: 'USDT', trade_status: 'tradable', fee: '0.2',
            amount_precision: 2, precision: 4, min_base_amount: '0.1', min_quote_amount: '1',
          })))
        case 'bybit':
          assert.equal(searchParams.get('category'), 'spot')
          return Response.json({ retCode: 0, result: { category: 'spot', list: bases.map(baseCoin => ({
            symbol: baseCoin + 'USDT', baseCoin, quoteCoin: 'USDT', status: 'Trading',
            lotSizeFilter: { basePrecision: '0.01', minOrderQty: '0.1', minOrderAmt: '1' },
            priceFilter: { tickSize: '0.0001' },
          })) } })
        case 'bitget':
          if (pathname.endsWith('/instruments')) assert.equal(searchParams.get('category'), 'SPOT')
          else if (pathname.endsWith('/coins') || pathname.endsWith('/margin/currencies')) return Response.json({ code: '00000', data: [] })
          else assert.ok(pathname.endsWith('/symbols'), pathname)
          return Response.json({ code: '00000', data: bases.map(baseCoin => ({
            symbol: baseCoin + 'USDT', baseCoin, quoteCoin: 'USDT', status: 'online',
            quantityPrecision: '2', pricePrecision: '4', minTradeAmount: '0.1', minTradeUSDT: '1',
          })) })
        case 'mexc':
          assert.ok(pathname.endsWith('/exchangeInfo'), pathname)
          return Response.json({ symbols: bases.map(baseAsset => ({
            symbol: baseAsset + 'USDT', baseAsset, quoteAsset: 'USDT', status: '1', isSpotTradingAllowed: true,
            baseAssetPrecision: 2, quoteAssetPrecision: 4, baseSizePrecision: '0.1', quoteAmountPrecision: '1',
          })) })
      }
    })
    const markets = await api.loadMarkets()
    assert.deepEqual(Object.keys(markets).sort(), ['DEEP/USDT', 'SUI/USDT'], venue)
    for (const symbol of Object.keys(markets)) {
      const market = api.market(symbol)
      assert.equal(market.spot, true, venue)
      assert.equal(market.limits.amount?.min, 0.1, venue)
      assert.equal(market.limits.cost?.min, 1, venue)
      assert.equal(api.amountToPrecision(symbol, 12.3456), '12.34', venue)
      assert.equal(api.priceToPrecision(symbol, 1.23456), '1.2346', venue)
    }
  }
})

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
  assert.deepEqual({ baseIncrement: rules.baseIncrement, quoteIncrement: rules.quoteIncrement, minFunds: rules.minFunds }, { baseIncrement: '0.01', quoteIncrement: '0.0001', minFunds: '1' })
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
