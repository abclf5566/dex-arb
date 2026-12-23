import { withSuiLoop, withSuiReplenishMarket } from './suiLoopFixture.ts'
import { withSuiSell } from './suiSellFixture.ts'
import {dryPaths} from './dryPaths.ts'
import test from 'node:test';
import assert from 'node:assert/strict';
import { duplexPair, type Duplex } from 'node:stream';
import net, { createServer } from 'node:net';
import { once } from 'node:events';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { createHmac } from 'node:crypto';
import * as exec from '../src/execution/kucoin-sui/index.ts';
import { KUCOIN_SUI_TARGETS, SUI_TOKEN } from '../src/strategies/kucoin-sui-arb/tokens.ts';
const defaults = exec.DEFAULT_KUCOIN_SUI_EXEC_CONFIG;
const request = { symbol: 'NAVX', usd: 20, dryRun: false, tradeId: 'test' };
const target = KUCOIN_SUI_TARGETS[0];
const chain = {
    chainId: 'sui', contractAddress: target.coinType, isDepositEnabled: true, isWithdrawEnabled: true, withdrawalMinFee: '59.459', withdrawalMinSize: '118.918'
};
const publicClients = {
    fetchKucoinCurrencySui: async () => chain,
    fetchKucoinSymbol: async () => ({ enableTrading: true, feeCategory: 1, baseIncrement: '0.000001' }),
    fetchKucoinMidPrice: async () => 2,
    fetchKucoinOrderbook: async () => ({ asks: [[.01, 100000]], bids: [[.0099, 100000]] }),
    fetchAftermathQuote: async (input: string) => ({ coinOutRaw: input === SUI_TOKEN.coinType ? 2200000000000n : 11000000000n, protocols: ['Cetus'] })
};
function fixture(first = true, prior = false, output = 2200000000000n) {
    const events: string[] = [];
    const ledgerPath = mkdtempSync(tmpdir() + '/exec-') + '/test.jsonl';
    const address = '0x' + '1'.repeat(64);
    let intent: exec.Swap;
    const effects = async () => ({
        success: true, digest: 'digest', gasEffects: { netRaw: 1n },
        balanceChanges: [
            { owner: intent.owner, coinType: intent.coinIn, amount: -intent.amountRaw },
            { owner: intent.owner, coinType: SUI_TOKEN.coinType, amount: -1n },
            {
                owner: intent.recipient, coinType: intent.coinOut, amount: intent.kind === 'transfer' ? intent.amountRaw : first ? 11000000000n : output
            }
        ]
    });
    const order = {
        id: 'order', isActive: false, symbol: target.kucoinSymbol, side: first ? 'buy' : 'sell',
        dealSize: first ? '1968' : '2200', dealFunds: first ? '19.9' : '21.78', fee: '0.02', feeCurrency: 'USDT'
    };
    let reads = 0;
    const deps: exec.Dependencies = {
        testPolicy:{...exec.loadPolicy(dryPaths()),enabled:true,approved:[]},
        config: { ledgerPath, liveTradingEnabled: true }, intervalMs: 0, publicClients,
        balance: async (_,type) => {
            if(type===SUI_TOKEN.coinType)return 100000000000n+(events.includes('swap')?11000000000n:0n);
            events.push('balance');
            return 10n ** 22n + (++reads > 2 ? 1908540999999n : 0n);
        },
        sui: {
            build: async (x) => {
                intent = x;
                if (first) assert.equal(x.amountRaw, 1908540999999n);
                assert.ok(x.minOutRaw > 0n);
                return { bytes: new Uint8Array([1]), funding: 'addressBalance', onChainMinOutRaw: x.minOutRaw };
            }, simulateTransaction: async () => { events.push('simulate'); return effects(); }, signAndExecute: async () => { events.push(intent.kind); return effects(); }
        },
        kucoin: {
            getAccounts: async (currency) => {
                if(currency==='NAVX')return [{currency,type:first?'main':'trade',available:events.some(x=>x.includes('-tok '))?'2200':'0'}]
                return [{ type: 'main', currency: 'USDT', available: '100' }, { type: 'trade', currency: 'USDT', available: events.includes('test-in-usdt 20')&&!events.includes('buy')?'20':'0' }]; },
            innerTransfer: async (x) => { events.push(x.clientOid + ' ' + x.amount); return { orderId: 'transfer' }; },
            getOrderByClientOid: async () => { events.push('lookup'); return prior ? { ...order, size: order.dealSize } : null; },
            placeOrder: async (x) => {
                if (x.side === 'buy' && x.type === 'limit')
                    assert.ok(Number(x.price) * Number(x.size) * 1.001 <= request.usd);
                events.push(x.side); return { orderId: 'order' }; },
            getOrder: async () => order,
            submitWithdrawal: async () => { events.push('withdraw'); return { withdrawalId: 'withdraw' }; },
            listWithdrawals: async () => ({ items: [] }),
            getDepositAddress: async () => [{ currency: 'NAVX', chain: 'SUI', memo: '', address }],
            listDeposits: async () => { events.push('credit'); return { items: [{ walletTxId: 'digest:0', currency: 'NAVX', status: 'SUCCESS', address, amount: '2200' }] }; }
        }
    };
    withSuiLoop(deps, events)
    return { deps, events, ledgerPath };
}
test('RFC1928 remote hostname and payload', async (t) => {
    function handle(s: Duplex) {
        s.once('data', hello => {
            assert.deepEqual([...hello], [5, 1, 0]);
            s.write(Buffer.from([5, 0]));
            s.once('data', packet => {
                assert.ok(Buffer.isBuffer(packet));
                assert.deepEqual([...packet.subarray(0, 5)], [5, 1, 0, 3, 12]);
                assert.equal(packet.subarray(5, -2).toString(), 'test.invalid');
                s.write(Buffer.from([5, 0, 0, 1, 0, 0, 0, 0, 0, 0]));
                s.pipe(s);
            });
        });
    }
    const server = createServer(handle);
    let port = 10808;
    try {
        server.listen(0, '127.0.0.1');
        await once(server, 'listening');
        const addr = server.address();
        assert.ok(addr && typeof addr === 'object');
        port = addr.port;
    }
    catch (e) {
        if ((e as NodeJS.ErrnoException).code !== 'EPERM')
            throw e;
        const [client, peer] = duplexPair();
        handle(peer);
        t.mock.method(net, 'connect', () => { queueMicrotask(() => client.emit('connect')); return client; });
    }
    try {
        const socket = await exec.openSocks5Tunnel('socks5h://127.0.0.1:' + port, 'test.invalid');
        socket.resume().write('hello');
        assert.equal(String((await once(socket, 'data'))[0]), 'hello');
        socket.destroy();
    }
    finally {
        server.close();
    }
});
test('v2 signature, redaction and private destination enforcement', async () => {
    const [apiKey, apiSecret, passphrase] = [1, 2, 3].map(n => Buffer.alloc(12, n).toString('hex'));
    const credentials = { apiKey, apiSecret, passphrase };
    const h = exec.signKucoinV2Request(credentials, '123', 'post', '/orders?a=b', '{}');
    const mac = (s: string) => createHmac('sha256', apiSecret).update(s).digest('base64');
    assert.equal(h['KC-API-SIGN'], mac('123POST/orders?a=b{}'));
    assert.equal(h['KC-API-PASSPHRASE'], mac(passphrase));
    assert.equal(exec.redactCredentials(apiKey + apiSecret + passphrase, Object.values(credentials)), '[redacted]'.repeat(3));
    let calls = 0, sent: unknown;
    const client = exec.createKucoinPrivateClient({ credentials, transport: async (method, path, _, body) => {
        sent = { method, path, body: body && JSON.parse(body) };
        calls++; throw Error(apiKey + apiSecret + passphrase); } });
    assert.throws(() => client.submitWithdrawal({ chain: 'sui', address: '0x1', amount: '1', currency: 'NAVX' }));
    assert.equal(calls, 0);
    const address = defaults.whitelistedSuiAddress;
    await assert.rejects(client.submitWithdrawal({ currency: 'NAVX', chain: 'SUI', address, amount: '1' }));
    assert.deepEqual(sent, { method: 'POST', path: '/api/v3/withdrawals', body: {
        currency: 'NAVX', toAddress: address, amount: '1', chain: 'sui',
        withdrawType: 'ADDRESS', isInner: false, feeDeductType: 'INTERNAL'
    } });
    await assert.rejects(client.getAccounts(), { message: 'KuCoin request failed (' + '[redacted]'.repeat(3) + ')' });
});
test('limits, address, identity, Taipei daily loss and failure streak', () => {
    for (const usd of [20, 100])
        exec.guard({ ...request, usd }, defaults, []);
    for (const usd of [0, NaN, Infinity, 100.01, 150])
        assert.throws(() => exec.guard({ ...request, usd }, defaults, []));
    for (const patch of [{ address: '0x1' }, { coinType: SUI_TOKEN.coinType }, { symbol: 'OTHER' }])
        assert.throws(() => exec.guard({ ...request, ...patch }, defaults, []));
    const row = { ...request, path: 1, at: Date.now(), state: 'failed' } as const;
    assert.throws(() => exec.guard(request, defaults, [row, { ...row, tradeId: 'two' }]));
    assert.throws(() => exec.guard(request, defaults, [{ ...row, state: 'settled', realizedUsd: -5 }]));
    assert.equal(exec.riskStats([{ ...row, at: 16 * 3600000 - 1, realizedUsd: -5 }], 16 * 3600000).dailyPnl, 0);
});
test('chain, depth, withdrawal and edge gates', async () => {
    for (const patch of [{ isDepositEnabled: false }, { isWithdrawEnabled: false }, { contractAddress: SUI_TOKEN.coinType }]) {
        await assert.rejects(exec.verify(1, request, defaults, [], { ...publicClients, fetchKucoinCurrencySui: async () => ({ ...chain, ...patch }) }));
    }
    await assert.rejects(exec.verify(1, { ...request, usd: 1 }, defaults, [], publicClients));
    await assert.rejects(exec.verify(2, request, defaults, [], { ...publicClients, fetchAftermathQuote: async () => ({ coinOutRaw: 1n, protocols: [] }) }));
    await assert.rejects(exec.verify(1, request, defaults, [], { ...publicClients, fetchKucoinOrderbook: async () => ({ asks: [[.005, 10], [.01, 5000]], bids: [] }) }));
});
for (const run of [exec.executePath1, exec.executePath2]) {
    test(run.name + ' dry run and duplicate', async () => {
        const { deps, events } = fixture();
        deps.config!.liveTradingEnabled = false;
        assert.equal((await run(request, deps)).state, 'planned');
        assert.deepEqual(events, []);
        await assert.rejects(run(request, deps));
    });
}
test('live buy, funding, withdrawal, one-unit receipt shortfall and settlement', async () => {
    const { deps, events, ledgerPath } = fixture();
    const result = await exec.executePath1(request, deps);
    assert.equal(result.state, 'settled');
    assert.ok(result.realizedUsd! > 0);
    assert.deepEqual(events.filter(x=>x!=='balance'), ['test-in-usdt 20', 'lookup', 'buy', 'test-out-tok 1968', 'withdraw', 'simulate', 'swap']);
    assert.deepEqual(exec.loadRecords(ledgerPath).at(-1), result);
});
test('existing order and failed simulation require reconciliation', async () => {
    const { deps, events } = fixture(true, true);
    deps.sui!.simulateTransaction = async () => ({ success: true, balanceChanges: [], gasEffects: { netRaw: 0n } });
    assert.equal((await exec.executePath1(request, deps)).state, 'manual_reconcile_required');
    assert.ok(!events.includes('buy') && !events.includes('swap'));
    await assert.rejects(exec.executePath2({ ...request, tradeId: 'next' }, deps));
});
test('insufficient funds stop before mutation', async () => {
    const { deps } = fixture();
    deps.kucoin!.getAccounts = async () => [];
    assert.equal((await exec.executePath1(request, deps)).reason, 'insufficient_kucoin_usdt');
});
test('live reverse swap, transfer, credit and sell', async () => {
    const { deps, events } = fixture(false);
    assert.equal((await exec.executePath2(request, deps)).state, 'settled');
    assert.deepEqual(events.filter(x=>x!=='balance'), ['simulate', 'swap', 'simulate', 'transfer', 'credit', 'test-p2-in-tok 2200', 'lookup', 'sell', 'lookup', 'buy', 'buy-sui', 'xfer-sui', 'test-xfer-sui 10.88', 'withdraw', 'withdraw-sui'])
});

