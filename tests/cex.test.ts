import { credentialNames, policyFor, venueIds } from '../src/cex/registry.ts'
import { selectWatchCorridors } from '../scripts/watch.ts'
import { corridors } from '../src/core/corridors.ts'
import { bitgetApi } from '../src/cex/bitgetApi.ts'
import { bybitApi } from '../src/cex/bybitApi.ts'
import { mexcApi } from '../src/cex/mexcApi.ts'
import { createKucoinPrivateClient } from '../src/cex/kucoinPrivateClient.ts'
import { makeBitgetDefaults, ok } from './bitgetFixture.ts'
import { restoreAfter } from './tempDir.ts'
import test from 'node:test'
import assert from 'node:assert/strict'
import { hasCredentials, privateApi, proxyFor, publicClient, type ClientOptions } from '../src/cex/ccxtFactory.ts'
import { gateApi } from '../src/cex/gateApi.ts'
import { gate } from '../src/cex/gate.ts'
import { bind, corridorFor, validateAdapters } from '../src/adapters/index.ts'
import { isOrderNotFound, redactCredentials, redactErrorMessage } from '../src/cex/errors.ts'
import { pollOrder } from '../src/cex/baseExchange.ts'
import { pollUntil } from '../src/execution/corridor/engineHelpers.ts'

const fake={apiKey:'fixture-key',apiSecret:'fixture-secret'}
const direct={owner:'0x1',proxyUrl:'direct',live:true}
const profile=corridorFor('gate')
const pair='CETUS-USDT'
const noDelay={sleep:async()=>{},random:()=>0}

test('Gate distinguishes explicit not-found from endpoint errors and bounds submitted order polling',async()=>{
    let status=404, body='{"label":"ORDER_NOT_FOUND"}', calls=0
    const api=gateApi(true,undefined,{...noDelay,credentials:fake,transport:async()=>{
        calls++
        return {status,headers:{},body}
    }})
    const client=gate(profile,direct,api)
    assert.equal(await client.getOrderByClientOid('abc',pair),null)
    for (const [http, payload] of [[404, '{}'], [500, body]] as const) {
        status = http
        body = payload
        await assert.rejects(client.getOrderByClientOid('abc', pair), error => !isOrderNotFound(error))
    }
    status=404
    calls=0
    await assert.rejects(pollOrder({...client,getOrder:()=>api('/spot/orders/12',{currency_pair:'CETUS_USDT'},true)},
        read=>pollUntil(read,2000,0),'12',pair,()=>{}),isOrderNotFound)
    assert.equal(calls,6)
})

