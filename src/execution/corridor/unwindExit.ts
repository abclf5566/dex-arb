import * as clients from '../../strategies/kucoin-sui-arb/clients.ts'
import { unwindSwap } from './unwindSlippage.ts'
import { isTransientPreSignError, withPreSignRetry } from './preSignRetry.ts'
import { setTimeout as delay } from 'node:timers/promises'
import type { Swap } from './types.ts'
import { swapFillFromTxReceipt, type TxReceipt } from './suiChecks.ts'

type UnwindPlan = Parameters<typeof unwindSwap>[0] & { quote: { protocols: string[]; poolId?: string } }
type Fill = { output: bigint; gas: bigint; digest?: string }
type Measured = { soldRaw: bigint; suiReceivedRaw: bigint; gasMist: bigint }
interface UnwindExit {
    plan: UnwindPlan
    input: bigint
    unwindBps: number
    owner: string
    marketData: Partial<typeof clients>
    execute: (intent: Swap) => Promise<Fill>
    ensureGas: () => Promise<void>
    assertLock: () => void
    readToken: () => Promise<bigint>
    baseline: bigint
    // Receipt of a submitted swap; lets the exit measure its own tx instead of the shared wallet balance.
    readTx?: (digest: string) => Promise<TxReceipt | null>
    lastDigest?: () => string | undefined
    isSigned?: () => boolean
    retryDelayMs?: number
}

const UNWIND_MAX_ATTEMPTS = 12
const UNWIND_MAX_SLICES = 8
// Unsold remainder at or below 1 bp of the received lot counts as dust and does not block the SUI return.
const DUST_DIVISOR = 10000n

export function widenedDexSlippageBps(bps: number) {
    return Math.min(500, Math.max(bps * 2, 300))
}

const message = (error: unknown) => error instanceof Error ? error.message : String(error)
const lockLost = (error: unknown) => message(error).includes('lock_lost')

function logSlice(fields: Record<string, string | number | null>) {
    console.error(JSON.stringify({ timestamp: Date.now(), event: 'unwind_slice', ...fields }))
}

