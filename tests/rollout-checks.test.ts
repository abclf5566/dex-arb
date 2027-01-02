import { inTempDir, withTempDir } from './tempDir.ts'
import test from 'node:test'
import assert from 'node:assert/strict'
import { runLocal } from './runLocal.ts'
import { existsSync, mkdirSync, readFileSync, symlinkSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { primary } from '../src/adapters/index.ts'
import { acceptChecks, assertStage, checkProof, releaseSha } from '../src/core/rollout.ts'

const sha = 'abcdef1' + '0'.repeat(33)
const ok = { config: () => true, credentials: () => true }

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