test('Gate public reads stop after four retries and do not interfere with other calls',async()=>{
    const waits:number[]=[]
    let attempts=0
    const api=gateApi(false,async()=>{
        attempts++
        return Response.json({label:'TOO_MANY_REQUESTS'},{status:429})
    },{...noDelay,sleep:async ms=>{waits.push(ms)}})
    await assert.rejects(api('/spot/currencies'),/gate_TOO_MANY_REQUESTS/)
    assert.equal(attempts,5)
    assert.deepEqual(waits,[1000,2000,4000,8000])
})
test('Gate contract evidence is taken from the missing-order response, never from a generic HTTP error',async()=>{
    let status=404
    const misses:unknown[]=[]
    const api=gateApi(true,undefined,{credentials:fake,transport:async()=>({
        status,headers:{},body:'{"label":"ORDER_NOT_FOUND"}'
    })})
    const client=gate(profile,{...direct,onLookupMiss:(...args)=>misses.push(args)},api)
    assert.equal(await client.getOrderByClientOid('id',pair),null)
    status=503
    await assert.rejects(client.getOrderByClientOid('id',pair),error=>!isOrderNotFound(error))
    assert.deepEqual(misses,[[404,'ORDER_NOT_FOUND']])
})
test('Gate deposit address lookup is never replayed automatically',async()=>{
    let calls=0
    const api=gateApi(true,undefined,{...noDelay,credentials:fake,transport:async()=>{
        calls++
        return {status:429,headers:{},body:'{"label":"TOO_FAST"}'}
    }})
    await assert.rejects(api('/wallet/deposit_address',{currency:'SUI'},true),/TOO_FAST/)
    assert.equal(calls,1)
})
test('the common precision gate refuses incomplete live rules and closed markets',async()=>{
    const {orderRules}=await import('../src/cex/baseExchange.ts')
    const info={enableTrading:false,feeCategory:1,baseIncrement:'0.1',priceIncrement:'0.01',quoteIncrement:'0.01'}
    await assert.rejects(orderRules(async()=>({...info,priceIncrement:undefined}),true).market(pair),/invalid_increment/)
    const closed=orderRules(async()=>info,true)
    await assert.rejects(closed.prepare({symbol:pair,side:'sell',type:'market',size:'10',clientOid:'one'}),/market_closed/)
})
test('Gate treats CLIENT_ID_NOT_FOUND as a miss for clientOid lookups and ORDER_NOT_FOUND as a miss by order ID',async()=>{
    let status=404, label='CLIENT_ID_NOT_FOUND'
    const misses:unknown[]=[]
    const api=gateApi(true,undefined,{...noDelay,credentials:fake,transport:async()=>({
        status,headers:{},body:JSON.stringify({label})
    })})
    const client=gate(profile,{...direct,onLookupMiss:(...args)=>misses.push(args)},api)
    assert.equal(await client.getOrderByClientOid('nonexistent1234567890',pair),null)
    assert.deepEqual(misses,[[404,'CLIENT_ID_NOT_FOUND']])
    status=200
    label='ORDER_NOT_FOUND'
    assert.equal(await client.getOrderByClientOid('abc',pair),null)
    assert.deepEqual(misses.at(-1),[200,'ORDER_NOT_FOUND'])
    for(const bad of ['INVALID_PARAM_VALUE','INVALID_CURRENCY']){
        status=404
        label=bad
        await assert.rejects(client.getOrderByClientOid('abc',pair),error=>!isOrderNotFound(error) && /gate_INVALID/.test(String(error)))
    }
    status=500
    label='CLIENT_ID_NOT_FOUND'
    await assert.rejects(client.getOrderByClientOid('abc',pair),error=>!isOrderNotFound(error))
    assert.equal(misses.length,2)
    let placedText=''
    const placed=gate(profile,direct,(async(path:string,_q:unknown,_p:boolean,body?:Record<string,string>)=>{
        if(path.startsWith('/spot/currency_pairs/'))return {id:'CETUS_USDT',min_quote_amount:'3',min_base_amount:'1',
            precision:6,amount_precision:0,trade_status:'tradable',fee:'0.2'}
        if(path==='/wallet/fee')return {taker_fee:'0.0015'}
        if(path==='/spot/orders' && body){placedText=body.clientOid;return {id:'456'}}
        if(path==='/spot/orders/456' && status===200)return {id:'456',text:placedText,currency_pair:'CETUS_USDT',status:'closed',
            type:'limit',side:'buy',amount:'4',time_in_force:'ioc',filled_amount:'4',filled_total:'4',fee:'0.01',fee_currency:'CETUS'}
        return api(path,{currency_pair:'CETUS_USDT'},true)
    }) as typeof api)
    await placed.placeOrder({symbol:pair,type:'limit',side:'buy',clientOid:'id',size:'4',price:'1',timeInForce:'IOC'})
    status=200
    assert.equal((await placed.getOrder('456')).id,'456')
    status=404
    for (const code of ['ORDER_NOT_FOUND', 'CLIENT_ID_NOT_FOUND', 'INVALID_PARAM_VALUE', 'INVALID_PARAM_VALUE']) {
        label = code
        await assert.rejects(placed.getOrder('456'), code === 'INVALID_PARAM_VALUE'
            ? error => !isOrderNotFound(error) && /gate_INVALID_PARAM_VALUE/.test(String(error)) : isOrderNotFound)
    }
})

