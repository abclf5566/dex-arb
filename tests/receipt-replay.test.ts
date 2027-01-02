import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { test, type TestContext } from 'node:test'
import { credentialEnv } from '../src/cex/registry.ts'
import { loopPolicy } from '../src/core/closedLoopCaps.ts'
import { primary, type Corridor } from '../src/core/corridors.ts'
import type { LedgerRecord } from '../src/core/ledger.ts'
import { replayHistory } from '../src/core/replayHistory.ts'
import { replayRebindCorridor } from '../src/core/receiptReplay.ts'
import { assertStage, corridorRevision } from '../src/core/rollout.ts'
import { readTxReceipt, type TxReceipt } from '../src/execution/corridor/suiChecks.ts'
import { SUI_TOKEN } from '../src/strategies/kucoin-sui-arb/tokens.ts'

const c: Corridor = { ...primary,
    id: 'kucoin-sui', exchange: 'kucoin', chain: 'sui', account: 'test', wallet: 'test', adapterRevision: 3,
    allocationBps: 10000, nativeFloorRaw: '1', refillBelowRaw: '2'
}
const failed = JSON.parse(readFileSync(new URL('./fixtures/lofi-path2-failed-swap.json', import.meta.url), 'utf8'))
const owner = failed.data.transaction.sender.address as string
const recipient = '0x' + 'a'.repeat(64)
const assetId = '0xf22da9a24ad027cccb5f2d496cbe91de953d363513db08a3a734d361c7c17503::LOFI::LOFI'
const sui = SUI_TOKEN.coinType
const now = 1_800_000_000_000
const digests = { path1: ['A'.repeat(43), 'B'.repeat(44)], path2: [failed.data.transaction.digest as string, 'D'.repeat(44)] }
const sourceTradeIds = ['trade-1', 'trade-2']
const change = (coinType: string, amount: bigint, address = owner) => ({ coinType, amount, owner: address })
const success = (gasMist: bigint, ...balanceChanges: TxReceipt['balanceChanges']): TxReceipt => ({ status: 'SUCCESS', gasMist, balanceChanges })

function fixture(t: TestContext) {
    const root = mkdtempSync(join(tmpdir(), 'receipt-replay-'))
    const ledgerDir = join(root, 'ledger'), rolloutDir = join(ledgerDir, 'rollout')
    const file = join(rolloutDir, c.id + '.json')
    const key = credentialEnv(c.exchange).key
    const priorKey = process.env[key], priorDir = process.env.CLOSED_LOOP_LEDGER_DIR
    process.env[key] = 'test-only'
    process.env.CLOSED_LOOP_LEDGER_DIR = join(ledgerDir, 'closed-loop')
    t.after(() => {
        if (priorKey === undefined) delete process.env[key]
        else process.env[key] = priorKey
        if (priorDir === undefined) delete process.env.CLOSED_LOOP_LEDGER_DIR
        else process.env.CLOSED_LOOP_LEDGER_DIR = priorDir
        rmSync(root, { recursive: true, force: true })
    })
    mkdirSync(join(root, 'config/corridors'), { recursive: true })
    const map = 'config/tx-affecting-files.json'
    writeFileSync(join(root, map), readFileSync(new URL('../' + map, import.meta.url)))
    const event = (path: 1 | 2, state: LedgerRecord['state'], reference: string, knownMovements: Record<string, string>): LedgerRecord => ({
        path, state, reference, knownMovements, assetId, tradeId: sourceTradeIds[path - 1], corridorId: c.id,
        dryRun: false, symbol: 'LOFI', usd: 2, at: now - 1000
    })
    const p1 = [
        event(1, 'sui_swap_confirmed', digests.path1[0], { soldRaw: '2200000000', suiReceivedRaw: '500000000' }),
        event(1, 'sui_deposit_submitted', digests.path1[1], { suiTransferredRaw: '500000000' }),
        event(1, 'settled', 'sell-1', {})
    ]
    const p2 = [
        event(2, 'sui_swap_confirmed', digests.path2[0], {
            spentSuiMist: '510000000', receivedRaw: '2300000000', depositAddress: recipient, swapGasMist: '3000000', path2Flow: 'split'
        }),
        event(2, 'sui_deposit_submitted', digests.path2[1] + ':0', {}),
        event(2, 'settled', 'withdraw-2', { gasPaidMist: '2900000' })
    ]
    const receipts = new Map([
        [digests.path1[0], success(2000000n, change(assetId, -2200000000n), change(sui, 498000000n))],
        [digests.path1[1], success(100000n, change(sui, -500100000n), change(sui, 500000000n, recipient))],
        [digests.path2[0], success(3000000n, change(sui, -513000000n), change(assetId, 2300000000n))],
        [digests.path2[1], success(-100000n, change(sui, 100000n), change(assetId, -2300000000n), change(assetId, 2300000000n, recipient))]
    ])
    const options = {
        root, ledgerDir, rolloutDir, owner, now, fromRef: 'base', changedFilesSince: () => ['src/cex/gate.ts'],
        readTx: async (digest: string) => receipts.get(digest) ?? null
    }
    function write(path: string, rows: LedgerRecord[]) {
        mkdirSync(dirname(path), { recursive: true })
        writeFileSync(path, rows.map(row => JSON.stringify(row)).join('\n') + '\n')
    }
    function run(overrides: Parameters<typeof replayRebindCorridor>[1] = {}) {
        write(join(ledgerDir, c.id + '-exec.jsonl'), p1)
        write(loopPolicy(c.id, ledgerDir).ledger, p2)
        return replayRebindCorridor(c, { ...options, ...overrides })
    }
    return { root, file, run, p1, p2, receipts }
}

