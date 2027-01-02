import { makeTempDir, withTempDir } from './tempDir.ts'
import test from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { loopPolicy } from '../src/core/corridors.ts'
import { assertIsolatedTestLedgerPath } from '../src/execution/corridor/closedLoopCapability.ts'
import { assertLoopClear, parseClosedLoopArgs } from '../src/cli/closedLoopTest.ts'
import { corridorFor } from '../src/adapters/index.ts'

const root = fileURLToPath(new URL('..', import.meta.url))

test('closed-loop defaults persist under the shared ledger and support environment and CLI overrides', t => {
    const dir = makeTempDir('persistent-loop-')
    const previous = process.env.CLOSED_LOOP_LEDGER_DIR
    delete process.env.CLOSED_LOOP_LEDGER_DIR
    t.after(() => {
        if (previous === undefined) delete process.env.CLOSED_LOOP_LEDGER_DIR
        else process.env.CLOSED_LOOP_LEDGER_DIR = previous
        rmSync(dir, { recursive: true, force: true })
    })
    const shared = join(dir, 'shared')
    mkdirSync(shared)
    const repo = join(dir, 'repo')
    mkdirSync(repo)
    symlinkSync(shared, join(repo, 'ledger'))
    for (const venue of ['kucoin', 'gate', 'bybit', 'bitget']) {
        const expected = join(root, 'ledger', 'closed-loop', venue + '.jsonl')
        assert.equal(parseClosedLoopArgs(['--venue', venue, '--proxy', 'direct']).ledgerPath, expected)
        assert.doesNotThrow(() => assertIsolatedTestLedgerPath(expected))
        assert.doesNotThrow(() => assertIsolatedTestLedgerPath(join(repo, 'ledger', 'closed-loop', venue + '.jsonl'), repo))
        assert.doesNotThrow(() => assertIsolatedTestLedgerPath(join(shared, 'closed-loop', venue + '.jsonl'), repo))
        assert.throws(() => assertIsolatedTestLedgerPath(join(shared, venue + '-sui-exec.jsonl'), repo), /production_ledger_forbidden/)
    }
    assert.throws(() => assertIsolatedTestLedgerPath(join(shared, 'closed-loop', 'nested', 'a.jsonl'), repo), /production_ledger_forbidden/)
    assert.throws(() => assertIsolatedTestLedgerPath(join(shared, 'rollout', 'a.jsonl'), repo), /production_ledger_forbidden/)

    process.env.CLOSED_LOOP_LEDGER_DIR = join(dir, 'override')
    assert.equal(loopPolicy('gate-sui').ledger, join(dir, 'override', 'gate.jsonl'))
    assert.equal(parseClosedLoopArgs(['--venue', 'gate', '--proxy', 'direct']).ledgerPath, join(dir, 'override', 'gate.jsonl'))
    const custom = join(dir, 'custom.jsonl')
    assert.equal(parseClosedLoopArgs(['--venue', 'gate', '--ledger', custom, '--proxy', 'direct']).ledgerPath, custom)
    process.env.CLOSED_LOOP_LEDGER_DIR = 'relative'
    assert.throws(() => loopPolicy('gate-sui'), /invalid_closed_loop_ledger_dir/)
    delete process.env.CLOSED_LOOP_LEDGER_DIR

    execFileSync('git', ['check-ignore', '-q', 'ledger/closed-loop/kucoin.jsonl'], { cwd: root, stdio: 'ignore' })
})

test('current closed-loop trades still block new tests until reconciled', t => {
    const dir = withTempDir('legacy-loop-', t)
    const current = join(dir, 'current.jsonl')
    const id = 'cl1-ecd6553804ccc5a31e07'
    writeFileSync(current, JSON.stringify({ tradeId: id, path: 1, symbol: 'CETUS', usd: 2, dryRun: false, state: 'manual_reconcile_required', at: 1, corridorId: 'kucoin-sui' }) + '\n')
    assert.throws(() => assertLoopClear(corridorFor('kucoin'), current, dir), /unresolved_loop/)
    writeFileSync(current, JSON.stringify({ tradeId: id, path: 1, symbol: 'CETUS', usd: 2, dryRun: false, state: 'settled', at: 2, corridorId: 'kucoin-sui' }) + '\n', { flag: 'a' })
    assert.doesNotThrow(() => assertLoopClear(corridorFor('kucoin'), current, dir))
})
