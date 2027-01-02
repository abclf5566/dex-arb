import { isAbsolute, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { corridors } from './corridors.ts'

export const MIN_LIVE_LOOP_USD = 1
export const DEFAULT_LOOP_USD = 2
export const LEGACY_LOOP_CORRIDOR = 'kucoin-sui'
const root = fileURLToPath(new URL('../../', import.meta.url))

export function closedLoopDir(ledgerDir = resolve(root, 'ledger')) {
    const override = process.env.CLOSED_LOOP_LEDGER_DIR
    if (override === undefined) return resolve(ledgerDir, 'closed-loop')
    if (!isAbsolute(override)) throw Error('invalid_closed_loop_ledger_dir')
    return resolve(override)
}

export function loopPolicy(id: string, ledgerDir?: string) {
    const policy = corridors.find(c => c.id === id)?.loop
    if (!policy) throw Error('missing_loop_policy')
    return { ...policy, ledger: join(closedLoopDir(ledgerDir), id.replace(/-sui$/, '') + '.jsonl') }
}
