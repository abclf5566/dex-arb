import { inTempDir, withTempDir } from './tempDir.ts'
import test, { type TestContext } from 'node:test'
import assert from 'node:assert/strict'
import { runLocal } from './runLocal.ts'
import { existsSync, mkdirSync, readFileSync, symlinkSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { verifyDeposit } from '../scripts/rollout.ts'
import { isolatedRollout } from './rolloutFixture.ts'
import { owner } from './closedLoopFixture.ts'
import { corridorFor, primary } from '../src/adapters/index.ts'
import { ledgerFor } from '../src/core/corridors.ts'
import { liveLimits } from '../src/execution/corridor/riskGuard.ts'
import { runWatchLoop, type WatchDeps } from '../src/execution/corridor/watch.ts'
import { KUCOIN_SUI_TARGETS, SUI_TOKEN } from '../src/strategies/kucoin-sui-arb/tokens.ts'
import { advance, corridorRevision, acceptChecks, assertStage, checkProof, mergeLoopPaths, releaseSha,
    recordCanarySettlement, rolloutMode } from '../src/core/rollout.ts'

const sha = 'abcdef1' + '0'.repeat(33)
const ok = { config: () => true, credentials: () => true }
const receipt = join('ledger/rollout', primary.id + '.json'), paths = join('ledger/rollout', primary.id + '.paths.json')
const newer = { ...primary, adapterRevision: primary.adapterRevision + 1 }

test('deposit proof accepts an existing address only with matching V3 readback', async () => {
    const address = '0x' + '1'.padStart(64, '0')
    const entry = { chainId: 'SUI', currency: 'ABC', address: '0x1', contractAddress: '0x0a::coin::ABC' }
    const verify = (...rows: (Partial<typeof entry> & { chain?: string; to?: string; memo?: string | null })[]) =>
        verifyDeposit('sui', 'ABC', '0xa::coin::ABC', owner, address, async (currency, chain) => {
            assert.deepEqual([currency, chain], ['ABC', 'sui'])
            return rows.map(row => ({ ...entry, ...row }))
        })
    await verify({})
    await assert.rejects(verifyDeposit('sui', 'ABC', entry.contractAddress, address, address, async () => [entry]),
        /deposit_readback_mismatch/)
    await verify({ address: 'bad' }, { chainId: undefined, chain: 'sui', memo: null, to: 'main' })
    for (const invalid of [{ chainId: 'eth' }, { currency: 'XYZ' }, { currency: undefined }, { to: 'trade' }, { memo: '1' },
        { contractAddress: '0xb::coin::ABC' }, { contractAddress: undefined }, { address: owner }, { address: '0x0' },
        { address: 'bad' }, { address: '0x2' }]) await assert.rejects(verify(invalid), /deposit_readback_mismatch/)
})

test('remote Stage 1 accepts only a matching proof with valid config and credentials', t => {
    inTempDir(t, 'upgrade-')
    const proof = checkProof(sha, [primary])
    assert.throws(() => acceptChecks(primary, { ...proof, passed: false }, sha, ok), /invalid_check_proof/)
    assert.throws(() => acceptChecks(primary, proof, 'f'.repeat(40), ok), /check_sha_mismatch/)
    assert.throws(() => acceptChecks(newer, proof, sha, ok), /adapter_revision_mismatch/)
    assert.throws(() => acceptChecks({ ...primary, allocationBps: primary.allocationBps + 1 }, proof, sha, ok), /corridor_mismatch/)
    assert.throws(() => acceptChecks(primary, proof, sha, { ...ok, config: () => { throw Error('ENOENT') } }), /check_config_invalid/)
    assert.throws(() => acceptChecks(primary, proof, sha, { ...ok, credentials: () => false }), /credentials_missing/)
    assert.ok(!existsSync('ledger'))
    acceptChecks(primary, proof, sha, ok)
    assertStage(primary, 'checks')
    assert.equal(JSON.parse(readFileSync(receipt, 'utf8')).evidence.sha, sha)
})

test('successful checks reset only the current corridor’s split paths across revisions and releases', t => {
    inTempDir(t, 'upgrade-')
    acceptChecks(primary, checkProof(sha, [primary]), sha, ok)
    const other = join('ledger/rollout', 'other.paths.json')
    const stale = '{"path2":"cl2-291f9d5191819a078618"}', untouched = '{"path1":"other-id"}'
    writeFileSync(paths, stale)
    writeFileSync(other, untouched)
    const proof = checkProof(sha, [newer])
    assert.throws(() => acceptChecks(newer, { ...proof, passed: false }, sha, ok), /invalid_check_proof/)
    assert.equal(readFileSync(paths, 'utf8'), stale)
    acceptChecks(newer, proof, sha, ok)
    assert.equal(existsSync(paths), false)
    assert.equal(readFileSync(other, 'utf8'), untouched)
    assert.equal(mergeLoopPaths(newer, 1, 'fresh-1'), undefined)
    assert.deepEqual(mergeLoopPaths(newer, 2, 'fresh-2'), { ids: ['fresh-1', 'fresh-2'] })
    const nextSha = 'f'.repeat(40)
    acceptChecks(newer, checkProof(nextSha, [newer]), nextSha, ok)
    assert.equal(mergeLoopPaths(newer, 2, 'next-2'), undefined)
})

test('release SHA must agree with the release directory', t => {
    const dir = withTempDir('release-', t), root = join(dir, 'abcdef1')
    mkdirSync(root)
    symlinkSync(root, join(dir, 'current'))
    assert.throws(() => releaseSha(root), /release_sha_unknown/)
    writeFileSync(join(root, 'RELEASE_SHA'), sha + '\n')
    assert.equal(releaseSha(join(dir, 'current')), sha)
    writeFileSync(join(root, 'RELEASE_SHA'), 'f'.repeat(40))
    assert.throws(() => releaseSha(root), /release_sha_unknown/)
})

test('the checks stage never runs the full suite', t => {
    const dir = withTempDir('upgrade-', t), npm = join(dir, 'npm.cjs')
    writeFileSync(npm, "require('fs').writeFileSync(__dirname + '/ran', '')")
    const r = runLocal(process.execPath, [resolve('scripts/rollout.ts'), 'checks'], { cwd: dir, env: { npm_execpath: npm } })
    assert.equal(r.status, 1)
    assert.match(r.stderr, /run_from_release_root/)
    assert.ok(!existsSync(join(dir, 'ran')))
})

test('rollout loads shared env directly or via the release link without overriding or logging', t => {
    const dir = withTempDir('rollout-env-', t), root = join(dir, 'releases/abcdef1')
    mkdirSync(join(root, 'scripts'), { recursive: true })
    mkdirSync(join(dir, 'shared'))
    writeFileSync(join(root, 'scripts/rolloutEnv.ts'), readFileSync('scripts/rolloutEnv.ts'))
    const check = (present: boolean) => {
        const r = runLocal(process.execPath, ['--input-type=module', '-e', `
            import './scripts/rolloutEnv.ts'
            if (process.env.KEEP !== 'original' || process.env.ADDED !== ${present ? "'sample'" : 'undefined'}) process.exit(1)
        `], { cwd: root, env: { KEEP: 'original' } })
        assert.equal(r.status, 0)
        assert.equal(r.stdout + r.stderr, '')
    }
    check(false)
    const shared = join(dir, 'shared/.env')
    writeFileSync(shared, 'KEEP=other\nADDED=sample\n')
    check(true)
    symlinkSync(shared, join(root, '.env'))
    check(true)
})

const policy = { enabled: true, owner, reserve: 500000000n }
const previous = (c = primary) => ({ ...c, adapterRevision: c.adapterRevision - 1 })
function isolate(t: TestContext) {
    inTempDir(t, 'upgrade-')
    const total = process.env.ARB_TOTAL_USD_CENTS
    delete process.env.ARB_TOTAL_USD_CENTS
    t.after(() => {
        if (total === undefined) delete process.env.ARB_TOTAL_USD_CENTS
        else process.env.ARB_TOTAL_USD_CENTS = total
    })
}

test('only valid loop evidence bound to the owner and API key permits canary', t => {
    isolate(t)
    const mode = () => rolloutMode(primary, owner)
    assert.throws(mode, /rollout_required_loop/)
    advance(primary, 'checks', { passed: true })
    assert.throws(mode, /rollout_required_loop/)
    isolatedRollout(t, previous())
    assert.throws(() => rolloutMode(primary, 'other'), /rollout_required_loop/)
    assert.throws(() => assertStage(primary, 'loop', owner), /rollout_required_loop/)
    const prior = JSON.parse(readFileSync(receipt, 'utf8'))
    for (const change of [{ stage: 'contract' }, { revision: null }, { at: 0 }, { evidence: null }]) {
        writeFileSync(receipt, JSON.stringify({ ...prior, ...change }))
        assert.throws(mode, /rollout_required_loop/)
    }
    writeFileSync(receipt, JSON.stringify({ ...prior, evidence: { ids: ['same', 'same'] } }))
    assert.throws(mode, /invalid_rollout_evidence/)
    writeFileSync(receipt, JSON.stringify(prior))
    process.env.KUCOIN_API_KEY = 'changed-fixture'
    assert.throws(mode, /rollout_required_loop/)
})

test('canary caps both watch and allocation budgets at the venue leg limit', t => {
    isolate(t)
    for (const [c, limit] of [[primary, 250], [corridorFor('gate'), 500]] as const) {
        isolatedRollout(t, previous(c))
        assert.deepEqual(liveLimits(c, policy, 10), { limit, normalLimit: 1000, source: 'watch_usd', rollout: 'canary' })
        assert.equal(liveLimits(c, policy, 1).limit, 100)
        assert.throws(() => liveLimits(c, policy, 10, true), /rollout_required_contract/)
    }
    process.env.ARB_TOTAL_USD_CENTS = '12000'
    assert.deepEqual(liveLimits(primary, policy, 10), { limit: 250, normalLimit: 3000, source: 'allocation', rollout: 'canary' })
})

test('only the first settlement per path in this revision counts toward promotion', t => {
    isolate(t)
    isolatedRollout(t, previous())
    writeFileSync(paths, JSON.stringify({ revision: corridorRevision(previous()), path2: 'stale' }))
    for (const id of ['first', 'another']) assert.equal(recordCanarySettlement(primary, 1, id, owner), false)
    const revision = corridorRevision(primary)
    assert.deepEqual(JSON.parse(readFileSync(paths, 'utf8')), { revision, path1: 'first' })
    assert.equal(rolloutMode(primary, owner), 'canary')
    assert.equal(recordCanarySettlement(primary, 2, 'second', owner), true)
    assert.equal(existsSync(paths), false)
    assertStage(primary, 'loop', owner)
    assert.deepEqual(JSON.parse(readFileSync(receipt, 'utf8')).evidence, { ids: ['first', 'second'], canary: true })
    assert.equal(liveLimits(primary, policy, 10).limit, 1000)
    for (const path of [2, 1] as const) assert.equal(recordCanarySettlement(newer, path, 'same', owner), false)
    assert.equal(rolloutMode(newer, owner), 'canary')
})

test('watch stays capped when idle, halts on failure and restores full size after both paths settle', async t => {
    isolate(t)
    isolatedRollout(t, previous())
    const target = KUCOIN_SUI_TARGETS[0], sizes: number[] = [], events: { event: string; limitCents: number }[] = []
    let fail = true
    const deps: WatchDeps = {
        loadPolicy: () => policy, getPoolAvailableUsd: async () => 100, sleep: async () => {},
        discoverTargets: async () => [target],
        publicClients: {
            fetchKucoinCurrencySui: async s => ({ chainId: 'sui', isDepositEnabled: true, isWithdrawEnabled: true,
                contractAddress: s === 'SUI' ? SUI_TOKEN.coinType : target.coinType, withdrawalMinFee: '0.01', withdrawalMinSize: '1' }),
            fetchKucoinSymbol: async () => ({ enableTrading: true, feeCategory: 1, baseIncrement: '0.000001' }),
            fetchKucoinOrderbook: async () => ({ asks: [[1, 10000]], bids: [[1, 10000]] }),
            fetchKucoinMidPrice: async () => 1,
            fetchAftermathQuote: async (_, _out, amount) => ({ protocols: ['Momentum'], coinOutRaw: amount * 12n / 10n })
        },
        executePath1: async r => {
            sizes.push(r.usd)
            return { ...r, path: 1, tradeId: r.tradeId!, dryRun: false, at: 1, state: fail ? 'failed' : 'settled' }
        },
        executePath2: async r => {
            sizes.push(r.usd)
            return { ...r, path: 2, tradeId: r.tradeId!, dryRun: false, at: 2, state: 'settled' }
        },
        log: line => events.push(JSON.parse(line))
    }
    const watch = (path: 1 | 2, maxTicks = 1, minEdgeBps = 50) => runWatchLoop({
        live: true, ledgerPath: ledgerFor(primary), usd: 10, paths: [path], cooldownSec: 0, maxTicks,
        minEdgeBps, maxSlippageBps: 50, disableCircuitBreaker: false
    }, deps)
    assert.deepEqual(await watch(1, 2, 5000), { state: 'stopped', exitCode: 0, ticks: 2, trades: 0 })
    assert.equal(rolloutMode(primary, owner), 'canary')
    assert.equal((await watch(1)).state, 'halted')
    assert.equal(existsSync(paths), false)
    fail = false
    assert.equal((await watch(1)).trades, 1)
    assert.equal(rolloutMode(primary, owner), 'canary')
    assert.equal((await watch(2, 2)).trades, 2)
    assert.deepEqual(sizes, [2.5, 2.5, 2.5, 10])
    assert.deepEqual(events.filter(e => e.event === 'canary_promoted').map(e => e.limitCents), [1000])
    assert.equal(rolloutMode(primary, owner), 'loop')
})
