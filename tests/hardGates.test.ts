import { withTempDir } from './tempDir.ts'
import test from 'node:test'
import assert from 'node:assert/strict'
import { hygiene, scanTextForSecrets, typescriptOnly, docsAndRoadmapSync, docsGate, moduleSizeAndReadability, archiveBoundary, liveConfigIndependentTests } from '../scripts/verify-hard-gates.ts'

const hex = '0x' + 'a'.repeat(64)
for (const [rule, sample] of [
  ['sui-key', 'suipriv' + 'key1abc'],
  ['api-key', 'sk-' + 'proj-abc'],
  ['api-key', 'sk-' + 'live-abc'],
  ['console', 'console.' + 'log(privateKey)'],
  ['console', 'console.' + 'error(format(seed))'],
  ['raw-key', '"wallet_private_key": "' + hex + '"'],
  ['mnemonic', '"' + Array(12).fill('word').join(' ') + '"'],
  ['mnemonic', '"' + Array(24).fill('word').join(' ') + '"'],
].entries()) {
  const [kind, input] = sample
  test('redacted finding ' + rule + ' ' + kind, () => {
    assert.deepEqual(scanTextForSecrets('\n' + input, 'file'), [{ file: 'file', line: 2, rule: kind }])
  })
}

test('public addresses and safe logs', () => {
  for (const input of ['"publicAddress": "' + hex + '"', 'console.log(redacted)', 'console.log("secret removed")'])
    assert.deepEqual(scanTextForSecrets(input, 'file'), [])
})

import { mkdirSync, rmSync, writeFileSync, readFileSync } from 'node:fs'
import { join, dirname } from 'node:path'

test('TypeScript-only gate rejects .mjs in src, tests and scripts', async t => {
  const root = withTempDir('typescript-', t)
  const dirs = ['src', 'tests', 'scripts']
  for (const dir of dirs) mkdirSync(join(root, dir))
  assert.equal(await typescriptOnly(root), true)
  for (const dir of dirs) {
    const file = join(root, dir, 'legacy.mjs')
    writeFileSync(file, '')
    assert.equal(await typescriptOnly(root), false)
    rmSync(file)
  }
})

import { docsChangeSync } from '../scripts/maintenance-gates.ts'

function fixture(t: import('node:test').TestContext) {
  const root = withTempDir('gate-', t)
  for (const dir of ['src/sub', 'scripts', 'tests', 'config', 'docs']) mkdirSync(join(root, dir), { recursive: true })
  return { root, put: (path: string, data: string) => writeFileSync(join(root, path), data) }
}

import { execFileSync } from 'node:child_process'

test('documentation and roadmap must be present and current', t => {
  const { root, put } = fixture(t)
  assert.equal(docsAndRoadmapSync(root), false)
  for (const doc of ['AGENTS.md', 'docs/adding-a-cex.md', 'docs/execution-lifecycle.md', 'docs/incident-playbook.md', 'docs/deploy.md']) put(doc, 'guide')
  for (const [case0, case1] of [['docs/REVIEW_CHECKLIST.md', 'review'], ['config/roadmap.json', '{}'], ['README.md', 'current']] as const) put(case0, case1)
  assert.ok(docsAndRoadmapSync(root))
  for (const bad of ['old.MJS', 'Dry-run  Only']) {
    put('README.md', bad)
    assert.equal(docsAndRoadmapSync(root), false)
  }
  for (const [case0, case1] of [['README.md', 'current'], ['docs/execution-lifecycle.md', '  ']] as const) put(case0, case1)
  assert.equal(docsAndRoadmapSync(root), false)
  put('docs/execution-lifecycle.md', 'guide')
  for (const bad of ['{', 'null', '[]']) {
    put('config/roadmap.json', bad)
    assert.equal(docsAndRoadmapSync(root), false)
  }
})

const requiredDocs = ['AGENTS.md', 'docs/adding-a-cex.md', 'docs/execution-lifecycle.md', 'docs/incident-playbook.md',
  'docs/deploy.md', 'docs/REVIEW_CHECKLIST.md']