import {existsSync,readFileSync} from 'node:fs'
import {runCli} from '../scripts/exec-kucoin-sui.ts'
test('real Cetus commands verify both pool types and guard output without gas splits',()=>{
    const i:exec.Swap={owner:defaults.whitelistedSuiAddress,recipient:defaults.whitelistedSuiAddress,
        coinIn:SUI_TOKEN.coinType,coinOut:target.coinType,amountRaw:100n,minOutRaw:71n,
        funding:'addressBalance',kind:'swap',protocols:['Cetus']}
    const type='0x1eabed72c53feb3805120a081dc15963c204dc8d091542592abaf7a35689b2fb::pool::Pool<'+i.coinIn+', '+i.coinOut+'>'
    const data=exec.buildPtb(i,[],'0x123',type).getData()
    const calls=data.commands.map(c=>c.MoveCall?.function)
    assert.deepEqual(calls.slice(0,10),['redeem_funds','flash_swap','destroy_zero','swap_pay_amount','split','zero','repay_flash_swap','send_funds','split','join'])
    assert.ok(JSON.stringify(data).includes('FundsWithdrawal'))
    assert.ok(!JSON.stringify(data).includes('GasCoin'))
    assert.ok(data.inputs.some(x=>x.Pure?.bytes==='RwAAAAAAAAA='))
    assert.throws(()=>exec.buildPtb(i,[],'0x123',type.replace(i.coinOut,i.coinIn)))
    const reverse=exec.buildPtb({...i,coinIn:i.coinOut,coinOut:i.coinIn},['0x123','0x456'],'0x789',type).getData()
    assert.deepEqual(reverse.commands.slice(0,2).map(x=>x.$kind),['MergeCoins','SplitCoins'])
})
test('SDK effects normalize owners and preserve signed rebates',()=>{
    const tx={status:{success:true},effects:{gasUsed:{computationCost:'1',storageCost:'2',storageRebate:'4'}},
        balanceChanges:[{address:'0x1',coinType:'0x2::sui::SUI',amount:'-10'}]}
    const e=exec.parseEffects({$kind:'Transaction',Transaction:tx})
    assert.deepEqual(e.gasEffects,{netRaw:-1n,computationCost:1n,storageCost:2n,storageRebate:4n})
    assert.equal(e.balanceChanges[0].coinType,SUI_TOKEN.coinType)
    assert.equal(e.balanceChanges[0].owner.length,66)
    assert.equal(exec.parseEffects({$kind:'FailedTransaction',FailedTransaction:tx}).success,false)
})
test('deposit and gas gates precede mutations',async()=>{
    for(const address of [undefined,'','bad','0x'+'0'.repeat(64),defaults.whitelistedSuiAddress]){
        const gas=address===undefined
        const {deps,events}=fixture(false)
        if(gas)deps.balance=async()=>500000000n
        else deps.kucoin!.getDepositAddress=async()=>[{currency:'NAVX',chain:'sui',memo:'',address}]
        assert.equal((await exec.executePath2(request,deps)).reason,gas?'insufficient_sui_gas_reserve':'invalid_deposit_address')
        assert.ok(!events.includes('simulate'))
    }
})
test('disk policy, proxy, approval and canonical ledger fail closed',async()=>{
    assert.equal(exec.loadPolicy(dryPaths()).enabled,false)
    const {deps}=fixture()
    await assert.rejects(exec.executePath1({...request,usd:21},deps),/confirmation_required/)
    deps.config!.kucoinProxyUrl='socks5h://localhost:9999'
    await assert.rejects(exec.executePath1(request,deps),/invalid_proxy/)
    delete deps.testPolicy
    await assert.rejects(exec.executePath1(request,deps),/live_ledger_override/)
    await assert.rejects(exec.executePath1(request,{...fixture().deps,testPolicy:exec.loadPolicy(dryPaths())}),/switches_disabled/)
})
test('bucket IDs, lifecycle lock, withdrawal reuse and actual accounting',async()=>{
    assert.equal(exec.tradeId(1,'NAVX',20,1),exec.tradeId(1,'NAVX',20,1))
    assert.notEqual(exec.tradeId(1,'NAVX',20,1),exec.tradeId(1,'NAVX',20,2))
    const {deps,ledgerPath,events}=fixture()
    deps.kucoin!.listWithdrawals=async()=>{
        assert.ok(existsSync(ledgerPath+'.path1.lock'))
        await assert.rejects(exec.executePath1(request,deps),/concurrent_lock/)
        return {items:[{currency:'NAVX',address:defaults.whitelistedSuiAddress,remark:'test',id:'previous',amount:'1968',status:'PROCESSING'}]}
    }
    const result=await exec.executePath1(request,deps)
    assert.equal(result.realizedUsd,22)
    assert.ok(!events.includes('withdraw')&&!existsSync(ledgerPath+'.path1.lock'))
    assert.equal(JSON.parse(readFileSync(ledgerPath+'.accounting.json','utf8')).entries[0].netProfit,22)
    await assert.rejects(exec.executePath1(request,deps),/duplicate/)
})
test('missing internal credit records loss and blocks all later trades',async()=>{
    const {deps,ledgerPath}=fixture()
    deps.kucoin!.innerTransfer=async()=>({orderId:'ignored'})
    const result=await exec.executePath1(request,deps)
    assert.equal(result.reason,'inner_transfer_not_credited')
    assert.equal(result.realizedUsd,-20)
    assert.throws(()=>exec.riskStats(exec.loadRecords(ledgerPath)),/manual_reconcile/)
    assert.equal(JSON.parse(readFileSync(ledgerPath+'.accounting.json','utf8')).entries[0].status,'failed')
})
test('CLI and config reject invalid bounds before network access',async()=>{
    for(const [maxSlippageBps,minEdgeBps] of [[1,10],[200,10000],[50,10.5]])
        assert.doesNotThrow(()=>exec.guard(request,{...defaults,maxSlippageBps,minEdgeBps},[]))
    for(const [key,flag,values] of [
        ['minEdgeBps','--min-edge-bps',['Infinity','9','10001']],
        ['maxSlippageBps','--max-slippage-bps',['0','1.2','201']]
    ] as const) for(const value of values){
        assert.throws(()=>exec.guard(request,{...defaults,[key]:Number(value)},[]),/invalid_limits/)
        await assert.rejects(runCli(['--simulate-ptb','--symbol','NAVX','--usd','20',flag,value]),/invalid_limits/)
    }
})
test('explicit retry rejects a different path and resumes a matching plan',async()=>{
    const {deps,ledgerPath}=fixture()
    exec.appendTransition({...request,path:1,state:'planned',at:Date.now()},ledgerPath)
    await assert.rejects(exec.executePath2(request,deps),/duplicate_or_inflight/)
    await assert.doesNotReject(exec.executePath1(request,deps))
})
test('sensitive headers and supplied values are removed from diagnostics',()=>{
    const sanitized=exec.redactCredentials('KC-API-SIGN: exampleOne passphrase=exampleTwo exampleThree',['exampleThree'])
    assert.doesNotMatch(sanitized,/example/)
})

