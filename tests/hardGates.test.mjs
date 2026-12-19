import test from 'node:test'
import assert from 'node:assert/strict'
import { validateStrategyModule } from '../src/strategies/contract.mjs'
import { scanTextForSecrets } from '../scripts/verify-hard-gates.mjs'

const valid = { id: 'test-1', chain: 'sui', dexes: ['dex'], dryRunQuote() {}, buildPlan() {} }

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
]) {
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
