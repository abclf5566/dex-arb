import { setTimeout as delay } from 'node:timers/promises'
import type { Outcome } from '../../core/outcome.ts'
import { SellIncompleteError } from '../../cex/orders.ts'
import { decimal } from './amounts.ts'
import { failedTxGasOnlyDelta, type TxReceipt } from './suiChecks.ts'

type FailureContext = {
    path: 1 | 2; usd: number; mid: number; owner: string; decimals: number
    info: { reason: string; detail?: string }
    digest?: string
    readTx?: (digest: string) => Promise<TxReceipt | null>
    known: Record<string, string>
    inventoryRaw?: bigint
}

async function gasOnlyDelta(c: FailureContext) {
    if (!c.digest || !c.readTx) return undefined
    let receipt: TxReceipt | null = null
    for (let i = 0; i < 5 && !receipt; i++) {
        if (i > 0) await delay(1000)
        receipt = await c.readTx(c.digest).catch(() => null)
    }
    return receipt ? failedTxGasOnlyDelta(receipt, c.owner) : undefined
}

// Classify a failure after funds may have moved. Only a Path 2 entry swap can fail without leaving inventory:
// on Path 1 the tokens were already bought on the CEX before any on-chain transaction.
export async function failureOutcome(error: unknown, c: FailureContext): Promise<Outcome> {
    if (error instanceof SellIncompleteError) {
        const realizedUsd = Number(error.proceedsRaw) / 1e18 - c.usd
        return { kind: 'partial', info: c.info, realizedUsd, proceedsUsdt: decimal(error.proceedsRaw, 18),
            remainingSize: decimal(error.remainingRaw, error.decimals) }
    }
    const info = { ...c.info, reference: c.digest }
    const gasDelta = await gasOnlyDelta(c)
    if (gasDelta !== undefined && c.path === 2) {
        return { kind: 'gasOnly', info: c.info, digest: c.digest!, gasDeltaMist: gasDelta, realizedUsd: Number(gasDelta) * c.mid / 1e9 }
    }
    const known = { ...c.known }
    if (gasDelta !== undefined) known.failedTxGasDeltaMist = String(gasDelta)
    const left = /remainingRaw=(\d+)/.exec(error instanceof Error ? error.message : '')
    const received = /suiReceivedRaw=(\d+)/.exec(error instanceof Error ? error.message : '')
    if (received) known.suiReceivedRaw = received[1]
    const remaining = left ? BigInt(left[1]) : c.inventoryRaw
    return { kind: 'manualReconcile', info, known, ...(remaining === undefined ? {} : { remainingSize: decimal(remaining, c.decimals) }) }
}
