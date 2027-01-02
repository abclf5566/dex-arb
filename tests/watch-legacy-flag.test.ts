import assert from 'node:assert/strict'
import { resolve } from 'node:path'
import { test } from 'node:test'
import { runLocal } from './runLocal.ts'
import { withTempDir } from './tempDir.ts'

test('watch and exec: retired flags warn once', t => {
    const cwd = withTempDir('watch-legacy-', t)
    const breaker = '--disable-circuit-breaker', stream = '--stream-dispatch'
    for (const script of ['watch.ts', 'exec-kucoin-sui.ts']) {
        const args = ['--no-warnings', resolve('scripts', script)]
        if (script === 'exec-kucoin-sui.ts') args.push('--watch')
        args.push('--dry-run', '--preflight', '--usd', '10')
        const run = (...flags: string[]) => runLocal(process.execPath, [...args, ...flags], { cwd, env: { PATH: process.env.PATH } })
        for (const [flags, names] of [
            [[], []],
            [[breaker, breaker + '=false'], [breaker]],
            [[stream, stream + '=true'], [stream]],
            [[breaker, stream], [breaker, stream]],
            [[stream + '=false', breaker + '=true'], [breaker, stream]]
        ]) {
            const result = run(...flags)
            assert.equal(result.status, 0, result.stderr + result.stdout)
            if (script === 'watch.ts') assert.match(result.stdout, /watch_preflight/)
            assert.match(result.stdout, /preflight_ok/)
            const warnings = result.stderr.split('\n').filter(line => line.startsWith('warning:'))
            assert.deepEqual(warnings, names.length ? [`warning: ${names.join(', ')} removed and ignored`] : [])
        }
        assert.notEqual(run(breaker, stream, '--bogus-flag').status, 0)
    }
})