test('transfer verifies exact sender, gas and recipient deltas',()=>{
    for(const coinIn of [SUI_TOKEN.coinType,target.coinType]){
        const intent:exec.Swap={kind:'transfer',owner:'0x1',recipient:'0x2',coinIn,coinOut:coinIn,
            amountRaw:10n,minOutRaw:10n,funding:'addressBalance',protocols:[]}
        const check=(sender=-10n,recipient=10n,fee=-2n)=>exec.verifyEffects(intent,{
            success:true,gasEffects:{netRaw:2n},balanceChanges:[
                {owner:'0x01',coinType:coinIn,amount:sender},
                {owner:'0x1',coinType:SUI_TOKEN.coinType,amount:fee},
                {owner:'0x02',coinType:coinIn,amount:recipient}
            ]})
        assert.equal(check().output,10n)
        assert.throws(()=>check(-9n))
        assert.throws(()=>check(-10n,8n))
        assert.throws(()=>check(-10n,12n))
        assert.throws(()=>check(-10n,10n,0n))
    }
})
test('launch symbol restrictions',()=>{
    for(const symbol of ['NAVX','LOFI']) exec.guard({...request,symbol},defaults,[])
    for(const symbol of ['SUI','USDC'])
        assert.throws(()=>exec.guard({...request,symbol},defaults,[]),/unsupported_live_symbol/)
    const dynamic = { ...target, symbol:'NEW', kucoinCurrency:'NEW', kucoinSymbol:'NEW-USDT' }
    exec.guard({...request,symbol:'NEW',target:dynamic},defaults,[])
    const rows: exec.LedgerRecord[] = [{...request,path:1,state:'settled',at:Date.now(),realizedUsd:-5}]
    assert.throws(()=>exec.guard(request,defaults,rows),/breaker/)
    exec.guard(request,{...defaults,disableCircuitBreaker:true},rows)
})
test('withdrawal reuse requires exact identifier',async()=>{
    for(const clientOid of ['test','other']){
        const {deps,events}=fixture()
        deps.kucoin!.listWithdrawals=async(currency,start)=>({items:[{currency,createdAt:start,
            address:defaults.whitelistedSuiAddress.toUpperCase(),chain:'sui',amount:'1968',id:'old',status:'SUCCESS',remark:'other',clientOid}]})
        assert.equal((await exec.executePath1(request,deps)).state,'settled')
        assert.equal(events.includes('withdraw'),clientOid!=='test')
    }
})
test('CLI respects disk switches and forwards enabled policy',async()=>{
    const args=['--path','1','--symbol','NAVX','--usd','20','--live','--confirm-live']
    await assert.rejects(runCli(args,{loadPolicy:()=>exec.loadPolicy(dryPaths())}),/live_switches_disabled/)
    await assert.rejects(runCli(args,{loadPolicy:()=>({...exec.loadPolicy(dryPaths()),enabled:true}),
        executePath1:async(_,deps)=>{
            assert.equal(deps?.config?.liveTradingEnabled,true)
            throw Error('mock executor')
        }}),/mock executor/)
})
test('diagnostics remove supplied values and credential patterns',()=>{
    const key='sui'+'privkey1example'
    const message=exec.redactErrorMessage(Error('alpha beta gamma KC-API-KEY: header '+key),['alpha','beta','gamma'])
    assert.doesNotMatch(message,/alpha|beta|gamma|KC-API|header|example/)
})

