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
    // A pending dashboard signal can create its marker during recursive removal.
    const cleanup = () => rmSync(dir, { recursive: true, force: true, maxRetries: 3 })
    if (t) t.after(cleanup)
    else after(cleanup)
    return dir
}

export function inTempDir(t: TestContext, prefix: string) {
    const cwd = process.cwd()
    t.after(() => process.chdir(cwd))
    process.chdir(withTempDir(prefix, t))
}

export function saveEnv(...keys: string[]) {
    const saved = keys.map(key => [key, process.env[key]] as const)
    return () => {
        for (const [key, value] of saved) {
            if (value === undefined) delete process.env[key]
            else process.env[key] = value
        }
    }
}

export function restoreAfter(t: TestContext, keys: string[], restoreCwd = false) {
    const restore = saveEnv(...keys)
    const cwd = process.cwd()
    t.after(() => {
        if (restoreCwd) process.chdir(cwd)
        restore()
    })
}

export function isolateUpgrade(t: TestContext) {
    inTempDir(t, 'upgrade-')
    restoreAfter(t, ['ARB_TOTAL_USD_CENTS'])
    delete process.env.ARB_TOTAL_USD_CENTS
}
