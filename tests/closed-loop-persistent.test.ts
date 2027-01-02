import { runLocal } from './runLocal.ts'
import { makeTempDir, withTempDir } from './tempDir.ts'
import test from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { loopPolicy, legacyLoopLedger } from '../src/core/closedLoopCaps.ts'
import { assertIsolatedTestLedgerPath } from '../src/execution/corridor/closedLoopCapability.ts'
import { assertLoopClear, parseClosedLoopArgs } from '../src/cli/closedLoopTest.ts'
import { corridorFor } from '../src/adapters/index.ts'
import { loadRecords, type LedgerRecord } from '../src/core/ledger.ts'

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

test('unmigrated legacy closed-loop trades still block new tests until reconciled', t => {
    const dir = withTempDir('legacy-loop-', t)
    const c = corridorFor('kucoin')
    const current = join(dir, 'current.jsonl')
    const pending: LedgerRecord = { tradeId: 'cl1-ecd6553804ccc5a31e07', path: 1, symbol: 'CETUS', usd: 2,
        dryRun: false, at: 1, state: 'manual_reconcile_required' }
    const legacy = legacyLoopLedger(c.id)
    assert.throws(() => assertLoopClear(c, current, undefined, f => f === legacy ? [pending] : []),
        /closed_loop_legacy_ledger_migration_required/)
    writeFileSync(current, JSON.stringify(pending) + '\n')

    const cli = fileURLToPath(new URL('../scripts/reconcile.ts', import.meta.url))
    const args = [cli, '--trade-id', pending.tradeId, '--ledger', current, '--manual-realized-usd=-0.25', '--note', 'verified deposits']
    const reconcile = (argv: string[], cwd?: string) => {
        const result = runLocal(process.execPath, argv, { cwd })
        if (result.status !== 0) throw Error(result.stderr)
        return result.stdout
    }
    const preview = JSON.parse(reconcile(args))
    assert.equal(preview.status, 'preview')
    assert.equal(loadRecords(current).length, 1)
    const written = JSON.parse(reconcile([...args, '--confirm']))
    assert.equal(written.status, 'written')
    assert.equal(loadRecords(current)[1].realizedUsd, -0.25)
    reconcile([...args, '--confirm'])
    assert.equal(loadRecords(current).length, 2)
    assert.doesNotThrow(() => assertLoopClear(c, current, undefined, f => f === legacy ? [pending] : loadRecords(f)))

    const repo = join(dir, 'repo'), production = join(repo, 'ledger', 'kucoin-sui-exec.jsonl')
    mkdirSync(join(repo, 'ledger'), { recursive: true })
    writeFileSync(production, JSON.stringify(pending) + '\n')
    assert.throws(() => reconcile(
        [cli, '--trade-id', pending.tradeId, '--ledger', production, '--manual-realized-usd=0', '--note', 'x', '--confirm'],
        repo), /production_ledger_forbidden/)
    assert.equal(readFileSync(production, 'utf8'), JSON.stringify(pending) + '\n')
})