test('adapter errors are sanitized before propagation', async()=>{
    const {deps}=fixture()
    deps.sui!.build=async()=>{throw Error('KC-API-SIGN: fixtureHeader')}
    await assert.rejects(exec.executeSui({kind:'transfer',owner:'0x1',recipient:'0x2',
        coinIn:SUI_TOKEN.coinType,coinOut:SUI_TOKEN.coinType,amountRaw:1n,minOutRaw:1n,
        funding:'addressBalance',protocols:[]},deps.sui!,false),/^Error: \[redacted\]$/)
})

test('disabled circuit breaker still blocks inFlight and manual_reconcile_required orders', async () => {
    for (const state of ['sui_swap_submitted', 'manual_reconcile_required'] as const) {
        const { deps, events, ledgerPath } = fixture();
        deps.config = { ...deps.config, disableCircuitBreaker: true };
        exec.appendTransition({ ...request, tradeId: 'stuck', path: 1, state, at: Date.now() }, ledgerPath);
        await assert.rejects(exec.executePath1({ ...request, tradeId: 'fresh1' }, deps), state==='manual_reconcile_required'?/manual_reconcile_required/:/duplicate_or_inflight/);
        assert.ok(!events.includes('swap'));
        assert.ok(!events.includes('withdraw'));
    }

    const rows: exec.LedgerRecord[] = [{ ...request, path: 1, state: 'settled', at: Date.now(), realizedUsd: -5 }];
    assert.throws(() => exec.guard(request, defaults, rows), /breaker/);
    assert.doesNotThrow(() => exec.guard(request, { ...defaults, disableCircuitBreaker: true }, rows));
});