function syncedRepo(t: import('node:test').TestContext) {
  const f = fixture(t)
  // Pre-commit hooks can export repository-specific Git variables; isolate the fixture repository.
  const relevant = (k: string) => k.startsWith('GIT_') || k === 'ARB_CHECK_STAGED' || k === 'ARB_CHECK_CHANGED_FILES'
  const saved = Object.fromEntries(Object.keys(process.env).filter(relevant).map(k => [k, process.env[k]!]))
  for (const k of Object.keys(saved)) delete process.env[k]
  t.after(() => {
    for (const k of Object.keys(process.env)) if (relevant(k)) delete process.env[k]
    Object.assign(process.env, saved)
  })
  const git = (...args: string[]) => execFileSync('git', ['-c', 'user.name=test', '-c', 'user.email=test@example.invalid',
    '-c', 'commit.gpgsign=false', '-c', 'core.hooksPath=/dev/null', ...args], { cwd: f.root, stdio: ['ignore', 'pipe', 'pipe'] })
  const put = (path: string, data: string) => {
    mkdirSync(dirname(join(f.root, path)), { recursive: true })
    f.put(path, data)
  }
  const errors = t.mock.method(console, 'error', () => {})
  git('init', '-q')
  for (const doc of [...requiredDocs, 'README.md', 'docs/unrelated.md']) put(doc, 'initial')
  put('config/roadmap.json', '{}')
  for (const file of ['src/sub/a.ts', 'src/cex/a.ts', 'src/execution/a.ts', 'src/core/a.ts', 'src/ops/a.ts', 'scripts/deploy-vps.sh'])
    put(file, 'initial')
  git('add', '.')
  git('commit', '-qm', 'initial')
  return { ...f, put, git, errors }
}

test('secret hygiene rejects forbidden tracked names even when absent from disk', t => {
  const { root, git, put, errors } = syncedRepo(t)
  put('config/wallets.example.json', '{}')
  git('add', 'config/wallets.example.json')
  assert.equal(hygiene(root), true)
  const blob = git('rev-parse', ':config/wallets.example.json').toString().trim()
  const forbidden = ['.env', '.env.local', 'tests/.env.test', ['config', 'wallets.json'].join('/'),
    'ledger/nested/trades.jsonl', 'test.key', 'docs/test.pem', 'hidden.seed']
  for (const path of forbidden) git('update-index', '--add', '--cacheinfo', '100644', blob, path)
  assert.equal(hygiene(root), false)
  assert.deepEqual(errors.mock.calls.map(c => c.arguments[0]).sort(), forbidden.map(p => p + ':forbidden-tracked-file').sort())
})

test('secret hygiene applies all rules outside the production directories', t => {
  const { root, git, put, errors } = syncedRepo(t)
  put('docs/example.md', 'safe\0sk-' + 'live-sample')
  put('tests/example.ts', 'console.' + 'log(privateKey)')
  assert.equal(hygiene(root), true)
  git('add', 'docs/example.md', 'tests/example.ts')
  assert.equal(hygiene(root), false)
  assert.deepEqual(errors.mock.calls.map(c => c.arguments[0]), ['docs/example.md:1:api-key', 'tests/example.ts:1:console'])
})

test('combined documentation gate rejects broken roadmap, stale README and missing required documents', t => {
  const { root, put } = syncedRepo(t)
  const cases: [string, string, () => void][] = []
  for (const bad of ['{', 'null', '[]'])
    cases.push(['bad roadmap ' + bad, 'config/roadmap.json', () => put('config/roadmap.json', bad)])
  cases.push(['stale README', 'README.md', () => put('README.md', 'Dry-run only')])
  for (const doc of [...requiredDocs, 'README.md', 'config/roadmap.json'])
    cases.push(['missing ' + doc, doc, () => rmSync(join(root, doc))])
  for (const [name, path, breakIt] of cases) {
    assert.equal(docsGate(root), true, 'positive before ' + name)
    const original = readFileSync(join(root, path), 'utf8')
    breakIt()
    assert.equal(docsGate(root), false, name)
    put(path, original)
    assert.equal(docsGate(root), true, 'positive after ' + name)
  }
})

test('source requires roadmap and deploy scripts accept deploy docs or roadmap', t => {
  const { root, put, git } = syncedRepo(t)
  const all = [...requiredDocs, 'README.md', 'docs/unrelated.md', 'config/roadmap.json']
  const cases: [string, string[]][] = [
    ['src/cex/a.ts', ['config/roadmap.json']],
    ['src/execution/a.ts', ['config/roadmap.json']],
    ['src/core/a.ts', ['config/roadmap.json']],
    ['src/ops/a.ts', ['config/roadmap.json']],
    ['scripts/deploy-vps.sh', ['docs/deploy.md', 'config/roadmap.json']],
    ['src/sub/a.ts', ['config/roadmap.json']],
  ]
  for (const [file, allowed] of cases) {
    put(file, 'changed')
    for (const doc of all) {
      put(doc, doc === 'config/roadmap.json' ? '{"updated":true}' : 'changed')
      assert.equal(docsGate(root), allowed.includes(doc), file + ' with ' + doc)
      git('restore', '--', doc)
    }
    assert.equal(docsGate(root), false, file + ' without docs')
    git('restore', '--', file)
  }
})