test('both split paths rebind an owner-bound loop receipt with exact replay evidence', async t => {
    const { root, file, run } = fixture(t)
    const result = await run()
    assert.deepEqual(result, { ok: true, corridor: c.id, adapterRevision: c.adapterRevision, sourceTradeIds, digests, fromRef: 'base' })
    const receipt = JSON.parse(readFileSync(file, 'utf8'))
    assert.deepEqual(receipt.evidence, { ids: sourceTradeIds, rebound_by_replay: true, sourceTradeIds, digests, fromRef: 'base' })
    assert.equal(statSync(file).mode & 0o777, 0o600)
    const cwd = process.cwd()
    try {
        process.chdir(root)
        assertStage(c, 'loop', owner)
        assert.throws(() => assertStage(c, 'loop', recipient), /rollout_required_loop/)
    } finally { process.chdir(cwd) }
})

test('one extra MIST of output or one less MIST spent fails exact matching', async t => {
    const { file, run, receipts } = fixture(t)
    const output = receipts.get(digests.path1[0])!.balanceChanges[1]
    output.amount++
    assert.deepEqual(await run(), { ok: false, corridor: c.id, reason: 'swap_amount_mismatch' })
    assert.ok(!existsSync(file))
    output.amount--
    receipts.get(digests.path2[0])!.balanceChanges[0].amount++
    assert.deepEqual(await run(), { ok: false, corridor: c.id, reason: 'swap_amount_mismatch' })
    assert.ok(!existsSync(file))
})

test('stale and future settlements fail before replay', async t => {
    const { file, run, p2 } = fixture(t)
    for (const at of [now - 7 * 86_400_000 - 1, now + 1]) {
        p2[2].at = at
        assert.deepEqual(await run(), { ok: false, corridor: c.id, reason: 'path2_older_than_7d' })
        assert.ok(!existsSync(file))
    }
})

test('only the final live event of a non-reconciled trade can qualify', async t => {
    const { file, run, p1 } = fixture(t)
    const settled = p1[2]
    p1.push(
        { ...settled, state: 'manual_reconcile_required' },
        { ...settled, tradeId: 'reconciled', outcome: 'reconciled' },
        { ...settled, tradeId: 'dry', dryRun: true },
        { ...settled, tradeId: 'other', corridorId: 'gate-sui' }
    )
    assert.deepEqual(await run(), { ok: false, corridor: c.id, reason: 'missing_settled_path1' })
    assert.ok(!existsSync(file))
})

test('Path 2 requires the recorded deposit recipient and combined signed gas', async t => {
    const { file, run, p2 } = fixture(t)
    const swap = p2[0].knownMovements!
    swap.depositAddress = '0xbb'
    assert.equal((await run()).ok, false)
    assert.ok(!existsSync(file))
    swap.depositAddress = recipient
    p2[2].knownMovements!.gasPaidMist = '2900001'
    assert.deepEqual(await run(), { ok: false, corridor: c.id, reason: 'total_gas_mismatch' })
    assert.ok(!existsSync(file))
})

test('failed LOFI swap cannot authorize a rebind', async t => {
    const { file, run, receipts } = fixture(t)
    t.mock.method(globalThis, 'fetch', async () => Response.json(failed))
    receipts.set(digests.path2[0], (await readTxReceipt(digests.path2[0], true))!)
    assert.deepEqual(await run(), { ok: false, corridor: c.id, reason: 'invalid_tx_receipt:' + digests.path2[0] })
    assert.ok(!existsSync(file))
})

