import test from 'node:test'
import assert from 'node:assert/strict'
import fs, { existsSync, mkdtempSync, rmSync } from 'node:fs'
import { syncBuiltinESMExports } from 'node:module'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { runCli } from '../scripts/exec-kucoin-sui.ts'
import { appendTransition, type LedgerRecord } from '../src/core/ledger.ts'
import { corridors, ledgerFor } from '../src/core/corridors.ts'
import { acquire } from '../src/core/watchLock.ts'
import { deep } from './closedLoopFixture.ts'
import type { WatchDeps } from '../src/execution/corridor/watchTypes.ts'
import type { Dependencies } from '../src/execution/corridor/engine.ts'
import type { Path1Request, Path2Result } from '../src/execution/corridor/types.ts'

test('production CLI resumes a split Path 2 only with live confirmation and stopped watchers', async t => {
    const dir = mkdtempSync(join(tmpdir(), 'production-resume-'))
    const cwd = process.cwd()
    process.chdir(dir)
    t.after(() => { process.chdir(cwd); rmSync(dir, { recursive: true, force: true }) })
    const wallets = [
        { walletId: 'sui-test-01', chain: 'sui', enabled: true, publicAddress: '0x' + 'ab'.repeat(32) },
        { walletId: 'sui-mexc-01', chain: 'sui', enabled: true, publicAddress: '0x' + 'cd'.repeat(32) }
    ]
    const read = fs.readFileSync
    const mock = t.mock.method(fs, 'readFileSync', (path: unknown, ...args: unknown[]) =>
        path instanceof URL && path.pathname.split('/').at(-1) === 'wallets.json'
            ? JSON.stringify({ wallets }) : Reflect.apply(read, fs, [path, ...args]))
    syncBuiltinESMExports()
    t.after(() => { mock.mock.restore(); syncBuiltinESMExports() })
    const warnings: string[] = []
    t.mock.method(console, 'error', (line: unknown) => { warnings.push(String(line)) })
    const calls: string[] = []
    for (const c of corridors) {
        const row: LedgerRecord = { tradeId: 'trade-2', path: 2, symbol: 'DEEP', usd: 2, dryRun: false, at: Date.now(),
            corridorId: c.id, assetId: deep.coinType, state: 'sui_swap_settled', knownMovements: { path2Flow: 'split' } }
        appendTransition(row, ledgerFor(c))
        appendTransition({ ...row, state: 'deposit_transfer_failed' }, ledgerFor(c))
    }
    const deps = {
        loadPolicy: () => ({ enabled: true }),
        discoverTargets: async () => [deep],
        executePath2: async (request: Path1Request, options?: Dependencies) => {
            assert.equal(options?.resumeDeposit, true)
            assert.equal(request.dryRun, false)
            assert.equal(request.target?.coinType, deep.coinType)
            calls.push(options?.corridor?.id + ':' + request.tradeId)
            return { state: 'settled' } as Path2Result
        },
    } as unknown as WatchDeps
    const args = ['--resume-trade-id', 'trade-2', '--proxy', 'direct']
    await assert.rejects(runCli(args, deps), /invalid_resume/)
    await assert.rejects(runCli([...args, '--live'], deps), /confirmation_required/)
    for (const c of corridors) {
        await runCli([...args, '--venue', c.exchange, '--live', '--confirm-live', '--atomic-deposit-ptb'], deps)
        assert.equal(existsSync(ledgerFor(c) + '.watch.lock'), false)
    }
    assert.deepEqual(calls, corridors.map(c => c.id + ':trade-2'))
    assert.equal(warnings.filter(w => w.includes('deprecated_option_ignored')).length, 1)

    const held = acquire(ledgerFor(corridors.at(-1)!) + '.watch.lock')
    try {
        await assert.rejects(runCli([...args, '--live', '--confirm-live'], deps), /watch_daemon_already_running/)
    } finally { held.release() }
    assert.equal(corridors.some(c => existsSync(ledgerFor(c) + '.watch.lock')), false)
    await assert.rejects(runCli(['--resume-trade-id', 'missing', '--proxy', 'direct', '--live', '--confirm-live'], deps),
        /resume_state_mismatch/)
    assert.equal(calls.length, corridors.length)
})
