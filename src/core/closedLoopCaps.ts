// Single source for per-corridor closed-loop caps and thresholds.
export const MIN_LIVE_LOOP_USD = 1
export const DEFAULT_LOOP_USD = 2
export const LEGACY_LOOP_CORRIDOR = 'kucoin-sui'
// Keep existing isolated files so an upgrade cannot hide outstanding funded tests.
export const DEFAULT_CLOSED_LOOP_LEDGER = '/tmp/dex-arb-closed-loop-test.jsonl'
type Loop = { legUsd: number; totalUsd: number; sequential: boolean; ledger?: string; checkLegacy?: boolean }
const policies: Record<string, Loop> = {
    'kucoin-sui': { legUsd: 2.5, totalUsd: 5, sequential: false, ledger: DEFAULT_CLOSED_LOOP_LEDGER },
    'gate-sui': { legUsd: 5, totalUsd: 5, sequential: true, ledger: '/tmp/dex-arb-gate-loop.jsonl' },
    'bybit-sui': { legUsd: 6, totalUsd: 12, sequential: false, checkLegacy: true },
    'bitget-sui': { legUsd: 2.5, totalUsd: 5, sequential: false }
}
export function loopPolicy(id: string) {
    if (!Object.hasOwn(policies, id)) throw Error('missing_loop_policy')
    const policy = policies[id]
    return { ...policy, ledger: policy.ledger ?? '/tmp/dex-arb-' + id + '-loop.jsonl' }
}
