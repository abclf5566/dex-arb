import { withTempDir } from './tempDir.ts'
import test from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { docPaths, docSizeLimits, fullLossWrites, productionDependencies, lintLedgerDir, scatteredCaps, staleDocs, venueImports , suiSignerSerialization } from '../scripts/maintenance-gates.ts'
import { lintLedger } from '../src/core/ledger.ts'
import { corridorsRetained, failureOutcomes, srcNetLines } from '../scripts/maintenance-gates.ts'

test('failure outcomes belong in outcome.ts and comparisons and CLI output are allowed', () => {
  const source = [
    "if (row.state === 'aborted') console.error(JSON.stringify({ state: 'aborted' }))",
    "record('aborted', { reason })",
    'action.record(\n  "manual_reconcile_required", info)',
    "ledger.appendTransition({\n  ...row, state: 'aborted'\n}, path)",
    "appendTransition({ 'state': 'manual_reconcile_required' as const } satisfies LedgerRecord, path)",
    "record(...outcomeRecord({ kind: 'aborted', info }, usd))",
    "// record('aborted')",
  ].join('\n')
  assert.deepEqual(failureOutcomes({ 'src/core/outcome.ts': source, 'tests/example.ts': source, 'src/sub/example.ts': source }),
    [2, 3, 5, 8].map(line => 'direct failure outcome: src/sub/example.ts:' + line))
})

function fixtureGit(root: string, t: import('node:test').TestContext) {
  for (const key of Object.keys(process.env)) {
    if (!key.startsWith('GIT_') && key !== 'ARB_CHECK_STAGED') continue
    const saved = process.env[key]
    delete process.env[key]
    t.after(() => { process.env[key] = saved })
  }
  const git = (...args: string[]) => execFileSync('git', ['-c', 'user.name=test', '-c', 'user.email=test@example.invalid',
    '-c', 'commit.gpgsign=false', '-c', 'core.hooksPath=/dev/null', ...args], { cwd: root, stdio: ['ignore', 'pipe', 'pipe'] })
  return git
}

function srcRepo(t: import('node:test').TestContext) {
  const root = withTempDir('src-lines-', t)
  const git = fixtureGit(root, t)
  git('init', '-q')
  mkdirSync(join(root, 'src/nested'), { recursive: true })
  const put = (file: string, lines: number) => writeFileSync(join(root, 'src', file), 'x\n'.repeat(lines))
  put('base.ts', 10)
  git('add', '.')
  git('commit', '-qm', 'base')
  git('update-ref', 'refs/remotes/origin/master', 'HEAD')
  return { root, git, put }
}

test('src net lines compares clean HEAD and committed growth against the merge-base', t => {
  const { root, git, put } = srcRepo(t)
  assert.deepEqual(srcNetLines(root), [])
  put('base.ts', 11)
  git('commit', '-qam', 'growth')
  assert.match(srcNetLines(root)[0], /\+1 since merge-base \w+ \(base 10, candidate 11\)/)
})

test('src net lines allows offsets across files and net deletions', t => {
  const { root, put } = srcRepo(t)
  put('base.ts', 8)
  put('nested/new.ts', 2)
  put('ignored.js', 20)
  assert.deepEqual(srcNetLines(root), [])
  put('base.ts', 3)
  assert.deepEqual(srcNetLines(root), [])
})

test('src net lines includes untracked files until the index is selected', t => {
  const { root, git } = srcRepo(t)
  const file = join(root, 'src/nested/new file.ts')
  writeFileSync(file, 'unterminated')
  assert.match(srcNetLines(root)[0], /\+1 /)
  assert.deepEqual(srcNetLines(root, { ARB_CHECK_STAGED: '1' }), [])
  git('add', '.')
  writeFileSync(file, '')
  assert.match(srcNetLines(root)[0], /\+1 /)
  assert.match(srcNetLines(root, { ARB_CHECK_STAGED: '1' })[0], /\+1 /)
  git('rm', '--cached', 'src/base.ts')
  assert.deepEqual(srcNetLines(root), [])
})

test('src net lines requires origin/master even with a supplied fallback', t => {
  const { root, git } = srcRepo(t)
  git('update-ref', '-d', 'refs/remotes/origin/master')
  assert.match(srcNetLines(root, { ARB_SRC_BASE_LINES: '10' })[0], /origin\/master.*git fetch origin master/)
  writeFileSync(join(root, '.git/arb-sanitized-copy'), '')
  assert.deepEqual(srcNetLines(root, { ARB_SRC_BASE_LINES: '10' }), [])
  assert.match(srcNetLines(root, {})[0], /ARB_SRC_BASE_LINES/)
})

