import test from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { primary } from '../src/adapters/index.ts'
import { acceptChecks, assertStage, checkProof, releaseSha } from '../src/core/rollout.ts'

const sha = 'abcdef1' + '0'.repeat(33)
const ok = { config: () => true, credentials: () => true }

test('remote Stage 1 accepts only a matching proof with valid config and credentials', t => {
    const cwd = process.cwd(), dir = mkdtempSync(join(tmpdir(), 'upgrade-'))
    t.after(() => { process.chdir(cwd); rmSync(dir, { recursive: true, force: true }) })
    process.chdir(dir)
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
    const dir = mkdtempSync(join(tmpdir(), 'release-'))
    t.after(() => rmSync(dir, { recursive: true, force: true }))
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
    const dir = mkdtempSync(join(tmpdir(), 'upgrade-'))
    t.after(() => rmSync(dir, { recursive: true, force: true }))
    const npm = join(dir, 'npm.cjs')
    writeFileSync(npm, "require('fs').writeFileSync(__dirname + '/ran', '')")
    const r = spawnSync(process.execPath, [resolve('scripts/rollout.ts'), 'checks'], { cwd: dir, encoding: 'utf8', env: { npm_execpath: npm } })
    assert.equal(r.status, 1)
    assert.match(r.stderr, /run_from_release_root/)
    assert.ok(!existsSync(join(dir, 'ran')))
})
