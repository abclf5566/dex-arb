import { setTimeout as delay } from 'node:timers/promises'
import type { Effects } from './suiChecks.ts'
import type { Outcome } from '../../core/outcome.ts'
import { SellIncompleteError } from '../../cex/orders.ts'
import { decimal } from './amounts.ts'
import { failedTxGasOnlyDelta, type TxReceipt } from './suiChecks.ts'

type FailureContext = {
    path: 1 | 2; usd: number; mid: number; owner: string; decimals: number
    info: { reason: string; detail?: string }
    submitted?: Effects
    isSwap: boolean
    readTx?: (digest: string) => Promise<TxReceipt | null>
    known: Record<string, string>
    inventoryRaw?: bigint
}

async function gasOnlyDelta(c: FailureContext) {
    const tx = c.submitted
    // Stream dispatch supplies a balance reader but may have no separate receipt reader.
    // Never discard evidence of other movements in favour of a later lookup.
    if (!tx?.digest || tx.success !== false) return undefined
    if (tx.balanceChanges.length)
        return failedTxGasOnlyDelta({ status: 'FAILURE', balanceChanges: tx.balanceChanges }, c.owner)
    if (!c.readTx) return undefined
    let receipt: TxReceipt | null = null
    for (let i = 0; i < 5 && !receipt; i++) {
        if (i > 0) await delay(1000)
        receipt = await c.readTx(tx.digest).catch(() => null)
    }
    return receipt ? failedTxGasOnlyDelta(receipt, c.owner) : undefined
}

// Classify a failure after funds may have moved. A failed transfer cannot close a trade as gas-only.
export async function failureOutcome(error: unknown, c: FailureContext): Promise<Outcome> {
    if (error instanceof SellIncompleteError) {
        const realizedUsd = Number(error.proceedsRaw) / 1e18 - c.usd
        return { kind: 'partial', info: c.info, realizedUsd, proceedsUsdt: decimal(error.proceedsRaw, 18),
            known: error.floorPrice === undefined ? undefined : { ...c.known, sellFloorPrice: String(error.floorPrice),
                ...(error.bestBid !== undefined && { bestBid: String(error.bestBid) }) },
            remainingSize: decimal(error.remainingRaw, error.decimals) }
    }
    const digest = c.submitted?.digest
    const info = { ...c.info, reference: digest }
    const gasDelta = await gasOnlyDelta(c)
    const known = { ...c.known }
    if (gasDelta !== undefined) known.failedTxGasDeltaMist = String(gasDelta)
    const left = /remainingRaw=(\d+)/.exec(error instanceof Error ? error.message : '')
    const received = /suiReceivedRaw=(\d+)/.exec(error instanceof Error ? error.message : '')
    const remaining = left ? BigInt(left[1]) : c.inventoryRaw
    // An earlier filled unwind slice means the trade moved more than gas.
    if (digest && c.isSwap && gasDelta !== undefined && !received) {
        return { kind: 'gasOnly', info: c.info, digest, gasDeltaMist: gasDelta, realizedUsd: Number(gasDelta) * c.mid / 1e9,
            ...(c.path === 1 && remaining !== undefined ? { known, remainingSize: decimal(remaining, c.decimals) } : {}) }
    }
    if (received) known.suiReceivedRaw = received[1]
    return { kind: 'manualReconcile', info, known, ...(remaining === undefined ? {} : { remainingSize: decimal(remaining, c.decimals) }) }
}