test('source plus related documentation still requires roadmap', t => {
  const { root, put } = syncedRepo(t)
  for (const caseValue of ['src/cex/a.ts', 'docs/adding-a-cex.md'] as const) put(caseValue, 'changed')
  assert.equal(docsGate(root), false)
  put('config/roadmap.json', '{"updated":true}')
  assert.equal(docsGate(root), true)
});

test('source changes require roadmap updates in staged, working and committed changes', t => {
  const { root, put, git } = syncedRepo(t)
  assert.equal(docsGate(root), true)

  put('src/sub/a.ts', 'working')
  assert.equal(docsGate(root), false)
  put('README.md', 'changed')
  assert.equal(docsGate(root), false)
  put('config/roadmap.json', '{"working":true}')
  assert.equal(docsGate(root), true)
  put('README.md', 'initial')

  git('add', 'src/sub/a.ts')
  put('AGENTS.md', 'unstaged documentation')
  assert.equal(docsGate(root), false)
  git('add', 'AGENTS.md')
  assert.equal(docsGate(root), false)
  git('add', 'config/roadmap.json')
  assert.equal(docsGate(root), true)
  git('commit', '-qm', 'documented')
  assert.equal(docsGate(root), true)

  git('mv', 'src/sub/a.ts', 'tests/a.ts')
  assert.equal(docsGate(root), false)
  git('commit', '-qm', 'undocumented move')
  assert.equal(docsGate(root), false)
  for (const [table0, table1, table2] of [['src/sub/new.ts', 'untracked', false], ['AGENTS.md', 'another change', false], ['config/roadmap.json', '{}', true]] as const) {
      put(table0, table1)
      assert.equal(docsGate(root), table2, 'case: ' + [table0, table1, table2].map(String).join(', '))
  }
  rmSync(join(root, 'src/sub/new.ts'))
  put('AGENTS.md', 'unstaged documentation')
  git('restore', '--', 'config/roadmap.json')
  put('tests/a.ts', 'test only')
  git('add', '.')
  process.env.ARB_CHECK_STAGED = '1'
  assert.equal(docsGate(root), true)
  put('src/sub/staged.ts', 'new')
  git('add', 'src')
  assert.equal(docsGate(root), false)

  const empty = fixture(t).root
  assert.equal(docsChangeSync(empty), false)
})

test('source size boundaries and exceptions', t => {
  const { root, put } = fixture(t)
  const line = 'x'.repeat(160)
  put('src/sub/a.ts', (line + '\r\n').repeat(300))
  assert.ok(moduleSizeAndReadability(root))
  put('src/sub/a.ts', ' //'+line+'\n/*'+line+'\n *'+line+'\nhttps://'+line)
  assert.ok(moduleSizeAndReadability(root))
  for (const bad of [line+'x', 'x\n'.repeat(301)]) {
    put('src/sub/a.ts', bad)
    assert.equal(moduleSizeAndReadability(root), false)
  }
})

test('archive imports blocked across active trees', t => {
  const { root, put } = fixture(t)
  put('src/sub/a.ts', "import '../archiveTools/a.ts'")
  assert.ok(archiveBoundary(root))
  for (const bad of ["export * from '../archive/a'", "import('archive/a')", "require('../../archive')", "import '../archive/a'"]) {
    put('scripts/a.ts', bad)
    assert.equal(archiveBoundary(root), false)
  }
})

test('tests use isolated configuration', t => {
  const { root, put } = fixture(t)
  put('tests/dryPaths.ts', ['config', 'wallets.json'].join('/'))
  put('tests/a.test.ts', 'assert.equal(mock.liveTradingEnabled, false)')
  assert.ok(liveConfigIndependentTests(root))
  for (const bad of [['config', 'wallets.json'].join('/'), ['src/bots/executor', 'bot.config.json'].join('/'),
    "read('config/" + "rules.json'); assert.equal(r.liveTradingEnabled, false)"]) {
    put('tests/a.test.ts', bad)
    assert.equal(liveConfigIndependentTests(root), false)
  }
})