test('only shared or matching venue changes block replay before any receipt lookup', async t => {
    const { file, run } = fixture(t)
    const changed = ['src/core/amounts.ts', 'src/cex/kucoin.ts']
    const result = await run({ changedFilesSince: () => ['src/cex/gate.ts', ...changed], readTx: async () => assert.fail('unexpected lookup') })
    assert.deepEqual(result, { ok: false, corridor: c.id, reason: 'tx_affecting_diff:' + changed.join(',') })
    assert.ok(!existsSync(file))
})

test('Git resolves the previous receipt revision and a refusal preserves the original', async t => {
    const { root, file, run, p1 } = fixture(t)
    const options = { fromRef: undefined, changedFilesSince: undefined }
    assert.deepEqual(await run(options), { ok: false, corridor: c.id, reason: 'cannot_resolve_receipt_revision' })
    const git = (...args: string[]) => execFileSync('git', ['-c', 'user.name=test', '-c', 'user.email=test@localhost', ...args],
        { cwd: root, encoding: 'utf8', stdio: ['ignore', 'pipe', 'inherit'] }).trim()
    const profile = join(root, 'config/corridors', c.id + '.json')
    const previous = { ...c, adapterRevision: 2 }
    git('init', '-q')
    writeFileSync(profile, JSON.stringify(previous))
    git('add', 'config')
    git('commit', '-qm', 'previous')
    const fromRef = git('rev-parse', 'HEAD')
    writeFileSync(profile, JSON.stringify(c))
    git('commit', '-qam', 'verification')
    mkdirSync(dirname(file), { recursive: true })
    const original = JSON.stringify({ revision: corridorRevision(previous) })
    writeFileSync(file, original)
    p1[0].knownMovements = { suiReceivedRaw: '500000000' }
    const error = await run({ ...options, readTx: async () => { throw Error('offline') } })
    assert.deepEqual(error, { ok: false, corridor: c.id, reason: 'offline' })
    assert.equal(readFileSync(file, 'utf8'), original)
    const result = await run(options)
    assert.ok(result.ok)
    assert.equal(result.fromRef, fromRef)
})

test('archived replay resolves the historical revision and enforces its exact diff without git', async t => {
    const { root, file, run } = fixture(t)
    const options = { fromRef: undefined, changedFilesSince: undefined }
    const git = (...args: string[]) => execFileSync('git', ['-c', 'user.name=test', '-c', 'user.email=test@localhost', ...args],
        { cwd: root, encoding: 'utf8', stdio: ['ignore', 'pipe', 'inherit'] }).trim()
    const profile = join(root, 'config/corridors', c.id + '.json')
    const previous = { ...c, adapterRevision: 2 }
    git('init', '-q')
    writeFileSync(profile, JSON.stringify(previous))
    git('add', 'config')
    git('commit', '-qm', 'previous')
    const fromRef = git('rev-parse', 'HEAD')
    writeFileSync(profile, JSON.stringify(c))
    git('commit', '-qam', 'verification')
    const history = replayHistory(root)
    const clean = history.stamp(git('rev-parse', 'HEAD'))
    assert.deepEqual(clean.corridors[c.id][0].introduced, ['config/corridors/' + c.id + '.json'])
    assert.deepEqual(clean.corridors[c.id][1].introduced, git('ls-tree', '-r', '--name-only', fromRef).split('\n'))
    mkdirSync(join(root, 'src/core'), { recursive: true })
    writeFileSync(join(root, 'src/core/amounts.ts'), 'change')
    git('add', 'src')
    git('commit', '-qm', 'amount change')
    const blocked = history.stamp(git('rev-parse', 'HEAD'))
    rmSync(join(root, '.git'), { recursive: true })
    mkdirSync(dirname(file), { recursive: true })
    writeFileSync(file, JSON.stringify({ revision: corridorRevision(previous) }))
    writeFileSync(join(root, 'RELEASE_SHA'), blocked.sha)
    writeFileSync(join(root, 'REPLAY_HISTORY.json'), JSON.stringify(blocked))
    assert.equal((await run(options)).reason, 'tx_affecting_diff:src/core/amounts.ts')
    writeFileSync(join(root, 'REPLAY_HISTORY.json'), JSON.stringify(clean))
    assert.equal((await run(options)).reason, 'cannot_resolve_receipt_revision')
    writeFileSync(join(root, 'RELEASE_SHA'), clean.sha)
    const result = await run(options)
    assert.ok(result.ok)
    assert.equal(result.fromRef, fromRef)
})
