import { isAbsolute, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

// Single source for per-corridor closed-loop caps and thresholds.
export const MIN_LIVE_LOOP_USD = 1
export const DEFAULT_LOOP_USD = 2
export const LEGACY_LOOP_CORRIDOR = 'kucoin-sui'
const root = fileURLToPath(new URL('../../', import.meta.url))

type Loop = { legUsd: number; totalUsd: number; sequential: boolean; legacyLedger: string; checkLegacy?: boolean }
const policies: Record<string, Loop> = {
    'kucoin-sui': { legUsd: 2.5, totalUsd: 5, sequential: false, legacyLedger: '/tmp/dex-arb-closed-loop-test.jsonl' },
    'gate-sui': { legUsd: 5, totalUsd: 5, sequential: true, legacyLedger: '/tmp/dex-arb-gate-loop.jsonl' },
    'bybit-sui': { legUsd: 6, totalUsd: 12, sequential: false, legacyLedger: '/tmp/dex-arb-bybit-sui-loop.jsonl', checkLegacy: true },
    'mexc-sui': { legUsd: 5, totalUsd: 10, sequential: false, legacyLedger: '/tmp/dex-arb-mexc-sui-loop.jsonl' },
    'bitget-sui': { legUsd: 6, totalUsd: 12, sequential: false, legacyLedger: '/tmp/dex-arb-bitget-sui-loop.jsonl' }
}

function closedLoopDir(ledgerDir = resolve(root, 'ledger')) {
    const override = process.env.CLOSED_LOOP_LEDGER_DIR
    if (override === undefined) return resolve(ledgerDir, 'closed-loop')
    if (!isAbsolute(override)) throw Error('invalid_closed_loop_ledger_dir')
    return resolve(override)
}

export function loopPolicy(id: string, ledgerDir?: string) {
    if (!Object.hasOwn(policies, id)) throw Error('missing_loop_policy')
    const { legacyLedger: _legacy, ...policy } = policies[id]
    return { ...policy, ledger: join(closedLoopDir(ledgerDir), id.replace(/-sui$/, '') + '.jsonl') }
}

export function legacyLoopLedger(id: string) {
    if (!Object.hasOwn(policies, id)) throw Error('missing_loop_policy')
    return policies[id].legacyLedger
}

export const DEFAULT_CLOSED_LOOP_LEDGER = resolve(root, 'ledger', 'closed-loop', LEGACY_LOOP_CORRIDOR.replace(/-sui$/, '') + '.jsonl')
