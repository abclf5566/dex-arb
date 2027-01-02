import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { closeSync, openSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { withTempDir } from './tempDir.ts'

// Capture both streams even when the test environment restricts socket pairs.
export function runLocal(cmd: string, args: string[], options: { cwd?: string, env?: NodeJS.ProcessEnv, timeout?: number } = {}) {
    const dir = withTempDir('stdio-')
    const stdout = join(dir, 'stdout'), stderr = join(dir, 'stderr')
    const out = openSync(stdout, 'w'), err = openSync(stderr, 'w')
    try {
        const result = spawnSync(cmd, args, { ...options, stdio: ['ignore', out, err] })
        assert.ifError(result.error)
        return { status: result.status, stdout: readFileSync(stdout, 'utf8'), stderr: readFileSync(stderr, 'utf8') }
    } finally {
        closeSync(out)
        closeSync(err)
    }
}