const remote='0x'+'1'.repeat(64)
const atomic:exec.Swap={kind:'swap',owner:defaults.whitelistedSuiAddress,recipient:remote,
    coinIn:SUI_TOKEN.coinType,coinOut:target.coinType,amountRaw:10n,minOutRaw:9n,
    funding:'addressBalance',protocols:['Momentum','Turbos']}

import {Transaction} from '@mysten/sui/transactions'
test('aggregator prefix, checked output and delivery',async()=>{
    const params={
        intent:atomic,completeRoute:{coinOut:{amount:'10n'}},
        buildPrefixKind:(tx:Transaction)=>tx.build({onlyTransactionKind:true}),
        addTrade:async({txKind}:{txKind:string})=>({txKind,coinOutId:{Result:0}})
    }
    const tx=await exec.buildAggregatorSwapPtb(params)
    const commands=(t:Transaction)=>t.getData().commands.map(c=>c.MoveCall?.function??c.$kind)
    assert.deepEqual(commands(tx),['redeem_funds','into_balance','split','join','from_balance','TransferObjects'])
    const reverse={...atomic,recipient:atomic.owner,coinIn:atomic.coinOut,coinOut:atomic.coinIn}
    const back=await exec.buildAggregatorSwapPtb({...params,intent:reverse,coins:['0x3','0x4'],
        buildPrefixKind:async prefix=>{
            assert.deepEqual(commands(prefix),['MergeCoins','SplitCoins'])
            const resolved=new Transaction()
            const coins=['0x3','0x4'].map(objectId=>resolved.objectRef({objectId,version:1,digest:'1'.repeat(32)}))
            resolved.mergeCoins(coins[0],[coins[1]])
            resolved.splitCoins(coins[0],[10n])
            return params.buildPrefixKind(resolved)
        },addTrade:async({txKind})=>({txKind,coinOutId:{NestedResult:[1,0]}})})
    assert.deepEqual(commands(back),['MergeCoins','SplitCoins','into_balance','split','join','send_funds'])
    await assert.rejects(exec.buildAggregatorSwapPtb({...params,completeRoute:{coinOut:{amount:'8'}}}),/slippage_exceeded/)
    await assert.rejects(exec.buildAggregatorSwapPtb({...params,addTrade:async()=>({txKind:'bad',coinOutId:{Input:0}})}),/invalid_aggregator_coin_out/)
})

