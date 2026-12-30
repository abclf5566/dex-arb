import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { assertLoopClear } from '../src/cli/closedLoopTest.ts'
import { corridorFor } from '../src/adapters/index.ts'
import { mergeLoopPaths, verifyLoopPath } from '../src/core/rollout.ts'
import { first } from './closedLoopFixture.ts'

const flow = {
    1: ['planned', 'kucoin_order_placed', 'kucoin_order_filled', 'kucoin_withdraw_transfer_pending', 'withdrawal_submitted',
        'withdrawal_confirmed_onchain', 'sui_swap_confirmed', 'sui_deposit_submitted', 'kucoin_deposit_credited',
        'kucoin_sell_transfer_pending', 'kucoin_sell_submitted', 'settled'],
    2: ['planned', 'sui_swap_submitted', 'sui_swap_confirmed', 'sui_deposit_submitted', 'kucoin_deposit_credited',
        'kucoin_sell_transfer_pending', 'kucoin_sell_submitted', 'kucoin_sui_bought', 'kucoin_sui_transfer_pending',
        'withdrawal_submitted', 'withdrawal_confirmed_onchain', 'settled'],
} as const

function rows(path: 1 | 2, tradeId: string, settled = true) {
    const states = settled ? flow[path] : flow[path].slice(0, 4)
    return states.map(state => ({
        corridorId: 'bitget-sui', dryRun: false, symbol: 'AIA', assetId: first.target.coinType, usd: 2,
        before: { sui: '10' }, after: { sui: '11' }, reference: 'digest', realizedUsd: 0.02, at: 1, path, state, tradeId,
        ...(path === 1 && state === 'settled' ? { disposition: 'return_to_cex' as const } : {}),
    }))
}

test('one settled path does not promote, and both paths promote only after each receipt exists', () => {
    const c = corridorFor('bitget')
    const path1 = rows(1, 'cl1-aaaaaaaaaaaaaaaaaaaa')
    assert.deepEqual(verifyLoopPath(c, path1, 'cl1-aaaaaaaaaaaaaaaaaaaa', 1), { id: 'cl1-aaaaaaaaaaaaaaaaaaaa', path: 1 })
    const root = mkdtempSync(join(tmpdir(), 'paths-'))
    assert.equal(mergeLoopPaths(c, 1, 'cl1-aaaaaaaaaaaaaaaaaaaa', root), undefined)
    const both = mergeLoopPaths(c, 2, 'cl2-bbbbbbbbbbbbbbbbbbbb', root)
    assert.deepEqual(both, { ids: ['cl1-aaaaaaaaaaaaaaaaaaaa', 'cl2-bbbbbbbbbbbbbbbbbbbb'] })
})

test('an unresolved Path 2 trade does not block Path 1', () => {
    const c = corridorFor('bitget')
    const dir = mkdtempSync(join(tmpdir(), 'split-loop-'))
    const ledger = join(dir, 'loop.jsonl')
    writeFileSync(ledger, rows(2, 'cl2-5e292f18aefc6773181b', false).map(r => JSON.stringify(r)).join('\n') + '\n')
    assert.throws(() => assertLoopClear(c, ledger, undefined, undefined, [2]), /unresolved_loop/)
    assert.doesNotThrow(() => assertLoopClear(c, ledger, undefined, undefined, [1]))
})