test('src net lines requires a valid host baseline without Git metadata', t => {
  const root = withTempDir('src-copy-', t)
  mkdirSync(join(root, 'src'))
  writeFileSync(join(root, 'src/a.ts'), 'a\nb')
  assert.match(srcNetLines(root, {})[0], /ARB_SRC_BASE_LINES/)
  assert.match(srcNetLines(root, { ARB_SRC_BASE_LINES: '2.5' })[0], /ARB_SRC_BASE_LINES/)
  assert.deepEqual(srcNetLines(root, { ARB_SRC_BASE_LINES: '2' }), [])
  assert.match(srcNetLines(root, { ARB_SRC_BASE_LINES: '1' })[0], /\+1 /)
})

test('corridors retained requires all five files without Git and protects later additions against deletion', t => {
  const root = withTempDir('corridors-retained-', t)
  const dir = 'config/corridors/'
  mkdirSync(join(root, dir), { recursive: true })
  const files = ['kucoin', 'gate', 'bybit', 'bitget', 'mexc'].map(id => dir + id + '-sui.json')
  const put = (file: string) => writeFileSync(join(root, file), '{}')
  files.forEach(put)
  assert.deepEqual(corridorsRetained(root), [])
  for (const file of files) {
    rmSync(join(root, file))
    assert.deepEqual(corridorsRetained(root), ['missing corridor: ' + file])
    put(file)
  }
  const git = fixtureGit(root, t)
  const future = dir + 'future-sui.json'
  const missing = ['missing corridor: ' + future]
  put(future)
  git('init', '-q')
  git('add', '.')
  git('commit', '-qm', 'base')
  assert.deepEqual(corridorsRetained(root), [])
  rmSync(join(root, future))
  assert.deepEqual(corridorsRetained(root), missing)
  git('add', '-u')
  put(future)
  assert.deepEqual(corridorsRetained(root), missing)
  rmSync(join(root, future))
  git('commit', '-qm', 'deletion')
  assert.deepEqual(corridorsRetained(root), missing)
})

test('production scripts cannot reach devDependencies through runtime imports', () => {
  assert.deepEqual(productionDependencies({
    'scripts/reconcile.ts': "import './env.ts'",
    'scripts/env.ts': "export * from '../src/adapters/index.ts'",
    'src/adapters/index.ts': 'import(`../cex/${exchange}.ts`)',
    'src/cex/nested.ts': "import type { Node } from 'typescript'; export type { X } from 'knip'; import('oxc-parser')",
  }), ['src/cex/nested.ts imports devDependency oxc-parser'])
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
  assert.deepEqual(scatteredCaps({ 'src/core/corridors.ts': "const p = { 'x-sui': { legUsd: 2.5 } }" }), [])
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

test('doc paths check module names, explicit paths and local links in AGENTS and docs', t => {
  const root = withTempDir('doc-paths-', t)
  for (const dir of ['docs', 'src/core', 'src/execution/corridor']) mkdirSync(join(root, dir), { recursive: true })
  for (const name of ['src/core/engine.ts', 'src/execution/corridor/engine.ts', 'src/execution/corridor/coordinator.ts'])
    writeFileSync(join(root, name), '')
  writeFileSync(join(root, 'AGENTS.md'), 'coordinator.ts → src/execution/corridor/engine.ts')
  writeFileSync(join(root, 'docs/map.md'), '[engine](../src/core/engine.ts#start) `src/core/` /tmp/output.json')
  assert.deepEqual(docPaths(root), [])
  writeFileSync(join(root, 'AGENTS.md'), 'coordinator.ts → **removed.ts**.')
  writeFileSync(join(root, 'docs/map.md'), '`src/core/coordinator.ts`\n[missing](gone.md)\nengine.ts')
  assert.deepEqual(docPaths(root), [
    'AGENTS.md:1 missing path removed.ts',
    'docs/map.md:1 missing path src/core/coordinator.ts',
    'docs/map.md:2 missing path gone.md',
    'docs/map.md:3 ambiguous path engine.ts',
  ])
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
  const dir = withTempDir('ledger-lint-', t)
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
  const root = withTempDir('docs-', t)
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

test('suiSignerSerialization rejects unserialized signer calls outside allowed modules', () => {
  assert.deepEqual(suiSignerSerialization({ 'src/execution/corridor/suiSwapAdapter.ts': 'signer.signTransaction(tx)' }), [])
  assert.equal(suiSignerSerialization({ 'src/ops/bad.ts': 'await signer.signAndExecute(tx)' }).length, 1)
})