for(const first of [true,false]){
    test('atomic effects require exact owner deltas path '+(first?1:2),()=>{
        const i=first?{...atomic,coinIn:atomic.coinOut,coinOut:atomic.coinIn}:atomic
        const effects={success:true,gasEffects:{netRaw:1n},balanceChanges:[
            {owner:i.owner,coinType:i.coinIn,amount:-10n},
            {owner:i.owner,coinType:SUI_TOKEN.coinType,amount:-1n},
            {owner:remote,coinType:i.coinOut,amount:9n}]}
        assert.equal(exec.verifyEffects(i,effects).output,9n)
        effects.balanceChanges.push({owner:i.owner,coinType:i.coinOut,amount:1n})
        assert.throws(()=>exec.verifyEffects(i,effects),/invalid effects/)
    })
    const run=first?exec.executePath1:exec.executePath2
    for(const create of [false,true]) test('atomic credit and settlement '+run.name+' create='+create,async()=>{
        const {deps,events}=fixture(first)
        const k=deps.kucoin!,build=deps.sui!.build
        deps.sui!.build=async i=>{assert.equal(i.recipient,remote);return build(i)}
        k.getDepositAddress=async currency=>{
            events.push('destination')
            return [{currency,chain:'sui',address:remote,memo:''}]
        }
        if(create){
            k.getDepositAddress=async()=>[]
            k.createDepositAddress=async(currency,chain)=>{
                assert.deepEqual([currency,chain],[first?"SUI":"NAVX","sui"])
                events.push("destination")
                return {address:remote,chainId:"SUI"}
            }
        }
        if(first){
            const balance=deps.balance!
            deps.balance=async(a,t)=>t===SUI_TOKEN.coinType?100000000000n:balance(a,t)
            withSuiSell(deps)
            const read=k.getAccounts
            k.getAccounts=async c=>c==='USDT'&&events.includes('sell')?
                [{currency:c,type:'trade',available:'102.058'}]:read(c)
            k.listDeposits=async()=>{
                events.push('credit')
                return {items:[{walletTxId:'digest:1',currency:'SUI',status:'SUCCESS',address:remote,amount:'11'}]}
            }
        }
        const result=await run({...request,atomicDepositPtb:true},deps)
        assert.equal(result.state,'settled')
        assert.equal(result.reference,'digest')
        assert.deepEqual(events.filter(e=>e!=='balance'),first?
            ['destination','test-in-usdt 20','lookup','buy','test-out-tok 1968','withdraw','simulate','swap','credit','test-p1-in-sui 11','lookup','sell']:
            ['destination','simulate','swap','credit','test-p2-in-tok 2200','lookup','sell','lookup', 'buy', 'buy-sui', 'xfer-sui', 'test-xfer-sui 10.88', 'withdraw', 'withdraw-sui'])
        if(first)assert.equal(result.realizedUsd,2.058)
    })
    test('invalid atomic destination aborts before mutation '+run.name,async()=>{
        const {deps,events}=fixture(first)
        if(first)withSuiSell(deps)
        deps.kucoin!.getDepositAddress=async()=>[]
        const result=await run({...request,atomicDepositPtb:true},deps)
        assert.equal(result.state,'aborted')
        assert.deepEqual(events.filter(e=>e!=='balance'),[])
    })
}

test('atomic path 1 rechecks reserve after withdrawal',async()=>{
    const {deps,events}=fixture()
    const balance=deps.balance!
    withSuiSell(deps)
    deps.kucoin!.getDepositAddress=async()=>[{currency:'SUI',chain:'sui',address:remote,memo:''}]
    deps.balance=async(a,t)=>events.includes('withdraw')&&t===SUI_TOKEN.coinType?500000000n:balance(a,t)
    const result=await exec.executePath1({...request,atomicDepositPtb:true},deps)
    assert.equal(result.state,'manual_reconcile_required')
    assert.equal(result.reason,'insufficient_sui_gas_reserve')
    assert.ok(events.includes('withdraw')&&!events.includes('simulate'))
})

test('swap effects reject unrelated debits and diverted credits on both paths',()=>{
    const {owner,coinIn:sui,coinOut:token}=atomic
    const attacker='0x'+'a'.repeat(64)
    const usdc='0xdba34672e30cb065b1f93e3ab55318768fd6fef66c15942c9f7cb846e2f900e7::usdc::USDC'
    const change=(owner:string,coinType:string,amount:bigint)=>({owner,coinType,amount})
    const drain=change(owner,usdc,-1000n)
    const theft=change(attacker,sui,50n)
    const forward={...atomic,recipient:owner,amountRaw:1000n,minOutRaw:995n}
    const reverse={...forward,coinIn:token,coinOut:sui}
    function check(i:exec.Swap,...extra:ReturnType<typeof change>[]){
        const gas=1n
        return exec.verifyEffects(i,{success:true,gasEffects:{netRaw:gas},balanceChanges:[
            change(owner,i.coinIn,-i.amountRaw-(i.coinIn===sui?gas:0n)),
            change(i.recipient,i.coinOut,i.minOutRaw+(i.coinOut===sui?gas+50n:5n)),...extra]})
    }
    for(const [intent,attacks] of [
        [forward,[[drain]]],
        [reverse,[[theft],[drain],[theft,drain],[change(attacker,token,1n)]]],
        [atomic,[[drain],[change(attacker,token,5n)],[change(remote,usdc,1n)]]]
    ] as const){
        check(intent)
        for(const extras of attacks)assert.throws(()=>check(intent,...extras),/invalid effects/)
    }
    const cross={...forward,coinIn:usdc}
    check(cross,change(owner,sui,-2n),change(owner,sui,1n))
    assert.throws(()=>check(cross),/invalid effects/)
    assert.throws(()=>check(cross,change(owner,sui,-2n)),/invalid effects/)
    const fee='0x1fb0c0a6790860fc83c8f26f6fa089868ad94de9468348f98dfb4cdf89a53777'
    check(forward,change(fee,token,2n))
    check(forward,change(fee,sui,2n))
    assert.throws(()=>check(forward,change(fee,token,2n),change(fee,token,1n)),/invalid effects/)
    assert.throws(()=>check(forward,change(fee,usdc,1n)),/invalid effects/)
})