const policies = {
    kucoin: { passphrase: true, watchNeedsKeys: false, header: 'KC-API-SIGN' },
    gate:   { passphrase: false, watchNeedsKeys: false, header: 'SIGN' },
    bybit:  { passphrase: false, watchNeedsKeys: true, header: 'X-BAPI-SIGN' },
    bitget: { passphrase: true, watchNeedsKeys: true, header: 'BITGET_API_PASSPHRASE' },
    mexc:   { passphrase: false, watchNeedsKeys: true, header: 'X-MEXC-APIKEY' },
}
for (const venue of venueIds) {
    const { passphrase, watchNeedsKeys, header } = policies[venue]
    const c = corridorFor(venue), prefix = venue.toUpperCase(), key = prefix + '_API_KEY'
    const pair = { [key]: venue + '-key', [prefix + '_API_SECRET']: venue + '-secret' }
    const env = passphrase ? { ...pair, [prefix + '_API_PASSPHRASE']: 'test-pass' } : pair
    const missing = new RegExp(venue + '_credentials_missing')
    const socks = 'socks5h://127.0.0.1:11001'
    test(venue + ' validates credentials and isolates private sessions until restart', async () => {
        assert.equal(policyFor(venue).passphrase, passphrase)
        assert.equal(hasCredentials(venue, pair), !passphrase)
        assert.equal(hasCredentials(venue, env), true)
        const proxy = venue === 'kucoin' ? socks : 'direct'
        const api = await privateApi(venue, proxy, env)
        assert.equal(api, await privateApi(venue, proxy, env))
        assert.equal(api.id, venue)
        assert.equal(api.apiKey, env[key])
        assert.equal(api.socksProxy, proxy === 'direct' ? undefined : 'socks5://127.0.0.1:11001')
        assert.equal(api.password, passphrase ? 'test-pass' : undefined)
        assert.equal(api.options.maxRetriesOnFailure, 0)
        assert.equal((await publicClient(venue)).apiKey, undefined)
        for (const name of Object.keys(env)) {
            await assert.rejects(privateApi(venue, proxy, { ...env, [name]: 'changed' }), new RegExp(venue + '_restart_required'))
            assert.equal(hasCredentials(venue, { ...env, [name]: undefined }), false)
        }
        for (const absent of [{}, { [key]: 'only-key' }, ...(passphrase ? [pair] : [])]) {
            assert.equal(hasCredentials(venue, absent), false)
            await assert.rejects(privateApi(venue, 'direct', absent), missing)
        }
    })
    test(venue + ' applies default, environment and CLI proxy precedence', async t => {
        const name = prefix + '_PROXY'
        // The mocked Path 1 executor needs a registered wallet for CLI config construction.
        const corridor = venue === 'mexc' ? { ...c, wallet: profile.wallet } : c
        const vars = { GATE_PROXY: socks, KUCOIN_PROXY: 'direct', [name]: socks }
        assert.equal(proxyFor(venue, undefined, {}), venue === 'kucoin' ? 'socks5h://127.0.0.1:10808' : 'direct')
        assert.equal(proxyFor(venue, undefined, vars), socks)
        assert.equal(proxyFor(venue, undefined, { ...vars, [name]: 'direct' }), 'direct')
        assert.equal(proxyFor(venue, 'direct', vars), 'direct')
        for (const bad of ['', 'http://localhost', 'socks5h://example.com:80', 'socks5h://127.0.0.1:0', 'socks5h://127.0.0.1:65536'])
            assert.throws(() => proxyFor(venue, bad, vars), /invalid_proxy/)
        const { parseClosedLoopArgs } = await import('../src/cli/closedLoopTest.ts')
        const { runCli } = await import('../scripts/exec-kucoin-sui.ts')
        restoreAfter(t, [name])
        process.env[name] = socks
        assert.equal(parseClosedLoopArgs(['--venue', venue]).proxyUrl, socks)
        assert.equal(parseClosedLoopArgs(['--venue', venue, '--proxy', 'direct']).proxyUrl, 'direct')
        if (venue === 'gate') {
            const args = ['--watch','--preflight','--dry-run','--usd','10','--ledger','missing-test-ledger']
            for (const [extra, expected] of [[[], 'socks5'], [['--proxy','direct'], 'direct']] as const) {
                const result = await runCli([...args, ...extra], { corridor })
                assert.ok('privateEgress' in result && result.privateEgress === expected)
            }
        }
        const path = ['--path','1','--symbol','NAVX','--usd','10','--proxy']
        await assert.rejects(runCli([...path,'https://example.invalid'], { corridor }), /invalid_proxy/)
        await assert.rejects(runCli([...path,'direct'], { corridor, executePath1: async (_, deps) => {
            assert.equal(deps?.config?.proxyUrl, 'direct')
            throw Error('mock executor')
        } }), /mock executor/)
    })
    test(venue + ' selects watch corridors by credentials, mode and enabled state', () => {
        const select = selectWatchCorridors, all = '--venue=all', explicit = '--venue=' + venue
        const others = [corridorFor('gate'), corridorFor('kucoin')].filter(o => o !== c)
        const group = [c, ...others], reason = venue + '_credentials_missing'
        const skipped = (reason: string) => [{ corridor: c.id, reason }]
        assert.deepEqual(select(explicit, {}).profiles.map(p => p.id), [venue + '-sui'])
        assert.deepEqual(select(explicit, env).profiles, [c])
        assert.deepEqual(select(explicit, {}, corridors, 'dry-run').profiles, [c])
        for (const mode of ['live', 'dry-run', 'implicit'] as const) {
            assert.deepEqual(select(all, env, [{ ...c, enabled: false }], mode), { profiles: [], skipped: skipped('corridor_disabled') })
            const implicit = mode === 'implicit' && watchNeedsKeys
            assert.deepEqual(select(all, env, [c], mode), implicit ? { profiles: [], skipped: skipped('explicit_dry_run_required') }
                : { profiles: [c], skipped: [] })
            const absent = select(all, {}, corridors, mode)
            assert.equal(absent.profiles.includes(c), !watchNeedsKeys)
            assert.deepEqual(absent.skipped.filter(s => s.corridor === c.id), watchNeedsKeys ? skipped(implicit ? 'explicit_dry_run_required' : reason) : [])
            for (const other of others) assert.ok(absent.profiles.includes(other))
            assert.equal(select(all, env, corridors, mode).profiles.includes(c), !implicit)
        }
        assert.deepEqual(select(all, { KUCOIN_API_KEY: 'k', GATE_API_KEY: 'g' }, group),
            watchNeedsKeys ? { profiles: others, skipped: skipped(reason) } : { profiles: group, skipped: [] })
        assert.deepEqual(select(all, env, group), { profiles: group, skipped: [] })
        assert.deepEqual(select(all, pair).skipped.filter(s => s.corridor === c.id), watchNeedsKeys && passphrase ? skipped(reason) : [])
    })
    test(venue + ' dry run requires credentials for private reads and blocks writes', async t => {
        restoreAfter(t, credentialNames)
        for (const name of credentialNames) delete process.env[name]
        const { exchange } = bind(c, { ...direct, live: false })
        await assert.rejects(exchange.getAccounts('USDT'), missing)
        if (venue === 'bybit' || venue === 'mexc') await assert.rejects(validateAdapters(c).discover({ live: false }), missing)
        if (venue === 'bitget') await assert.rejects(bitgetApi(false)('read', api => api.fetchBalance()), missing)
        if (venue === 'gate') await assert.rejects(gateApi(false)('/withdrawals', {}, true, {}), /gate_private_disabled/)
        await assert.rejects(exchange.innerTransfer({clientOid:'dry',currency:'USDT',from:'main',to:'trade',amount:'1'}),
            /private_disabled|single_account|credentials_missing/)
        await assert.rejects(exchange.submitWithdrawal({currency:'SUI',chain:'sui',address:'0x1',amount:'1',remark:'once'}),
            new RegExp(venue + '_private_disabled'))
    })
    test(venue + ' redacts headers, credentials and supplied values', () => {
        const sign = venue === 'bitget' ? 'ACCESS-PASSPHRASE' : header
        assert.doesNotMatch(redactCredentials(sign + ': exampleOne passphrase=exampleTwo exampleThree', ['exampleThree']), /example/)
        assert.equal(redactCredentials(header + ': hidden', []), '[redacted]')
        assert.equal(redactErrorMessage(header + '=secret123 ' + prefix + '_API_SECRET=abc', ['secret123']), '[redacted] [redacted]')
        const message = redactErrorMessage(Error('alpha beta gamma ' + (venue === 'kucoin' ? 'KC-API-KEY' : key) +
            ': header sui' + 'privkey1example'), ['alpha','beta','gamma'])
        assert.doesNotMatch(message, /alpha|beta|gamma|KC-API|header|example/)
        assert.doesNotMatch(redactErrorMessage(Error(prefix + '_API_SECRET=abc ' + key + ':testkey KC-API-SIGN: foo SIGN=unsafe')), /abc|testkey|foo|unsafe/)
    })
}

