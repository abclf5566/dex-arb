import test from 'node:test'
import assert from 'node:assert/strict'
import { validateStrategyModule } from '../src/strategies/contract.ts'
import { scanTextForSecrets } from '../scripts/verify-hard-gates.ts'

const valid = { baseAsset: { symbol: 'A', decimals: 0 }, status: 'active', pairs: [{}], tradeSizes: [1], ptbFundingSource: 'coin_object', evaluate() {}, buildArbitragePtb() {}, buildPtbSpec() {}, id: 'test-1', chain: 'sui', dexes: ['dex'], dryRunQuote() {}, buildPlan() {} }

test('valid strategy', () => {
  assert.deepEqual(validateStrategyModule(valid, valid.id), { ok: true, errors: [] })
})

for (const [name, mod, folder = valid.id] of [
  ['folder mismatch', valid, 'other'],
  ['missing dryRunQuote', { ...valid, dryRunQuote: undefined }],
  ['missing buildPlan', { ...valid, buildPlan: undefined }],
  ['invalid chain', { ...valid, chain: 'other' }],
  ['invalid id', { ...valid, id: 'Test_1' }, 'Test_1'],
  ['empty dexes', { ...valid, dexes: [] }],
  ['null module', null],
] as const) {
  test(name, () => {
    const result = validateStrategyModule(mod, folder)
    assert.equal(result.ok, false)
    assert.ok(result.errors.length)
  })
}

const hex = '0x' + 'a'.repeat(64)
for (const [rule, sample] of [
  ['sui-key', 'suipriv' + 'key1abc'],
  ['api-key', 'sk-' + 'proj-abc'],
  ['api-key', 'sk-' + 'live-abc'],
  ['console', 'console.log(' + 'privateKey)'],
  ['console', 'console.error(format(' + 'seed))'],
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

import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { strategies } from '../scripts/verify-hard-gates.ts'
import { isStrategyStatusActive } from '../src/strategies/contract.ts'
import { getStrategyPluginById, getSuiStrategyPlugins } from '../src/strategies/registry.ts'

test('strict Sui requirements and numeric bounds', () => {
  for (const patch of [
    { baseAsset: { symbol: 'A', decimals: 256 } }, { status: ' ' }, { pairs: [] },
    { tradeSizes: [Infinity] }, { tradeSizes: [0] }, { ptbFundingSource: 'other' },
    { evaluate: undefined }, { buildPtbSpec: undefined }, { buildArbitragePtb: undefined }
  ]) assert.equal(validateStrategyModule({ ...valid, ...patch }, valid.id).ok, false)
  assert.ok(validateStrategyModule({ ...valid, chain: 'kaspa', evaluate: undefined,
    buildPtbSpec: undefined, ptbFundingSource: undefined }, valid.id).ok)
})

test('registered Sui strategies preserve funding and base-specific targets', () => {
  const plugins = getSuiStrategyPlugins()
  assert.deepEqual(plugins.map(p => p.pairs.map(pair => pair.target.symbol)), [
    ['SUI', 'DEEP', 'WAL', 'USDSUI', 'CETUS'], ['DEEP', 'WAL', 'CETUS', 'USDC']
  ])
  for (const plugin of plugins) {
    assert.equal(getStrategyPluginById(plugin.id), plugin)
    assert.equal(isStrategyStatusActive(plugin.status), plugin.baseAsset.symbol === 'SUI')
    assert.deepEqual(plugin.tradeSizes, [10, 20, 100, 500])
    const built = plugin.buildArbitragePtb({ sender: "0x1", amountBase: 1, coinTypes: [plugin.baseAsset.coinType] })
    assert.equal(built.metadata.strategyId, plugin.id)
    assert.equal(built.metadata.baseCoinType, plugin.baseAsset.coinType)
    assert.equal(built.metadata.usesGasSplit, false)
    assert.equal(built.metadata.fundingMode, "address_balance")
    assert.equal(plugin.buildPtbSpec().fundingMode, 'address_balance')
    assert.equal(plugin.buildPtbSpec().addressBalanceWithdrawal, true)
  }
  assert.equal(getStrategyPluginById('unknown'), undefined)
})

test('gate requires plugins, wallet coverage and TypeScript-only trees', async t => {
  const root = mkdtempSync(join(tmpdir(), 'strategy-'))
  t.after(() => rmSync(root, { recursive: true }))
  for (const dir of ['src/strategies', 'tests', 'scripts', 'config'])
    mkdirSync(join(root, dir), { recursive: true })
  const wallet = (name: string, status: string) => writeFileSync(join(root, 'config', name + '.json'),
    JSON.stringify({ strategies: [{ strategyId: 'missing', status }] }))
  wallet('wallets.example', 'reference_only')
  assert.equal(await strategies(root), false)
  const plugin = getSuiStrategyPlugins()[0]
  const folder = join(root, 'src/strategies', plugin.id)
  mkdirSync(folder)
  const url = new URL('../src/strategies/' + plugin.id + '/index.ts', import.meta.url)
  writeFileSync(join(folder, 'index.ts'), 'export * from ' + JSON.stringify(url.href))
  assert.equal(await strategies(root), true)
  for (const dir of ['src', 'tests', 'scripts']) {
    const file = join(root, dir, 'legacy.mjs')
    writeFileSync(file, '')
    assert.equal(await strategies(root), false)
    rmSync(file)
  }
  wallet('wallets.example', 'paused')
  assert.equal(await strategies(root), false)
  wallet('wallets.example', 'reference_only')
  wallet('wallets', 'reference_only')
  assert.equal(await strategies(root), false)
})

import { docsAndRoadmapSync, moduleSizeAndReadability, archiveBoundary, liveConfigIndependentTests } from '../scripts/verify-hard-gates.ts'

function fixture(t: import('node:test').TestContext) {
  const root = mkdtempSync(join(tmpdir(), 'gate-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  for (const dir of ['src/sub', 'scripts', 'tests', 'config', 'docs']) mkdirSync(join(root, dir), { recursive: true })
  return { root, put: (path: string, data: string) => writeFileSync(join(root, path), data) }
}

test('documentation and roadmap must be present and current', t => {
  const { root, put } = fixture(t)
  assert.equal(docsAndRoadmapSync(root), false)
  for (const doc of ['AGENTS.md', 'docs/adding-a-cex.md', 'docs/execution-lifecycle.md', 'docs/incident-playbook.md', 'docs/deploy.md']) put(doc, 'guide')
  put('docs/REVIEW_CHECKLIST.md', 'review')
  put('config/roadmap.json', '{}')
  put('README.md', 'current')
  assert.ok(docsAndRoadmapSync(root))
  for (const bad of ['old.MJS', 'Dry-run  Only']) {
    put('README.md', bad)
    assert.equal(docsAndRoadmapSync(root), false)
  }
  put('README.md', 'current')
  put('docs/execution-lifecycle.md', '  ')
  assert.equal(docsAndRoadmapSync(root), false)
  put('docs/execution-lifecycle.md', 'guide')
  for (const bad of ['{', 'null', '[]']) {
    put('config/roadmap.json', bad)
    assert.equal(docsAndRoadmapSync(root), false)
  }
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
