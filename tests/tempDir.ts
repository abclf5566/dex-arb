import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { after, type TestContext } from 'node:test'

// For callers that must restore process state before removing the directory.
export function makeTempDir(prefix: string) {
    return mkdtempSync(join(tmpdir(), prefix))
}

export function withTempDir(prefix: string, t?: TestContext) {
    const dir = makeTempDir(prefix)
    const cleanup = () => rmSync(dir, { recursive: true, force: true })
    if (t) t.after(cleanup)
    else after(cleanup)
    return dir
}

export function inTempDir(t: TestContext, prefix: string) {
    const cwd = process.cwd()
    t.after(() => process.chdir(cwd))
    process.chdir(withTempDir(prefix, t))
}