const { owner, settings } = makeBitgetDefaults()
const credentials = { ...fake, passphrase: 'fixture-pass' }
const requests = {
    kucoin(o: ClientOptions) {
        const api = createKucoinPrivateClient(o)
        return { read: () => api.listDeposits('SUI'), result: { items: [] }, success: { code: '200000', data: { items: [] } },
            write: () => api.innerTransfer({ clientOid: 't', currency: 'USDT', from: 'main', to: 'trade', amount: '1' }),
            limit: { code: '429001', msg: 'Too many requests. System-level rate limit exceeded' }, seconds: 3 }
    },
    gate(o: ClientOptions) {
        const api = gateApi(true, undefined, o)
        return { read: () => api('/spot/accounts', {}, true), result: [], success: [],
            write: () => api('/spot/orders', {}, true, {symbol:pair,type:'market',side:'sell',size:'1',clientOid:'t-'+'a'.repeat(28)},
                {baseIncrement:'0.01',priceIncrement:'0.0001',quoteIncrement:'0.000001'}),
            limit: { label: 'TOO_FAST', message: 'never log' }, seconds: 3 }
    },
    bybit(o: ClientOptions) {
        const api = bybitApi(true, undefined, o)
        return { read: () => api('/v5/asset/transfer/query-account-coins-balance', { accountType: 'UNIFIED', coin: 'USDT' }, true),
            result: { balance: [] }, success: { retCode: 0, retMsg: 'OK', result: { balance: [] } },
            write: () => api('/v5/order/create', {}, true, { category: 'spot', symbol: 'CETUSUSDT', side: 'Sell', orderType: 'Market', qty: '1' }),
            limit: { retCode: 10006, retMsg: 'Too many visits' }, seconds: 2 }
    },
    bitget(o: ClientOptions) {
        const api = bitgetApi(true, async () => Response.json({ code: '00000', data: [] }), { ...o,
            transport: async (method, path, headers, body) => {
                if (path.includes('/margin/currencies')) return ok([])
                if (path.includes('/coins')) return ok([{ coin: 'SUI', chains: [{ chain: 'SUI' }] }, { coin: 'USDT', chains: [] }])
                if (path.includes('/symbols') || path.includes('/instruments')) return ok([{ symbol: 'SUIUSDT', category: 'SPOT',
                    baseCoin: 'SUI', quoteCoin: 'USDT', status: 'online', pricePrecision: '5', quantityPrecision: '2', quotePrecision: '7', minOrderAmount: '1' }])
                if (path.includes('/api/v3/account/settings')) return ok(settings)
                if (method === 'GET') assert.match(path, /\/api\/v3\/account\/assets/)
                return o.transport!(method, path, headers, body)
            } })
        return { read: async () => ((await api('read', a => a.fetchBalance())).info as { data: { assets: unknown[] } }).data.assets,
            result: [], success: { code: '00000', msg: 'success', data: { assets: [] } },
            write: () => api('write', a => a.withdraw('SUI', 5, owner, { network: 'SUI' })),
            limit: { code: '429', msg: 'Too Many Requests' }, seconds: 1 }
    },
    mexc(o: ClientOptions) {
        const api = mexcApi(true, undefined, o)
        return { read: () => api('read', a => a.spotPrivateGetAccount()), result: { balances: [] }, success: { balances: [] },
            write: () => api('write', a => a.spotPrivatePostCapitalWithdraw({ coin: 'SUI', netWork: 'SUI', amount: '2', address: owner })),
            limit: { code: 429 }, seconds: 1 }
    },
}
for (const venue of venueIds) test(venue + ' retries GET 429 with Retry-After and sends writes once', async () => {
    const calls: string[] = [], sleeps: number[] = []
    const failures = venue === 'kucoin' ? 1 : 2
    let rejection: { status: number, body: string } | undefined
    const auth = venue === 'bybit' ? { apiKey: 'bybit-test-key', apiSecret: 'bybit-test-secret' } : credentials
    const options: ClientOptions = { credentials: auth, random: () => 0, sleep: async ms => { sleeps.push(ms) },
        transport: async method => {
            calls.push(method)
            if (rejection) return { headers: {}, ...rejection }
            const done = method === 'GET' && calls.length > failures
            return { status: done ? 200 : 429, headers: { 'retry-after': String(row.seconds) }, body: JSON.stringify(done ? row.success : row.limit) }
        } }
    const row = requests[venue](options)
    assert.deepEqual(await row.read(), row.result)
    assert.deepEqual(calls, Array(failures + 1).fill('GET'))
    assert.deepEqual(sleeps, [row.seconds * 1000, Math.max(2, row.seconds) * 1000].slice(0, failures))
    if (venue === 'bybit' || venue === 'bitget') {
        const bybit = venue === 'bybit'
        rejection = bybit
            ? { status: 200, body: JSON.stringify({ retCode: 170131, retMsg: 'Insufficient balance apiKey=' + auth.apiKey + ' ' + auth.apiSecret }) }
            : { status: 400, body: JSON.stringify({ code: '43012', msg: 'Insufficient balance' }) }
        await assert.rejects(row.write(), error => {
            assert.ok(error instanceof Error)
            assert.match(error.message, bybit ? /bybit_170131.*code=170131.*Insufficient balance/ : /bitget_43012/)
            assert.ok(!error.message.includes(auth.apiKey) && !error.message.includes(auth.apiSecret))
            return true
        })
        assert.deepEqual(calls, ['GET', 'GET', 'GET', 'POST'])
        rejection = undefined
    }
    const before = calls.length
    await assert.rejects(row.write(), venue === 'gate' ? /TOO_FAST/ : /429/)
    assert.deepEqual(calls.slice(before), ['POST'])
    if (venue === 'gate') {
        await assert.rejects(gateApi(true, undefined, options)('/withdrawals', {}, true, { amount: '1' }), /TOO_FAST/)
        assert.equal(calls.length, 5)
    }
    assert.equal(sleeps.length, failures)
    calls.length = sleeps.length = 0
    rejection = { status: 429, body: JSON.stringify(row.limit) }
    await assert.rejects(row.read(), venue === 'kucoin' ? /status=429, code=429001/ : venue === 'gate' ? /TOO_FAST/ : /429/)
    assert.deepEqual(calls, Array(5).fill('GET'))
    assert.deepEqual(sleeps, [1000, 2000, 4000, 8000])
    if (venue === 'kucoin') {
        rejection = { status: 500, body: '{"code":"500000","msg":"error"}' }
        await assert.rejects(createKucoinPrivateClient(options).getAccounts('USDT'), /status=500/)
        assert.equal(calls.length, 6)
    }
})