test('identified other path may be active but an unattributable loss pauses the corridor',async()=>{
    const {deps,ledgerPath}=fixture()
    const row={...request,path:2 as const,tradeId:'other',at:Date.now(),state:'sui_swap_submitted' as const}
    exec.appendTransition({...row,corridorId:'kucoin-sui',assetId:KUCOIN_SUI_TARGETS[1].coinType},ledgerPath)
    const settled=await exec.executePath1(request,deps)
    assert.equal(settled.state,'settled')
    assert.ok(Math.abs(settled.realizedUsd!-2.08)<1e-7)
    exec.appendTransition({...row,state:'failed'},ledgerPath)
    assert.throws(()=>exec.riskStats(exec.loadRecords(ledgerPath),Date.now(),{ignoreActiveInFlight:true}),/manual_reconcile_required/)
    deps.config!.disableCircuitBreaker=true
    await assert.rejects(exec.executePath1({...request,tradeId:'fresh'},deps),/manual_reconcile_required/)
})

import {availableSuiSwapMist,SUI_GAS_BUFFER_MIST,assertGasReserve} from '../src/execution/kucoin-sui/riskGuard.ts'
test('non-atomic Path 2 creates a missing deposit address and settles',async()=>{
    const {deps}=fixture(false)
    deps.kucoin!.getDepositAddress=async()=>[]
    deps.kucoin!.createDepositAddress=async()=>({address:remote})
    assert.equal((await exec.executePath2({...request,atomicDepositPtb:false},deps)).state,'settled')
})

for (const atomicDepositPtb of [true, false]) test('Path 2 settles at the full available SUI balance, atomic=' + atomicDepositPtb,async()=>{
    const {deps}=fixture(false)
    const reserve=1_000_000_000n
    const balance=reserve+(atomicDepositPtb ? 1n : 2n)*SUI_GAS_BUFFER_MIST+10_000_000_000n
    const input=availableSuiSwapMist(balance,reserve,atomicDepositPtb)
    assert.equal(input,10_000_000_000n)
    assert.equal(availableSuiSwapMist(reserve,reserve),0n)
    assertGasReserve(balance,input+SUI_GAS_BUFFER_MIST,reserve)
    const read=deps.balance!
    deps.balance=async(owner,type)=>type===SUI_TOKEN.coinType?balance+(await read(owner,type))-100_000_000_000n:read(owner,type)
    const usd=Number(input)/1e9*await publicClients.fetchKucoinMidPrice()
    assert.equal((await exec.executePath2({...request,usd,atomicDepositPtb},deps)).state,'settled')
})

test('live SUI calls serialize from build through signing completion',async()=>{
    const trace:string[]=[]
    const owner=defaults.whitelistedSuiAddress
    function run(id:number){
        const adapter=fixture(false).deps.sui!
        async function step(name:string){
            trace.push(id+name)
            await new Promise(resolve=>setTimeout(resolve,2))
        }
        return exec.executeSui({owner,recipient:owner,coinIn:SUI_TOKEN.coinType,coinOut:target.coinType,
            amountRaw:100n,minOutRaw:71n,funding:'addressBalance',kind:'swap',protocols:['Cetus']},{
            async build(i){await step('build');return adapter.build(i)},
            async simulateTransaction(b){await step('simulate');return adapter.simulateTransaction(b)},
            async signAndExecute(b){
                await step('sign')
                const result=await adapter.signAndExecute(b)
                trace.push(id+'done')
                return result
            }
        },true)
    }
    await Promise.all([run(1),run(2)])
    assert.deepEqual(trace,['1build','1simulate','1sign','1done','2build','2simulate','2sign','2done'])
})

import { DIRECT_KUCOIN_PROXY } from '../src/execution/kucoin-sui/socks5Https.ts'
test('CLI accepts explicit direct egress and rejects arbitrary proxies', async () => {
    const args = ['--path','1','--symbol','NAVX','--usd','10','--proxy']
    await assert.rejects(runCli([...args,'https://example.invalid']), /invalid_proxy/)
    await assert.rejects(runCli([...args,'direct'], {
        executePath1: async (_, deps) => {
            assert.equal(deps?.config?.kucoinProxyUrl, DIRECT_KUCOIN_PROXY)
            throw Error('mock executor')
        }
    }), /mock executor/)
    const {deps} = fixture()
    deps.config!.kucoinProxyUrl = DIRECT_KUCOIN_PROXY
    assert.equal((await exec.executePath1(request,deps)).state,'settled')
})

