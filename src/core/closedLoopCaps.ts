import { isAbsolute, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

// Single source for per-corridor closed-loop caps and thresholds.
export const MIN_LIVE_LOOP_USD = 1
export const DEFAULT_LOOP_USD = 2
export const LEGACY_LOOP_CORRIDOR = 'kucoin-sui'
const root = fileURLToPath(new URL('../../', import.meta.url))

type Loop = { legUsd: number; totalUsd: number; sequential: boolean; checkKucoinLedger?: boolean }
const policies: Record<string, Loop> = {
    'kucoin-sui': { legUsd: 2.5, totalUsd: 5, sequential: false },
    'gate-sui': { legUsd: 5, totalUsd: 5, sequential: true },
    'bybit-sui': { legUsd: 6, totalUsd: 12, sequential: false, checkKucoinLedger: true },
    'mexc-sui': { legUsd: 5, totalUsd: 10, sequential: false },
    'bitget-sui': { legUsd: 6, totalUsd: 12, sequential: false }
}

function closedLoopDir(ledgerDir = resolve(root, 'ledger')) {
    const override = process.env.CLOSED_LOOP_LEDGER_DIR
    if (override === undefined) return resolve(ledgerDir, 'closed-loop')
    if (!isAbsolute(override)) throw Error('invalid_closed_loop_ledger_dir')
    return resolve(override)
}

export function loopPolicy(id: string, ledgerDir?: string) {
    if (!Object.hasOwn(policies, id)) throw Error('missing_loop_policy')
    return { ...policies[id], ledger: join(closedLoopDir(ledgerDir), id.replace(/-sui$/, '') + '.jsonl') }
}
