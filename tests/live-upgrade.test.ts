import { loopPolicy } from '../src/core/closedLoopCaps.ts'
import { inTempDir } from './tempDir.ts'
import test, { type TestContext } from 'node:test'
import assert from 'node:assert/strict'
import fs, { existsSync, writeFileSync } from 'node:fs'
import { syncBuiltinESMExports } from 'node:module'
import { join } from 'node:path'
import { isolatedRollout } from './rolloutFixture.ts'
import { watchArgs } from '../scripts/watch.ts'
import { runCli } from '../scripts/exec-kucoin-sui.ts'
import { primary, corridorFor } from '../src/adapters/index.ts'
import { ledgerFor } from '../src/core/corridors.ts'
import { advance } from '../src/core/rollout.ts'
import { liveLimits, DEFAULT_KUCOIN_SUI_EXEC_CONFIG as defaults } from '../src/execution/corridor/riskGuard.ts'
import { session } from '../src/execution/corridor/engineSetup.ts'

const ledger = ledgerFor(primary)
const args = ['--usd','10','--live','--confirm-live','--paths','1,2','--proxy','direct','--return-sui-to-cex']
const policy = { enabled: true, owner: defaults.whitelistedSuiAddress, reserve: 500000000n }
function isolate(t: TestContext) {
    inTempDir(t, 'upgrade-')
    const oldTotal = process.env.ARB_TOTAL_USD_CENTS
    t.after(() => {
        if (oldTotal === undefined) delete process.env.ARB_TOTAL_USD_CENTS
        else process.env.ARB_TOTAL_USD_CENTS = oldTotal
    })
    delete process.env.ARB_TOTAL_USD_CENTS
}

