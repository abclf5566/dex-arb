import assert from 'node:assert/strict'
import * as fs from 'node:fs'
import { dirname, join } from 'node:path'
import test, { type TestContext } from 'node:test'
import { lintLedger } from '../scripts/maintenance-gates.ts'
import { main } from '../scripts/reconcile.ts'
import { latestStates, loadRecords, openTrades, parseRecords, riskStats, type LedgerRecord } from '../src/core/ledger.ts'
import { buildDashboardStatus } from '../src/dashboard/exportStatus.ts'
import { readDashboardLedger } from '../src/dashboard/ledgerCache.ts'
import { withTempDir } from './tempDir.ts'

const corridorId = 'kucoin-sui'
const fixture = (name: string) => new URL('./fixtures/kucoin-t86-' + name + '.json', import.meta.url)
const archives: Record<string, LedgerRecord[]> = JSON.parse(fs.readFileSync(fixture('archives'), 'utf8'))
const lines = (...rows: unknown[]) => rows.map(r => JSON.stringify(r) + '\n').join('')
const totals = {
    manual: { count: 10, provisionalUsd: -499.38, realizedUsd: -44.777180 },
    settled: { count: 8, realizedUsd: 5.763379 }, totalRealizedUsd: -39.013801,
}

function setup(t: TestContext) {
    const dir = withTempDir('archive-import-', t)
    const input = join(dir, 'verified.json'), root = join(dir, 'verified', 'archives')
    fs.copyFileSync(fixture('input'), input)
    const data = JSON.parse(fs.readFileSync(input, 'utf8'))
    for (const [name, records] of Object.entries(archives)) {
        const file = join(root, name)
        fs.mkdirSync(dirname(file), { recursive: true })
        fs.writeFileSync(file, lines(...records))
    }
    const ledger = join(dir, 'ledger', corridorId + '-exec.jsonl')
    fs.mkdirSync(dirname(ledger))
    fs.writeFileSync(ledger, '', { mode: 0o640 })
    const args = ['--import-archive', input, '--corridor', corridorId, '--ledger', ledger]
    let output = ''
    t.mock.method(console, 'log', (json: string) => { output = json })
    const run = async (...extra: string[]) => {
        output = ''
        await main([...args, ...extra])
        return JSON.parse(output)
    }
    return { dir, root, ledger, input, data, run }
}

test('preview reports unique verified trades without writing or acquiring locks', async t => {
    const { dir, ledger, run } = setup(t)
    fs.writeFileSync(ledger + '.watch.lock', JSON.stringify({ pid: process.pid }))
    const snapshot = () => fs.readdirSync(dir, { recursive: true, encoding: 'utf8' }).map(name => {
        const file = join(dir, name), stat = fs.statSync(file)
        return [name, stat.ino, stat.mtimeMs, stat.isFile() && fs.readFileSync(file)]
    })
    const before = snapshot()
    const result = await run('--dry-run')
    assert.equal(result.status, 'preview')
    assert.equal(result.corridor, corridorId)
    assert.equal(result.ledger, ledger)
    assert.equal(result.appended, 18)
    assert.equal(result.skipped, 0)
    assert.equal(result.rows.length, 18)
    assert.ok(result.rows.every((r: { action: string }) => r.action === 'append'))
    assert.deepEqual(result.totals, totals)
    assert.deepEqual(result.declaredTotals, { trueManualCouponUsd: -44.777182 })
    assert.deepEqual(snapshot(), before)
    await assert.rejects(run(), /watch_daemon_already_running/)
    assert.deepEqual(snapshot(), before)
})

