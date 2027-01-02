import test from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { withTempDir } from './tempDir.ts'
import { enqueueClosedLoopRequest } from '../src/cli/closedLoopTest.ts'
import { corridorFor } from '../src/adapters/index.ts'
import { appendTransition, loopRequestsDir } from '../src/core/ledger.ts'
import { corridorRevision, recordCanarySettlement } from '../src/core/rollout.ts'
import { notifyDiscord } from '../src/ops/assetWatchdog.ts'

test('enqueueClosedLoopRequest writes a validated request file inside loop-requests', t => {
    const dir = withTempDir('in-watch-loop', t)
    const ledgerDir = join(dir, 'ledger')
    const out = enqueueClosedLoopRequest(['--venue', 'gate', '--mode', 'path1', '--symbol', 'CETUS', '--usd', '5', '--execute'], ledgerDir)
    assert.equal(out.queued, true)
    assert.equal(out.corridorId, 'gate-sui')
    assert.ok(out.requestFile.startsWith(loopRequestsDir(ledgerDir)))
    assert.equal(existsSync(out.requestFile), true)
    const saved = JSON.parse(readFileSync(out.requestFile, 'utf8'))
    assert.equal(saved.corridorId, 'gate-sui')
    assert.ok(Array.isArray(saved.argv))
})

test('recordCanarySettlement promotes when whichever settles first fills Path 1 and Path 2 across ledgers', t => {
    const dir = withTempDir('in-watch-loop', t)
    const c = corridorFor('gate')
    const prodLedger = join(dir, 'gate-sui-exec.jsonl')
    const loopLedger = join(dir, 'closed-loop', 'gate.jsonl')
    const rolloutDir = join(dir, 'rollout')
    const rev = corridorRevision(c)
    appendTransition({ tradeId: 'canary-p1', path: 1, symbol: 'CETUS', usd: 5, dryRun: false, state: 'planned', at: 1, corridorId: c.id, corridorRevision: rev }, prodLedger)
    appendTransition({ tradeId: 'cl2-p2', path: 2, symbol: 'DEEP', usd: 5, dryRun: false, state: 'planned', at: 2, corridorId: c.id, corridorRevision: rev }, loopLedger)
    assert.equal(recordCanarySettlement(c, 1, 'canary-p1', '0x' + '1'.repeat(64), rolloutDir, [prodLedger, loopLedger]), false)
    assert.equal(recordCanarySettlement(c, 2, 'cl2-p2', '0x' + '1'.repeat(64), rolloutDir, [prodLedger, loopLedger]), true)
})

test('notifyDiscord logs discord_webhook_sent on success without leaking URL', async t => {
    const logs: string[] = []
    const orig = process.stdout.write.bind(process.stdout)
    t.mock.method(process.stdout, 'write', (chunk: string) => { logs.push(String(chunk)); return true })
    notifyDiscord(
        { event: 'reconcile_drift', corridorId: 'all', at: 1, diffUsd: 2.5 },
        {
            env: { DISCORD_WEBHOOK_URL: 'https://example.invalid/hook/secret-token' },
            cooldowns: new Map(),
            fetchImpl: async () => new Response('ok', { status: 200 }),
        },
    )
    await new Promise(r => setTimeout(r, 20))
    orig('')
    assert.ok(logs.some(l => l.includes('"discord_webhook_sent"') && !l.includes('secret-token')))
})
