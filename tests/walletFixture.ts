import fs from 'node:fs'
import { syncBuiltinESMExports } from 'node:module'
import type { TestContext } from 'node:test'

export function mockWallets(t: TestContext, wallets: unknown[]) {
    const read = fs.readFileSync
    const mock = t.mock.method(fs, 'readFileSync', (path: unknown, ...args: unknown[]) =>
        path instanceof URL && path.pathname.split('/').at(-1) === 'wallets.json'
            ? JSON.stringify({ wallets }) : Reflect.apply(read, fs, [path, ...args]))
    syncBuiltinESMExports()
    t.after(() => { mock.mock.restore(); syncBuiltinESMExports() })
}