test('historical reconciliations preserve source values, evidence and assets across ledger and dashboard readers', async t => {
    const { ledger, data, run } = setup(t)
    const before = fs.statSync(ledger)
    const result = await run()
    assert.equal(result.status, 'written')
    assert.deepEqual(result.totals, totals)
    assert.deepEqual(result.declaredTotals, { trueManualCouponUsd: -44.777182 })
    // Compare in microdollars to avoid floating-point error at the two-microdollar boundary.
    assert.ok(Math.abs(result.totals.manual.realizedUsd * 1e6 - data.totals.trueManualCouponUsd * 1e6) <= 2)
    const stat = fs.statSync(ledger)
    assert.deepEqual([stat.mode, stat.uid, stat.gid], [before.mode, before.uid, before.gid])
    const pending = join(dirname(ledger), 'dashboard.pending')
    fs.unlinkSync(pending)
    const text = fs.readFileSync(ledger, 'utf8')
    assert.deepEqual(lintLedger(text, corridorId), [])
    const rows = parseRecords(text)
    assert.equal(rows.length, 18)
    assert.deepEqual(loadRecords(ledger), rows)
    assert.equal(rows.filter(r => r.assetId === null && r.assetIdMissing).length, 10)
    assert.equal(rows.filter(r => r.assetId).length, 8)
    const latest = latestStates(rows)
    assert.equal(latest.size, 18)
    for (const r of rows) {
        const audit = r.archiveImport!
        const history = archives[audit.sourceFile.replace(/^backups\//, '')].filter(a => !a.dryRun && a.tradeId === r.tradeId)
        const last = history.at(-1)!
        assert.deepEqual([r.at, r.usd, r.assetId, r.walletId], [last.at, last.usd, last.assetId ?? null, last.walletId])
        assert.deepEqual([r.state, r.outcome, r.dryRun, r.recordType, r.reason], ['settled', 'reconciled', false, 'archive_import', 'archive_import'])
        assert.equal(r.realizedBps, r.realizedUsd! / r.usd * 10000)
        assert.equal(audit.originalUsd, last.realizedUsd)
        assert.equal(audit.realizedUsd, r.realizedUsd)
    }
    for (const trade of data.manualTrades) {
        const audit = latest.get(trade.tradeId)!.archiveImport!
        assert.equal(audit.kind, 'manual')
        assert.equal(audit.realizedUsd, trade.trueUsdCoupon)
        assert.equal(audit.reason, 'Archived manual trade verified against on-chain and exchange records: ' + trade.reason)
        assert.deepEqual(audit.evidence.details, trade.evidence)
        assert.equal(audit.originalReason, trade.reason)
        assert.equal(audit.conclusion, trade.conclusion)
        assert.equal(audit.treatment, trade.treatment)
    }
    for (const trade of data.settledArchiveTrades) {
        const audit = latest.get(trade.tradeId)!.archiveImport!
        assert.equal(audit.kind, 'settled')
        assert.equal(audit.realizedUsd, trade.realizedUsd)
        assert.equal(audit.reason, 'Archived settled trade imported with its original settlement value')
        assert.ok(audit.evidence.txDigests.length && audit.evidence.orderIds.length)
        assert.ok(!audit.evidence.orderIds.includes('85.9'))
    }
    const [first, second] = data.manualTrades
    assert.deepEqual(latest.get(first.tradeId)!.archiveImport!.evidence, { txDigests: [], orderIds: [], details: first.evidence })
    const ids = latest.get(second.tradeId)!.archiveImport!.evidence
    assert.deepEqual(ids.txDigests, [second.evidence.swapDepositTx, second.evidence.replenishWithdrawal.tx])
    assert.deepEqual(ids.orderIds, [second.evidence.manualSell.orderId, second.evidence.replenishBuy.orderId])
    const cached = readDashboardLedger(dirname(ledger), ledger)
    const now = Date.parse('2027-01-02T00:00:00Z')
    for (const records of [[...latest.values()], cached]) {
        assert.equal(records.length, 18)
        assert.deepEqual(openTrades(records), [])
        assert.equal(Number(records.reduce((sum, r) => sum + r.realizedUsd!, 0).toFixed(6)), totals.totalRealizedUsd)
        assert.deepEqual(riskStats(records, now), { dailyPnl: 0, failures: 0 })
        const days = new Set(records.map(r => Math.floor((r.at + 28800000) / 86400000)))
        const historical = [...days].reduce((sum, day) => sum + riskStats(records, day * 86400000).dailyPnl, 0)
        assert.equal(Number(historical.toFixed(6)), totals.totalRealizedUsd)
    }
    const { operations } = buildDashboardStatus({ ledgers: [{ corridorId, rows: cached }], now })
    assert.equal(operations.totalRealizedUsd, totals.totalRealizedUsd)
    assert.equal(operations.dailyPnlUsd, 0)
    assert.equal(operations.settledCount, 18)
    assert.equal(operations.inFlightCount, 0)
    const rerun = await run()
    assert.equal(rerun.appended, 0)
    assert.equal(rerun.skipped, 18)
    assert.deepEqual(rerun.totals, totals)
    await assert.rejects(run('--reason', 'changed audit'), new RegExp(first.tradeId))
    assert.equal(fs.statSync(ledger).ino, stat.ino)
    assert.equal(fs.readFileSync(ledger, 'utf8'), text)
    assert.ok(!fs.existsSync(pending))
})

test('latest live native settlement skips once, conflicts reject the batch and original bytes survive', async t => {
    const { ledger, run, input, data } = setup(t)
    const trade = data.settledArchiveTrades.at(-1)
    const native = archives[trade.source].find(r => r.tradeId === trade.tradeId && r.state === 'settled')!
    const simulation = { ...native, dryRun: true, realizedUsd: 0 }
    const bad = lines({ ...native, realizedUsd: 0 }, simulation)
    fs.writeFileSync(ledger, bad)
    await assert.rejects(run(), new RegExp(native.tradeId))
    assert.equal(fs.readFileSync(ledger, 'utf8'), bad)
    const prefix = '  ' + lines(native, simulation)
    fs.writeFileSync(ledger, prefix)
    data.settledArchiveTrades.push(trade)
    fs.writeFileSync(input, JSON.stringify(data))
    const result = await run()
    assert.equal(result.appended, 17)
    assert.equal(result.skipped, 1)
    assert.equal(result.rows.at(-1).action, 'skip')
    assert.deepEqual(result.totals, totals)
    assert.ok(fs.readFileSync(ledger, 'utf8').startsWith(prefix))
    assert.equal(loadRecords(ledger).length, 19)
})

test('reject unsafe targets and release partially acquired locks', async t => {
    const { ledger, run, input } = setup(t)
    const lock = ledger + '.path2.lock'
    fs.mkdirSync(lock)
    await assert.rejects(run(), /concurrent_lock/)
    fs.rmdirSync(lock)
    for (const bytes of ['{}', '{}\n', 'not json\n', lines({ ...Object.values(archives)[0][0], corridorId: 'other' })]) {
        fs.writeFileSync(ledger, bytes)
        await assert.rejects(run(), /invalid ledger/)
        assert.equal(fs.readFileSync(ledger, 'utf8'), bytes)
    }
    fs.unlinkSync(ledger)
    await assert.rejects(run(), /ENOENT/)
    fs.symlinkSync(input, ledger)
    await assert.rejects(run(), /regular ledger/)
    fs.unlinkSync(ledger)
    assert.deepEqual(fs.readdirSync(dirname(ledger)), [])
})

test('reject mixed options, mismatched totals, invalid sources, invalid trades and contradictory duplicates', async t => {
    const { ledger, run, data, input, root } = setup(t)
    await assert.rejects(main(['--import-archive', input]), /corridor/)
    await assert.rejects(main(['--dry-run']), /invalid_reconcile/)
    await assert.rejects(run('--confirm'), /invalid_archive/)
    await assert.rejects(run('--reason', '   '), /empty/)
    const trade = data.manualTrades[0]
    for (const bad of [
        {}, { manualTrades: [], settledArchiveTrades: null }, { ...data, corridorId: 'wrong' },
        { ...data, totals: { ...data.totals, trueManualCouponUsd: 0 } },
        { manualTrades: [trade, { ...trade, trueUsdCoupon: 1 }] },
        ...[{ source: '../file' }, { source: input }, { assetId: 42 }, { provisionalUsd: 1 }, { evidence: '' }, { path: 2 }]
            .map(change => ({ manualTrades: [{ ...trade, ...change }] })),
    ]) {
        fs.writeFileSync(input, JSON.stringify(bad))
        await assert.rejects(run())
        assert.equal(fs.readFileSync(ledger, 'utf8'), '')
    }
    fs.writeFileSync(input, JSON.stringify({ manualTrades: [trade] }))
    const result = await run('--reason', '  verified  ', '--archive-dir', root)
    assert.equal(result.rows[0].archiveImport.reason, 'verified')
    const row = loadRecords(ledger)[0]
    for (const change of [{ recordType: undefined }, { assetIdMissing: false }]) {
        assert.ok(lintLedger(lines({ ...row, ...change })).some(err => err.includes('invalid assetId')))
    }
})