test('readBalance queries balance(coinType:) and summarizes GraphQL failures', async (t) => {
    const bodies: string[] = []
    let reply: { status: number, body: unknown } = { status: 200, body: { data: { address: { balance: { totalBalance: '90227348867' } } } } }
    t.mock.method(globalThis, 'fetch', async (_url: unknown, init?: RequestInit) => {
        bodies.push(String(init?.body))
        return new Response(JSON.stringify(reply.body), { status: reply.status })
    })
    const owner = defaults.whitelistedSuiAddress
    assert.equal(await exec.readBalance(owner, SUI_TOKEN.coinType), 90227348867n)
    assert.equal(bodies.length, 1)
    assert.ok(bodies[0].includes('balance(coinType:'))
    assert.ok(!bodies[0].includes('balance(type:'))
    assert.equal(JSON.parse(bodies[0]).variables.type, SUI_TOKEN.coinType)
    reply = { status: 200, body: { errors: [{ message: 'Unknown argument "type"', extensions: { code: 'GRAPHQL_VALIDATION_FAILED' } }] } }
    await assert.rejects(exec.readBalance(owner, SUI_TOKEN.coinType), { message: 'balance unavailable (status=200, code=GRAPHQL_VALIDATION_FAILED)' })
    reply = { status: 200, body: { errors: [{ message: 'x'.repeat(80) }] } }
    await assert.rejects(exec.readBalance(owner, SUI_TOKEN.coinType), { message: 'balance unavailable (status=200, code=' + 'x'.repeat(60) + ')' })
    reply = { status: 503, body: {} }
    await assert.rejects(exec.readBalance(owner, SUI_TOKEN.coinType), { message: 'balance unavailable (status=503)' })
})

for (const [path, run] of [[1, exec.executePath1], [2, exec.executePath2]] as const) {
    test('Path ' + path + ' read-only preflight balance failure aborts without fake loss', async () => {
        const { deps, events, ledgerPath } = fixture(path === 1)
        const healthy = deps.balance
        deps.balance = async () => { throw Error('balance unavailable (status=200, code=GRAPHQL_VALIDATION_FAILED)') }
        const result = await run({ ...request, tradeId: 'preflight' + path }, deps)
        assert.equal(result.state, 'aborted')
        assert.equal(result.reason, 'execution_failed')
        assert.equal(result.realizedUsd, undefined)
        const rows = exec.loadRecords(ledgerPath)
        assert.deepEqual(rows.map(row => row.state), ['planned', 'aborted'])
        assert.ok(!rows.some(row => row.realizedUsd !== undefined && row.realizedUsd < 0))
        assert.ok(!existsSync(ledgerPath + '.accounting.json'))
        assert.deepEqual(events, [])
        const next = await run(request, { ...deps, balance: healthy })
        assert.equal(next.state, 'settled')
    })
}

test('failure after a side effect starts still requires reconciliation and records the loss', async () => {
    const { deps, ledgerPath } = fixture()
    deps.kucoin!.placeOrder = async () => { throw Error('order rejected') }
    const result = await exec.executePath1(request, deps)
    assert.equal(result.state, 'manual_reconcile_required')
    assert.equal(result.realizedUsd, -request.usd)
    assert.equal(JSON.parse(readFileSync(ledgerPath + '.accounting.json', 'utf8')).entries[0].status, 'failed')
    await assert.rejects(exec.executePath2({ ...request, tradeId: 'next' }, deps), /manual_reconcile_required/)
})

for (const dealSize of ['11433.8171','11433.8170']) test('sell lot '+dealSize, async()=>{
    const amount='11433.81719292', output=11433817192920n
    const {deps,events}=fixture(false,false,output)
    deps.publicClients={...publicClients,fetchKucoinSymbol:async()=>({...await publicClients.fetchKucoinSymbol(),baseIncrement:'0.0001'}),
        fetchAftermathQuote:async()=>({coinOutRaw:output,protocols:['Cetus']})}
    const k=deps.kucoin!, get=k.getOrder, place=k.placeOrder, accounts=k.getAccounts
    k.getAccounts=async c=>c==='NAVX'?[{currency:c,type:'trade',available:events.some(e=>e.includes('-tok '))?amount:'0'}]:accounts(c)
    k.listDeposits=async()=>({items:[{walletTxId:'digest:0',currency:'NAVX',status:'SUCCESS',address:remote,amount}]})
    let size
    k.placeOrder=async x=>{if(x.side==='sell')size=x.size;return place(x)}
    k.getOrder=async id=>{const o=await get(id);return o.symbol==='SUI-USDT'?o:{...o,dealSize}}
    const result=await exec.executePath2(request,deps)
    assert.equal(size,'11433.8171',JSON.stringify(result))
    assert.equal(result.state,dealSize===size?'settled':'manual_reconcile_required')
    if(dealSize!==size)assert.equal(result.detail,'sell_fill_mismatch')
})
test('missing address and KuCoin details',async()=>{
    const summary='KuCoin request failed (status=200, code=400006, msg=Invalid request)'
    for(const mode of ['absent','empty','throws','lookup','sell']){
        const {deps,events}=fixture(false)
        const k=deps.kucoin!, fail=async()=>{throw Error(summary)}
        if(mode==='sell')k.placeOrder=fail
        else k.getDepositAddress=mode==='lookup'?fail:async()=>[]
        if(mode==='throws')k.createDepositAddress=fail
        if(mode==='empty')k.createDepositAddress=async()=>({address:''})
        const r=await exec.executePath2(request,deps)
        assert.equal(r.state,mode==='sell'?'manual_reconcile_required':'aborted')
        if(mode!=='sell')assert.deepEqual(events.filter(e=>e!=='balance'),[])
        if(mode==='lookup'||mode==='sell'){
            assert.equal(r.reason,'execution_failed')
            assert.equal(r.detail,summary)
        }else assert.equal(r.reason,'deposit_address_missing')
    }
})