test('legacy service arguments accept only the canonical single-corridor ledger', () => {
    for (const form of [['--ledger', ledger], ['--ledger=' + ledger]]) {
        assert.deepEqual(watchArgs(['--watch', ...args, ...form]), ['--watch', ...args])
        assert.throws(() => watchArgs(form, [primary, primary]), /watch_ledger_override_forbidden/)
    }
    for (const bad of [['--ledger'], ['--ledger=alt'], ['--simulate-ptb'], ['--trade-id', 'x'], ['--watch=false']])
        assert.throws(() => watchArgs([...args, ...bad]))
})
test('established pair keeps the original watch amount after resizing, including the execution gate', t => {
    isolate(t)
    assert.throws(()=>liveLimits(primary,policy,10),/rollout_required_loop/)
    isolatedRollout(t)
    const canary = liveLimits({ ...primary, adapterRevision: 1 }, policy, 10)
    assert.equal(canary.rollout, 'canary')
    const cap = Math.min(1000, Number(loopPolicy(primary.id).legUsd) * 100)
    assert.equal(canary.perTradeLimit, cap)
    assert.equal(canary.limit, Math.min(1000, cap * 2))
    assert.deepEqual(liveLimits(primary, policy, 10), { limit: 1000, perTradeLimit: 1000, normalLimit: 1000, source: 'watch_usd', rollout: 'loop' })
    const config = { ...defaults, liveTradingEnabled: true, watchUsd: 10 }
    const request = { symbol: 'NAVX', usd: 5 }
    for (const path of [1, 2] as const) assert.equal(session(config, {}, path, request, false, policy).limit, 1000)
    assert.equal(session({ ...config, watchUsd: undefined }, {}, 1, request, false, policy).limit, 500)
    assert.equal(liveLimits(primary, policy, 17.29).limit, 1729)
    process.env.ARB_TOTAL_USD_CENTS = '12000'
    assert.equal(liveLimits(primary, policy, 10).limit, 3000)
    for (const value of ['0', '', '-1', 'x']) {
        process.env.ARB_TOTAL_USD_CENTS = value
        assert.throws(() => liveLimits(primary, policy, 10), /capital_not_configured/)
    }
})
test('new deployments, changed identities and incomplete or corrupt receipts cannot inherit live access', t => {
    isolate(t)
    const wallets = [primary.wallet, 'other'].map(walletId => ({
        walletId, chain: 'sui', enabled: true, publicAddress: policy.owner
    }))
    const read = fs.readFileSync
    const mock = t.mock.method(fs, 'readFileSync', (path: unknown, ...args: unknown[]) =>
        path instanceof URL && path.pathname.split('/').at(-1) === 'wallets.json'
            ? JSON.stringify({ wallets }) : Reflect.apply(read, fs, [path, ...args]))
    syncBuiltinESMExports()
    t.after(() => { mock.mock.restore(); syncBuiltinESMExports() })
    assert.throws(() => liveLimits({ ...primary, chain: 'other' }, policy, 10), /wallet_not_registered/)
    for (const change of [{ id: 'new' }, { exchange: 'other' }, { account: 'other' }, { wallet: 'other' }, { adapterRevision: 1 }])
        assert.throws(() => liveLimits({ ...primary, ...change }, policy, 10), /rollout_required_loop/)
    assert.throws(() => liveLimits(primary, { ...policy, enabled: false }, 10), /live_switches_disabled/)
    assert.throws(() => liveLimits(primary, { ...policy, owner: 'other' }, 10), /live_switches_disabled/)
    advance(primary, 'checks', { passed: true })
    assert.throws(() => liveLimits(primary, policy, 10), /rollout_required_loop/)
    writeFileSync(join('ledger', 'rollout', primary.id + '.json'), '{')
    assert.throws(() => liveLimits(primary, policy, 10), /rollout_required_loop/)
})
test('preflight uses live validation without taking locks, scanning or dispatching', async t => {
    isolate(t)
    let calls = 0
    const options = { loadPolicy: () => policy, discoverTargets: async () => { calls++; return [] } }
    const validate = (...extra: string[]) => runCli(watchArgs([...args, '--preflight', ...extra]), options)
    await assert.rejects(validate(), /rollout_required_loop/)
    assert.equal(existsSync('ledger'),false)
    isolatedRollout(t)
    const result = await validate('--watch', '--ledger', ledger)
    assert.equal(result.state, 'preflight_ok')
    assert.ok('limitCents' in result && 'mode' in result && result.mode === 'live' && result.limitCents === 1000)
    assert.equal(existsSync(ledger+'.watch.lock'), false)
    assert.equal(existsSync(ledger),false)
    await assert.rejects(validate('--dry-run'), /confirmation_required/)
    await assert.rejects(validate('--concurrency','0'), /invalid_concurrency/)
    writeFileSync(ledger, JSON.stringify({tradeId:'old',path:1,usd:3,dryRun:false,state:'manual_reconcile_required'})+'\n')
    await assert.rejects(validate(), /manual_reconcile_required/)
    assert.equal(calls, 0)
})

test('both venues enforce their own rollout and use the same capital policy',t=>{
    isolate(t)
    const gate=corridorFor('gate')
    isolatedRollout(t)
    assert.throws(()=>liveLimits(gate,policy,100),/rollout_required_loop/)
    isolatedRollout(t,gate)
    for(const venue of [gate,primary]){
        const result=liveLimits(venue,policy,100)
        assert.deepEqual(result,{limit:10000,perTradeLimit:10000,normalLimit:10000,source:'watch_usd',rollout:'loop'})
        assert.equal(session({...defaults,liveTradingEnabled:true,watchUsd:100},{corridor:venue},2,{symbol:'NAVX',usd:40},false,policy).limit,10000)
    }
    process.env.ARB_TOTAL_USD_CENTS='10001'
    for(const venue of [gate,primary])assert.equal(liveLimits(venue,policy,100).limit,2500)
    process.env.ARB_TOTAL_USD_CENTS='0'
    for(const venue of [gate,primary])assert.throws(()=>liveLimits(venue,policy,100),/capital_not_configured/)
})
