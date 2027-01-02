import test from 'node:test'
import assert from 'node:assert/strict'
import { gateApi } from '../src/cex/gateApi.ts'
import { publicClient } from '../src/cex/ccxtFactory.ts'
import { fetchKucoinOrderbook, fetchKucoinSymbol, fetchKucoinCurrencySui } from '../src/strategies/kucoin-sui-arb/clients.ts'

test('CCXT market discovery and L2 use public endpoints without private headers', async t=>{
    const seen:string[]=[]
    const request:typeof fetch=async (url,init)=>{
        const headers=new Headers(init?.headers)
        assert.ok(!headers.has('KEY') && !headers.has('KC-API-KEY') && !headers.has('SIGN'))
        const {hostname,pathname,search}=new URL(String(url))
        seen.push(pathname+search)
        if(hostname==='api.gateio.ws')return Response.json(pathname.endsWith('order_book') ? {current:1700000000000,bids:[['1','2']], asks:[]} : [{chain:'SUI'}])
        return Response.json({code:'200000',data:pathname.endsWith('currencies')?[]:{chains:[],bids:[],asks:[]}})
    }
    t.mock.method(globalThis,'fetch',request)
    const api=await publicClient('kucoin',request)
    await api.publicGetCurrencies()
    await api.publicGetSymbols()
    await fetchKucoinCurrencySui('NAVX')
    await fetchKucoinSymbol('NAVX-USDT')
    await fetchKucoinOrderbook('NAVX-USDT')
    const gate=gateApi(false,request)
    for (const caseValue of ['/spot/currencies', '/spot/currency_pairs', '/spot/currency_pairs/NAVX_USDT'] as const) await gate(caseValue)
    await gate('/wallet/currency_chains',{currency:'NAVX'})
    assert.deepEqual(await gate('/spot/order_book',{currency_pair:'NAVX_USDT',limit:'100'}),{bids:[[1,2]],asks:[]})
    assert.deepEqual(seen,[
        '/api/v3/currencies','/api/v2/symbols','/api/v3/currencies/NAVX','/api/v2/symbols/NAVX-USDT',
        '/api/v1/market/orderbook/level2_100?symbol=NAVX-USDT','/api/v4/spot/currencies','/api/v4/spot/currency_pairs',
        '/api/v4/spot/currency_pairs/NAVX_USDT','/api/v4/wallet/currency_chains?currency=NAVX',
        '/api/v4/spot/order_book?currency_pair=NAVX_USDT&limit=100&with_id=true'
    ])
})

test('CEX calls cannot silently fall back to the retired REST clients', async()=>{
    const {readdirSync,readFileSync}=await import('node:fs')
    const {join}=await import('node:path')
    for (const root of ['src','scripts']) for(const file of readdirSync(root,{recursive:true,encoding:'utf8'})) {
        if(!file.endsWith('.ts'))continue
        const src=readFileSync(join(root,file),'utf8')
        assert.doesNotMatch(src,/api\.(?:kucoin\.com|gateio\.ws|gate\.com)\b|signKucoinV2Request|openSocks5Tunnel/,file)
        assert.doesNotMatch(src,/\b(?:privatePostOrders|privateGetOrdersOrderId|privateGetOrderClientOrderClientOid|privatePostAccountsUniversalTransfer)\(/,file)
    }
})
