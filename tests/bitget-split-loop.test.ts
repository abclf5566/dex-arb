import { withTempDir } from './tempDir.ts'
import test from 'node:test'
import assert from 'node:assert/strict'
import { writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { assertLoopClear } from '../src/cli/closedLoopTest.ts'
import { corridorFor } from '../src/adapters/index.ts'

test('an unresolved Path 2 trade does not block Path 1', () => {
    const c = corridorFor('bitget')
    const dir = withTempDir('split-loop-')
    const ledger = join(dir, 'loop.jsonl')
    const row = { corridorId: c.id, tradeId: 'cl2-5e292f18aefc6773181b', path: 2, symbol: 'AIA',
        usd: 2, dryRun: false, at: 1, state: 'sui_deposit_submitted' }
    writeFileSync(ledger, JSON.stringify(row) + '\n')
    assert.throws(() => assertLoopClear(c, ledger, undefined, undefined, [2]), /unresolved_loop/)
    assert.doesNotThrow(() => assertLoopClear(c, ledger, undefined, undefined, [1]))
})
