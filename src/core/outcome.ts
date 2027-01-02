import type { LedgerRecord } from './ledger.ts'

export const ONCHAIN_TX_FAILED_GAS_ONLY = 'onchain_tx_failed_gas_only'

type Movements = Record<string, string>
type Info = { reason?: string; detail?: string; reference?: string }
export type Outcome =
    | { kind: 'settled'; realizedUsd: number; fields: Partial<LedgerRecord> }
    | { kind: 'aborted'; info: Info }
    | { kind: 'gasOnly'; info: Info; digest: string; gasDeltaMist: bigint; realizedUsd: number; known?: Movements; remainingSize?: string }
    | { kind: 'partial'; info: Info; proceedsUsdt: string; remainingSize: string; realizedUsd: number; known?: Movements }
    | { kind: 'manualReconcile'; info: Info; known: Movements; remainingSize?: string }

const pnl = (realizedUsd: number, usd: number) => ({ realizedUsd, realizedBps: realizedUsd / usd * 10000 })

// The only mapping from an execution outcome to ledger fields. Unknown losses carry no realizedUsd.
export function outcomeRecord(o: Outcome, usd: number): [LedgerRecord['state'], Partial<LedgerRecord>] {
    switch (o.kind) {
        case 'settled': return ['settled', { ...o.fields, outcome: 'settled', ...pnl(o.realizedUsd, usd) }]
        case 'aborted': return ['aborted', { ...o.info, outcome: 'aborted' }]
        case 'gasOnly': return ['aborted', { ...o.info, outcome: 'gas_only', reason: ONCHAIN_TX_FAILED_GAS_ONLY,
            detail: o.info.detail ?? o.info.reason,
            ...(o.known ? { knownMovements: o.known, remainingSize: o.remainingSize } : {}),
            reference: o.digest, suiDeltaRaw: String(o.gasDeltaMist), ...pnl(o.realizedUsd, usd) }]
        case 'partial': return ['manual_reconcile_required', { ...o.info, outcome: 'partial', ...pnl(o.realizedUsd, usd),
            netUsdt: o.proceedsUsdt, remainingSize: o.remainingSize, ...(o.known && { knownMovements: o.known }) }]
        case 'manualReconcile': return ['manual_reconcile_required', { ...o.info, outcome: 'manual', knownMovements: o.known,
            ...(o.remainingSize === undefined ? {} : { remainingSize: o.remainingSize }) }]
    }
}