for (const venue of venueIds) test(venue + ' deposit polling backs off on 429, propagates other errors and times out', async () => {
    const sleeps: number[] = []
    const errors = venue === 'kucoin' ? [
        'KuCoin request failed (status=429, code=429001, msg=Too many requests. System-level rate limit exceeded)',
        'KuCoin request failed (status=200, code=429000, msg=Too many requests)'
    ] : [venue + ' HTTP 429', venue + ' status=429']
    let reads = 0
    assert.equal(await pollUntil(async () => {
        const message = errors[reads++]
        if (message) throw Error(message)
        return reads < 4 ? undefined : 'credited'
    }, 60000, 2000, async ms => sleeps.push(ms)), 'credited')
    assert.equal(sleeps.length, 3)
    assert.ok(sleeps[0] >= 1000 && sleeps[0] <= 1250 && sleeps[1] >= 2000 && sleeps[1] <= 2500)
    assert.equal(sleeps[2], 2000)
    const fail = (message: string) => async () => { throw Error(message) }
    await assert.rejects(pollUntil(fail((venue === 'kucoin' ? 'KuCoin' : venue) + ' request failed (status=401)'), 1000, 0), /status=401/)
    const timedOut = (error: unknown) => error instanceof Error && error.message === 'poll_timeout' && String(error) === 'Error: poll_timeout'
    await assert.rejects(pollUntil(async () => undefined, 20, 1), timedOut)
    const start = Date.now()
    await assert.rejects(pollUntil(fail(venue === 'kucoin' ? 'status=429, code=429001' : errors[1]), 30, 0), timedOut)
    assert.ok(Date.now() - start < 1000)
})