// Path 1 exit after the withdrawal lands: full-size swap, one fresh-quote retry with widened DEX slippage,
// then bounded halving slices. Lock loss aborts immediately; exhaustion throws with the sold and remaining amounts.
export async function exitPath1Unwind(x: UnwindExit) {
    const { plan, input } = x
    const retry = { assertLock: x.assertLock, baseDelayMs: x.retryDelayMs }
    const submitted = () => x.isSigned?.() || x.lastDigest?.()
    let soldRaw = 0n, totalSuiOutRaw = 0n, totalGasMist = 0n, attempts = 0, sliceIndex = 0
    const digests: string[] = []
    let measuredDigests = 0
    const measure = async (digest: string) => {
        if (!x.readTx) return undefined
        try {
            // A just-executed digest can be briefly unindexed; retry a few times before falling back.
            for (let i = 0; i < 5; i++) {
                const receipt = await x.readTx(digest)
                if (receipt) return swapFillFromTxReceipt(receipt, x.owner, plan.coinIn, plan.coinOut)
                await delay(1000)
            }
            return undefined
        } catch { return undefined }
    }
    const dust = input / DUST_DIVISOR
    // Tokens of this lot still on chain, capped at the unsold part of the received lot.
    const remaining = async () => {
        const unsold = input - soldRaw
        // Every counted fill was measured from its own receipt: the shared wallet balance may include concurrent trades.
        if (soldRaw > 0n && measuredDigests === digests.length) return unsold > 0n ? unsold : 0n
        const held = await withPreSignRetry(() => x.readToken(), { ...retry, stage: 'unwind_balance' }) - x.baseline
        if (held < unsold - dust) throw Error('unwind_balance_mismatch')
        return held < unsold ? (held > 0n ? held : 0n) : unsold
    }
    const detail = (reason: string, left: bigint) =>
        reason + ' soldRaw=' + soldRaw + ' remainingRaw=' + left + ' suiReceivedRaw=' + totalSuiOutRaw
    async function attempt(amount: bigint, dexSlippageBps: number) {
        attempts++
        sliceIndex++
        let fill: Fill, measured: Measured | undefined
        try {
            fill = await withPreSignRetry(async () => {
                x.assertLock()
                await x.ensureGas()
                const unwind = await unwindSwap({ ...plan, dexSlippageBps }, amount, x.unwindBps, x.marketData)
                x.assertLock()
                return x.execute({
                    kind: 'swap', owner: x.owner, recipient: x.owner, completeRoute: unwind.completeRoute, coinIn: plan.coinIn,
                    coinOut: plan.coinOut, amountRaw: amount, minOutRaw: unwind.minOutRaw,
                    funding: 'addressBalance', protocols: plan.quote.protocols, poolId: plan.quote.poolId
                })
            }, { ...retry, stage: 'unwind_swap', isSigned: () => !!submitted(), shouldRetry: () => !submitted() })
            measured = fill.digest ? await measure(fill.digest) : undefined
        } catch (error) {
            // The swap may have landed even though verification rejected it (e.g. Aftermath fee credit above 20 bps).
            const digest = x.lastDigest?.()
            measured = digest && !digests.includes(digest) ? await measure(digest) : undefined
            if (!measured || !digest) throw error
            fill = { output: measured.suiReceivedRaw, gas: measured.gasMist, digest }
        }
        if (!(fill.output > 0n)) throw Error('unwind_zero_output')
        soldRaw += measured ? (measured.soldRaw < amount ? measured.soldRaw : amount) : amount
        totalSuiOutRaw += measured ? measured.suiReceivedRaw : fill.output
        totalGasMist += fill.gas
        if (fill.digest) digests.push(fill.digest)
        if (measured) measuredDigests++
        return { fill: measured ? { ...fill, output: measured.suiReceivedRaw } : fill, dexSlippageBps }
    }
    const log = (amount: bigint, outcome: string, left: bigint, extra: { fill?: Fill; dexSlippageBps: number; reason?: string }) =>
        logSlice({
            sliceIndex, inputRaw: String(amount), outRaw: extra.fill ? String(extra.fill.output) : null,
            gasMist: extra.fill ? String(extra.fill.gas) : null, dexSlippageBps: extra.dexSlippageBps,
            txDigest: extra.fill?.digest ?? null, remainingRaw: String(left), outcome, reason: extra.reason ?? null
        })
    const done = async () => {
        const left = await remaining()
        if (totalSuiOutRaw > 0n && left <= dust)
            return { output: totalSuiOutRaw, gas: totalGasMist, digest: digests.at(-1), digests, soldRaw, remainingRaw: left }
        throw Error(detail('unwind_exit_exhausted', left))
    }
    const fail = async (error: unknown, amount: bigint, dexSlippageBps: number, outcome: string) => {
        if (lockLost(error)) throw error
        // Neither widening nor splitting may replay an uncertain submission or restart an exhausted network retry budget.
        if (submitted() || isTransientPreSignError(error)) {
            if (!soldRaw || message(error).includes('soldRaw=')) throw error
            throw Error(detail(message(error), input - soldRaw))
        }
        const left = await remaining().catch(readError => {
            if (lockLost(readError) || isTransientPreSignError(readError)) throw readError
            return input - soldRaw
        })
        log(amount, outcome, left, { dexSlippageBps, reason: message(error).slice(0, 120) })
        // A gas reserve breach stops the exit; with nothing sold the original reason is kept for the ledger.
        if (message(error) === 'insufficient_sui_gas_reserve' && soldRaw === 0n) throw error
        if (message(error) === 'unwind_balance_mismatch' || message(error) === 'insufficient_sui_gas_reserve')
            throw Error(detail(message(error), left))
        return left
    }

    // Step 1: full size, then one fresh quote with widened per-transaction DEX slippage.
    let left = input
    try {
        const ok = await attempt(input, plan.dexSlippageBps)
        log(input, 'filled', input - soldRaw, ok)
        return await done()
    } catch (error) {
        left = await fail(error, input, plan.dexSlippageBps, 'retry')
    }
    const widened = widenedDexSlippageBps(plan.dexSlippageBps)
    if (left > dust && attempts < UNWIND_MAX_ATTEMPTS) {
        try {
            const ok = await attempt(left, widened)
            log(left, 'filled', await remaining(), ok)
            return await done()
        } catch (error) {
            left = await fail(error, left, widened, 'split')
        }
    }

    // Step 2: split the remainder into 2, 4, up to 8 slices; a failed slice halves again, a filled slice keeps its size.
    let slices = 2
    let sliceSize = left / BigInt(slices)
    while (left > dust && attempts < UNWIND_MAX_ATTEMPTS && slices <= UNWIND_MAX_SLICES) {
        const amount = sliceSize > 0n && sliceSize < left ? sliceSize : left
        try {
            const ok = await attempt(amount, widened)
            left = await remaining()
            log(amount, 'filled', left, ok)
        } catch (error) {
            left = await fail(error, amount, widened, slices < UNWIND_MAX_SLICES ? 'split' : 'failed')
            slices *= 2
            sliceSize = left / BigInt(slices)
            continue
        }
        if (sliceSize <= 0n) break
    }
    try {
        return await done()
    } catch (error) {
        if (lockLost(error)) throw error
        const rest = input - soldRaw
        log(0n, 'failed', rest, { dexSlippageBps: widened, reason: message(error).slice(0, 120) })
        throw error instanceof Error && message(error).includes('soldRaw=') ? error : Error(detail(message(error), rest))
    }
}
