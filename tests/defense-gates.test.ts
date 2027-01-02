import assert from 'node:assert/strict'
import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import test from 'node:test'
import { compatMarkers, configKeys, scanProduction } from '../scripts/defense-gates.ts'
import { runLocal } from './runLocal.ts'
import { withTempDir } from './tempDir.ts'

const marker = '// COMPAT(until=b2eb705 not retained)'
const shims = {
  'scripts/verify-hard-gates.ts': 'const retiredStrategies = new Set()',
  'src/execution/corridor/resumeSpend.ts': 'export async function legacyPath2Resume() {}',
}

test('only a retained COMPAT marker immediately above each shim passes', () => {
  for (const [file, declaration] of Object.entries(shims)) {
    const scan = (prefix: string) => scanProduction({ [file]: prefix + '\n' + declaration })
    assert.deepEqual(compatMarkers(scan(marker), ['b2eb705']), [])
    assert.match(compatMarkers(scan(marker), ['cd2f828']).join(), /no longer retained/)
    for (const prefix of ['', marker + '\n', marker + '\n// another comment']) {
      assert.match(compatMarkers(scan(prefix), ['b2eb705']).join(), /missing COMPAT/)
    }
  }
})

test('malformed markers fail outside known shims too', () => {
  const scan = scanProduction({ 'scripts/example.ts': marker.replace('until=', 'until: ') })
  assert.match(compatMarkers(scan, ['b2eb705']).join(), /malformed COMPAT/)
})

test('config checks nested keys, excluding only dynamic paths, comments and test references', t => {
  const root = withTempDir('config-keys-', t)
  const dir = join(root, 'config')
  mkdirSync(join(dir, 'corridors'), { recursive: true })
  writeFileSync(join(dir, 'corridors', 'sample.json'), JSON.stringify({ settings: [{ unread: true, quoted: false }] }))
  writeFileSync(join(dir, 'tx-affecting-files.json'), JSON.stringify({ 'src/example.ts': { corridors: [], reason: '' } }))
  const { names } = scanProduction({
    'src/example.ts': "config.settings['quoted']; config.corridors // unread",
    'tests/example.ts': 'config.unread; config.reason',
  })
  const findings = configKeys(names, root)
  assert.equal(findings.length, 2)
  assert.match(findings.join(), /unread key unread/)
  assert.match(findings.join(), /unread key reason/)
  names.add('reason')
  names.add('unread')
  assert.deepEqual(configKeys(names, root), [])
})

test('exec entry emits one redacted stderr event and keeps stdout JSON', () => {
  const result = runLocal(process.execPath, [
    'scripts/exec-kucoin-sui.ts', '--bogus', '--api-key', 'opaque123', '--token=opaque456', '--venue', 'private789',
  ], { env: { PATH: process.env.PATH, RELEASE_SHA: 'b2eb705', API_SECRET: 'opaque999' } })
  assert.equal(result.status, 1)
  assert.equal(JSON.parse(result.stdout).state, 'aborted')
  assert.equal(result.stderr.trim().split('\n').length, 1)
  assert.doesNotMatch(result.stderr, /opaque|private789/)
  const event = JSON.parse(result.stderr)
  assert.equal(event.event, 'cli_invoked')
  assert.equal(event.command, 'exec')
  assert.equal(event.sha, 'b2eb705')
  assert.ok(event.args.includes('--bogus'))
})

test('importing the four CLI modules emits no invocation', () => {
  const scripts = ['./scripts/rollout.ts', './scripts/reconcile.ts', './scripts/exec-kucoin-sui.ts', './src/cli/closedLoopTest.ts']
  const result = runLocal(process.execPath, ['--input-type=module', '-e', scripts.map(file => "import '" + file + "'").join('\n')])
  assert.equal(result.status, 0, result.stderr)
  assert.equal(result.stderr, '')
  assert.equal(result.stdout, '')
})

test('deploy logs once before rejecting invalid arguments', () => {
  const result = runLocal('bash', ['scripts/deploy-vps.sh', '--invalid', '--passphrase=opaque123'])
  assert.equal(result.status, 1)
  assert.equal(result.stdout, '')
  assert.doesNotMatch(result.stderr, /opaque123/)
  const events = result.stderr.split('\n').filter(line => line.includes('cli_invoked'))
  assert.equal(events.length, 1)
  assert.equal(JSON.parse(events[0]).command, 'deploy')
})
