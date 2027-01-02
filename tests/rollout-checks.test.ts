import { inTempDir, withTempDir } from './tempDir.ts'
import test from 'node:test'
import assert from 'node:assert/strict'
import { runLocal } from './runLocal.ts'
import { unlinkSync, existsSync, mkdirSync, readFileSync, symlinkSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { verifyDeposit } from '../scripts/rollout.ts'
import { isolatedRollout } from './rolloutFixture.ts'
import { owner } from './closedLoopFixture.ts'
import { corridorFor, primary } from '../src/adapters/index.ts'
import { advance, corridorRevision, acceptChecks, assertStage, checkProof, mergeLoopPaths, releaseSha } from '../src/core/rollout.ts'

const sha = 'abcdef1' + '0'.repeat(33)
const ok = { config: () => true, credentials: () => true }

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
    assert.throws(() => acceptChecks({ ...primary, adapterRevision: primary.adapterRevision + 1 }, proof, sha, ok), /adapter_revision_mismatch/)
    assert.throws(() => acceptChecks({ ...primary, allocationBps: primary.allocationBps + 1 }, proof, sha, ok), /corridor_mismatch/)
    assert.throws(() => acceptChecks(primary, proof, sha, { ...ok, config: () => { throw Error('ENOENT') } }), /check_config_invalid/)
    assert.throws(() => acceptChecks(primary, proof, sha, { ...ok, credentials: () => false }), /credentials_missing/)
    assert.ok(!existsSync('ledger'))
    acceptChecks(primary, proof, sha, ok)
    assertStage(primary, 'checks')
    assert.equal(JSON.parse(readFileSync('ledger/rollout/' + primary.id + '.json', 'utf8')).evidence.sha, sha)
})

test('successful checks reset only the current corridor’s split paths across revisions and releases', t => {
    inTempDir(t, 'upgrade-')
    acceptChecks(primary, checkProof(sha, [primary]), sha, ok)
    const file = join('ledger/rollout', primary.id + '.paths.json')
    const other = join('ledger/rollout', 'other.paths.json')
    const stale = '{"path2":"cl2-291f9d5191819a078618"}'
    const untouched = '{"path1":"other-id"}'
    writeFileSync(file, stale)
    writeFileSync(other, untouched)

    const newer = { ...primary, adapterRevision: primary.adapterRevision + 1 }
    const proof = checkProof(sha, [newer])
    assert.throws(() => acceptChecks(newer, { ...proof, passed: false }, sha, ok), /invalid_check_proof/)
    assert.equal(readFileSync(file, 'utf8'), stale)
    acceptChecks(newer, proof, sha, ok)
    assert.equal(existsSync(file), false)
    assert.equal(readFileSync(other, 'utf8'), untouched)
    assert.equal(mergeLoopPaths(newer, 1, 'fresh-1'), undefined)
    assert.deepEqual(mergeLoopPaths(newer, 2, 'fresh-2'), { ids: ['fresh-1', 'fresh-2'] })

    const nextSha = 'f'.repeat(40)
    acceptChecks(newer, checkProof(nextSha, [newer]), nextSha, ok)
    assert.equal(mergeLoopPaths(newer, 2, 'next-2'), undefined)
})

test('release SHA must agree with the release directory', t => {
    const dir = withTempDir('release-', t)
    const root = join(dir, 'abcdef1')
    mkdirSync(root)
    symlinkSync(root, join(dir, 'current'))
    assert.throws(() => releaseSha(root), /release_sha_unknown/)
    writeFileSync(join(root, 'RELEASE_SHA'), sha + '\n')
    assert.equal(releaseSha(join(dir, 'current')), sha)
    writeFileSync(join(root, 'RELEASE_SHA'), 'f'.repeat(40))
    assert.throws(() => releaseSha(root), /release_sha_unknown/)
})

test('the checks stage never runs the full suite', t => {
    const dir = withTempDir('upgrade-', t)
    const npm = join(dir, 'npm.cjs')
    writeFileSync(npm, "require('fs').writeFileSync(__dirname + '/ran', '')")
    const r = runLocal(process.execPath, [resolve('scripts/rollout.ts'), 'checks'], { cwd: dir, env: { npm_execpath: npm } })
    assert.equal(r.status, 1)
    assert.match(r.stderr, /run_from_release_root/)
    assert.ok(!existsSync(join(dir, 'ran')))
})

test('rollout loads shared env directly or via the release link without overriding or logging', t => {
    const dir = withTempDir('rollout-env-', t)
    const root = join(dir, 'releases/abcdef1')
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

test('simulated loops require chain-only history and a current live peer at write and startup', t => {
    inTempDir(t, 'upgrade-')
    isolatedRollout(t)
    const gate = corridorFor('gate'), chain = 'src/core/amounts.ts'
    const stamp = (introduced?: string[], changed: string[] = []) => writeFileSync('REPLAY_HISTORY.json', JSON.stringify({ sha,
        corridors: { [primary.id]: [{ revision: corridorRevision(primary), commit: 'a'.repeat(40), changed, introduced }] } }))
    const simulate = () => advance(primary, 'loop', { ids: ['a','b'], simulated: true }, owner)
    const check = () => assertStage(primary, 'loop', owner)
    advance(primary, 'checks', { passed: true })
    advance(primary, 'contract', { depositVerified: true, balances: true, lot: '1', tick: '1', miss: { status: 400, code: '400100' } }, owner)
    writeFileSync('RELEASE_SHA', sha)
    stamp([chain])
    assert.equal(simulate(), false)
    assertStage(primary, 'contract', owner)
    isolatedRollout(t, gate)
    stamp([chain, 'src/cex/orders.ts'])
    assert.equal(simulate(), false)
    stamp([chain])
    assert.equal(simulate(), true)
    check()
    writeFileSync('RELEASE_SHA', 'b'.repeat(40))
    assert.throws(check, /rollout_required_loop/)
    writeFileSync('RELEASE_SHA', sha)
    stamp(undefined, [chain])
    assert.throws(check, /rollout_required_loop/)
    stamp(['src/cex/orders.ts'], [chain])
    assert.throws(check, /rollout_required_loop/)
    stamp([], [chain])
    check()
    unlinkSync('REPLAY_HISTORY.json')
    assert.throws(check, /rollout_required_loop/)
    for (const files of [[], ['docs/deploy.md'], [chain, 'src/cex/orders.ts'], [chain, 'src/cex/gate.ts']]) {
        stamp([], files)
        assert.throws(check, /rollout_required_loop/)
    }
    stamp([chain])
    advance(gate, 'checks', { passed: true })
    assert.throws(check, /rollout_required_loop/)
})
