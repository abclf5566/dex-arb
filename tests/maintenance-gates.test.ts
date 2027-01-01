import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { docSizeLimits, deadCode, fullLossWrites, lintLedger, lintLedgerDir, scatteredCaps, staleDocs, venueImports } from '../scripts/maintenance-gates.ts'

test('dead code gate flags unreachable files and unused exports', () => {
  const clean = {
    'scripts/main.ts': "import { a, type B } from '../src/a.ts'\nconst c = await import('../src/barrel.ts')",
    'src/a.ts': 'export const a = 1\nexport type B = number',
    'src/barrel.ts': "export * from './c.ts'",
    'src/c.ts': 'export function c() {}',
  }
  assert.deepEqual(deadCode(clean), [])
  assert.deepEqual(deadCode({ ...clean, 'src/orphan.ts': 'export const x = 1' }), ['dead file src/orphan.ts'])
  const extra = { ...clean, 'src/a.ts': clean['src/a.ts'] + '\nexport async function spare() {}' }
  assert.deepEqual(deadCode(extra), ['unused export src/a.ts#spare'])
  assert.deepEqual(deadCode(extra, [], ['src/a.ts#spare']), [])
  const partial = { 'scripts/main.ts': "import { a } from '../src/barrel.ts'", 'src/barrel.ts': "export * from './a.ts'", 'src/a.ts': 'export const a = 1, b = 2\nexport const d = 3' }
  assert.deepEqual(deadCode(partial), ['unused export src/a.ts#d'])
})

test('venue isolation gate blocks venue-specific imports in the shared engine', () => {
  const file = 'src/execution/corridor/flow.ts'
  assert.deepEqual(venueImports({ [file]: "import { x } from '../../cex/orders.ts'\nimport { bind } from '../../adapters/index.ts'" }), [])
  for (const venue of ['kucoin', 'gateApi', 'bybit', 'newvenue']) {
    const key = file + ' -> src/cex/' + venue + '.ts'
    const src = { [file]: "import type { X } from '../../cex/" + venue + ".ts'" }
    assert.deepEqual(venueImports(src), ['venue import ' + key])
    assert.deepEqual(venueImports(src, [key]), [])
  }
  assert.equal(venueImports({ 'src/core/x.ts': "await import('../cex/gate.ts')" }).length, 1)
})

test('caps gate flags thresholds outside the caps module', () => {
  assert.deepEqual(scatteredCaps({ 'src/core/closedLoopCaps.ts': "const p = { 'x-sui': { legUsd: 2.5 } }" }), [])
  for (const line of ['const cap = 2.5', 'const p = { legUsd: 6 }', 'if (totalUsd > 12) stop()', 'const MAX_LEG_USD = 5',
    "const p = { 'x-sui': 6 }", "const f = '/tmp/dex-arb-x-loop.jsonl'", 'loopPolicy(id); if (r.usd < 1) stop()'])
    assert.equal(scatteredCaps({ 'src/x.ts': line }).length, 1, line)
  assert.deepEqual(scatteredCaps({ 'src/x.ts': 'if (usd <= 0 || totalUsd > caps.totalUsd) stop()' }), [])
})

test('stale docs gate flags revision history and outdated status', () => {
  assert.deepEqual(staleDocs({ 'README.md': '三所實盤，提升 adapterRevision' }), [])
  for (const text of ['KuCoin revision 5', 'Bybit（第 1 關就緒）', '雙所實盤', '公開倉庫尚未建立'])
    assert.equal(staleDocs({ 'docs/x.md': text }).length, 1, text)
})

const row = { corridorId: 'x-sui', tradeId: 't1', path: 1, symbol: 'AAA', usd: 10, dryRun: false, at: 1, state: 'planned' }
const jsonl = (...rows: object[]) => rows.map(r => JSON.stringify({ ...row, ...r }) + '\n').join('')

test('ledger lint accepts a reconciled trade and rejects schema violations', () => {
  const ok = jsonl({}, { state: 'manual_reconcile_required', realizedUsd: -10 },
    { state: 'settled', realizedUsd: 0.1, disposition: 'manual_reconcile_liquidated', after: { sui: '1' } })
  assert.deepEqual(lintLedger(ok, 'x-sui'), [])
  assert.deepEqual(lintLedger(jsonl({ state: 'failed' }, { state: 'aborted' })), [])
  assert.match(lintLedger(jsonl({ state: 'aborted' }, { state: 'settled', realizedUsd: 1 }), 'x-sui')[0], /after terminal/)
  for (const [patch, field] of [[{ usd: '10' }, 'usd'], [{ path: 3 }, 'path'], [{ state: 'done' }, 'state'], [{ at: 'now' }, 'at'],
    [{ dryRun: undefined }, 'dryRun'], [{ realizedUsd: '1' }, 'realizedUsd'], [{ disposition: 'other' }, 'disposition'], [{ before: [] }, 'before']] as const)
    assert.deepEqual(lintLedger(jsonl(patch)), ['line 1: invalid ' + field])
  assert.match(lintLedger(jsonl({ state: 'settled' }))[0], /without realizedUsd/)
  assert.match(lintLedger('{oops}\n')[0], /invalid JSON/)
  assert.match(lintLedger(jsonl({}), 'y-sui')[0], /corridor mismatch/)
  assert.match(lintLedger(jsonl({}).trim())[0], /newline/)
})

test('ledger lint skips a missing directory and checks only exec ledgers', t => {
  const dir = mkdtempSync(join(tmpdir(), 'ledger-lint-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  assert.deepEqual(lintLedgerDir(join(dir, 'absent')), [])
  writeFileSync(join(dir, 'other.jsonl'), 'garbage')
  assert.deepEqual(lintLedgerDir(dir), [])
  writeFileSync(join(dir, 'x-sui-exec.jsonl'), jsonl({ usd: -1 }))
  assert.deepEqual(lintLedgerDir(dir), ['x-sui-exec.jsonl line 1: invalid usd'])
})

test('loss gate forbids booking the full principal as a loss', () => {
  for (const line of ['let loss=-r.usd', 'return record("failed", { realizedUsd: -usd })', 'const x = 0 - c.usd', 'loss = -1 * usd'])
    assert.equal(fullLossWrites({ 'src/x.ts': line }).length, 1, line)
  assert.deepEqual(fullLossWrites({ 'src/x.ts': 'const realizedUsd = proceeds - c.usd\n// loss = -usd' }), [])
})

test('doc size limits count bytes for AGENTS and direct Markdown children', t => {
  const root = mkdtempSync(join(tmpdir(), 'docs-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  mkdirSync(join(root, 'docs/nested'), { recursive: true })
  for (const file of ['docs/nested/test.md', 'docs/test.txt'])
    writeFileSync(join(root, file), 'x'.repeat(8193))
  writeFileSync(join(root, 'AGENTS.md'), '')
  for (const [file, limit] of [['docs/new.md', 8192], ['AGENTS.md', 5120]] as const) {
    const content = '文' + 'x'.repeat(limit - 3)
    writeFileSync(join(root, file), content)
    assert.deepEqual(docSizeLimits(root), [])
    writeFileSync(join(root, file), content + 'x')
    assert.deepEqual(docSizeLimits(root), [file + ' is ' + (limit + 1) + ' bytes (limit ' + limit + ' bytes)'])
    writeFileSync(join(root, file), content)
  }
})
