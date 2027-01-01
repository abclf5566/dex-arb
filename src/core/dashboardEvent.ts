import { writeFile } from 'node:fs/promises'
import { join } from 'node:path'

import type { LedgerRecord } from './ledger.ts'

export function dashboardResult(record: LedgerRecord) {
    return record.state === 'settled' || record.state === 'aborted' || record.state === 'manual_reconcile_required'
        || record.outcome === 'gas_only' || (record.state === 'failed' && Number.isFinite(record.realizedUsd))
}

// One outstanding wake-up per ledger directory. The publisher consumes it BEFORE reading inputs.
export async function signalDashboard(root: string) {
    try {
        await writeFile(join(root, 'dashboard.pending'), '', { flag: 'wx', mode: 0o600 })
    } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error
    }
}
