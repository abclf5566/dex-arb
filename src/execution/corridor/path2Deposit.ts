import type { LedgerRecord } from '../../core/ledger.ts'
import { SUI_TOKEN, canonicalCoinTypeMatches } from '../../strategies/kucoin-sui-arb/tokens.ts'
import { decimal } from './amounts.ts'
import { assertValidLiveDepositAddress } from './riskGuard.ts'
import { executionFailureInfo } from './engineHelpers.ts'
import { resumeChainSpend } from './resumeSpend.ts'
import { normalizeSuiId } from './suiPtbBuilder.ts'
import { verifyEffects, type TxReceipt } from './suiChecks.ts'
import { executeSui } from './suiSwapAdapter.ts'
import type { Effects, SuiAdapter, Swap } from './types.ts'

type RecordFn = (state: LedgerRecord['state'], extra?: Partial<LedgerRecord>) => LedgerRecord
type SwapResult = Awaited<ReturnType<typeof executeSui>>
type Reader = (digest: string) => Promise<TxReceipt | null>

export function splitMetadata(rows: LedgerRecord[]) {
    return rows.find(r => r.path === 2 && r.knownMovements?.path2Flow === 'split')
}

export const path2ResumableSwap = (r: Pick<LedgerRecord, 'state' | 'path' | 'knownMovements'>) =>
    r.path === 2 && r.state === 'sui_swap_confirmed' && r.knownMovements?.path2Flow === 'split'

function tokenAmount(changes: Effects['balanceChanges'], owner: string, coin: string) {
    return changes.filter(c => normalizeSuiId(c.owner) === normalizeSuiId(owner) && canonicalCoinTypeMatches(c.coinType, coin))
        .reduce((sum, c) => sum + c.amount, 0n)
}

export function assertSwapExcludesDeposit(bytes: Uint8Array, recipient: string) {
    const address = Buffer.from(normalizeSuiId(recipient).slice(2), 'hex')
    if (Buffer.from(bytes).includes(address)) throw Error('path2_swap_contains_deposit_address')
}

function assertTransfer(intent: Swap, e: Effects) {
    const checked = verifyEffects(intent, e)
    const recipient = normalizeSuiId(intent.recipient), owner = normalizeSuiId(intent.owner)
    const recipients = new Set<string>()
    for (const c of e.balanceChanges) {
        const address = normalizeSuiId(c.owner)
        if (address === owner) {
            if (canonicalCoinTypeMatches(c.coinType, intent.coinIn)) continue
            if (canonicalCoinTypeMatches(c.coinType, SUI_TOKEN.coinType) && c.amount <= 0n) continue
            if (canonicalCoinTypeMatches(c.coinType, SUI_TOKEN.coinType) && checked.gas < 0n) continue
            if (c.amount !== 0n) throw Error('invalid effects: deposit_transfer_mismatch')
        } else if (c.amount !== 0n) {
            if (address !== recipient || !canonicalCoinTypeMatches(c.coinType, intent.coinOut) || c.amount < 0n)
                throw Error('invalid effects: deposit_transfer_mismatch')
            recipients.add(address)
        }
    }
    if (recipients.size !== 1 || checked.output !== intent.amountRaw)
        throw Error('invalid effects: deposit_transfer_mismatch')
    return checked
}

interface Context {
    owner: string; coin: string; recipient: string; decimals: number; spent: bigint
    adapter: SuiAdapter
    build: SuiAdapter['build']
    record: RecordFn
    readTx?: Reader
    known: Record<string, string>
    setInventory: (amount: bigint) => void
    markPending: () => void
}

export function path2Deposit(c: Context, prior: LedgerRecord[], resume: boolean) {
    const meta = resume ? splitMetadata(prior) : undefined
    if (!resume || meta) assertValidLiveDepositAddress(c.recipient, c.owner)
    let open = false
    let recipient = c.recipient
    let latestTransfer: string | undefined
    let unknownSubmission = false
    let failedGas = 0n

    function intent(amount: bigint): Swap {
        return { kind: 'transfer', owner: c.owner, recipient, coinIn: c.coin, coinOut: c.coin,
            amountRaw: amount, minOutRaw: amount, protocols: [], funding: 'addressBalance' }
    }

    async function send(amount: bigint, saved?: { bytes: string; digest: string }) {
        let built: Awaited<ReturnType<SuiAdapter['build']>> | undefined
        const base = c.adapter
        const wrapped: SuiAdapter = {
            ...base,
            build: async i => {
                built = saved
                    ? { bytes: Uint8Array.from(Buffer.from(saved.bytes, 'base64')), onChainMinOutRaw: amount,
                        funding: 'addressBalance', digest: saved.digest }
                    : await c.build(i)
                return built
            },
            simulateTransaction: async bytes => {
                const e = await base.simulateTransaction(bytes)
                assertTransfer(intent(amount), e)
                return e
            },
            onSubmitted: digest => {
                base.onSubmitted?.(digest)
                if (digest !== latestTransfer) {
                    latestTransfer = digest
                    unknownSubmission = false
                    c.record('deposit_transfer_pending', { reference: digest, knownMovements: {
                        depositTransferDigest: digest,
                        ...(built ? { transferBytes: Buffer.from(built.bytes).toString('base64') } : {}),
                    } })
                }
            },
        }
        beforeSignCheck = e => { assertTransfer(intent(amount), e) }
        beforeSign = () => {
            latestTransfer = built?.digest
            unknownSubmission = !latestTransfer
            c.markPending()
            c.record('deposit_transfer_pending', {
                ...(latestTransfer ? { reference: latestTransfer } : {}),
                knownMovements: {
                    ...(latestTransfer ? { depositTransferDigest: latestTransfer } : {}),
                    transferBytes: Buffer.from(built!.bytes).toString('base64'),
                },
            })
        }
        try {
            const result = await executeSui(intent(amount), wrapped, true)
            assertTransfer(intent(amount), { success: true, digest: result.digest,
                gasEffects: result.gasEffects, balanceChanges: result.balanceChanges })
            latestTransfer = result.digest
            return result
        } finally {
            beforeSign = undefined
            beforeSignCheck = undefined
        }
    }

    let beforeSign: (() => void) | undefined
    let beforeSignCheck: ((e: Effects) => void) | undefined

    function finish(digest: string | undefined) {
        if (!digest) throw Error('missing digest')
        const already = prior.some(r => r.state === 'sui_deposit_submitted' && r.reference === digest)
        if (!already) c.record('sui_deposit_submitted', { reference: digest })
        open = false
        c.known.depositTransferDigest = digest
    }

    return {
        isSplit: !resume || !!meta,
        recipient: () => recipient,
        beforeSign: () => beforeSign?.(),
        beforeSignCheck: (e: Effects) => beforeSignCheck?.(e),
        async initial(swap: SwapResult, startTransfer: () => void) {
            const amount = tokenAmount(swap.balanceChanges, c.owner, c.coin)
            open = true
            startTransfer()
            c.known.spentSuiMist = String(c.spent)
            c.known.receivedRaw = String(amount)
            c.known.swapGasMist = String(swap.gas)
            c.known.swapDigest = swap.digest ?? ''
            c.setInventory(amount)
            const info = { path2Flow: 'split', swapDigest: swap.digest ?? '', receivedRaw: String(amount),
                depositAddress: normalizeSuiId(recipient), swapGasMist: String(swap.gas), spentSuiMist: String(c.spent) }
            if (!swap.digest || amount <= 0n) throw Error('path2_swap_receipt_invalid')
            if (swap.balanceChanges.some(x => normalizeSuiId(x.owner) === normalizeSuiId(recipient) && x.amount !== 0n))
                throw Error('path2_swap_contains_deposit_address')
            c.record('sui_swap_confirmed', { reference: swap.digest, knownMovements: info })
            c.record('sui_swap_settled', { reference: swap.digest, knownMovements: info })
            c.markPending()
            const transfer = await send(amount)
            finish(transfer.digest)
            return { result: { ...swap, output: amount }, transfer: { digest: transfer.digest, gas: transfer.gas }, spent: c.spent }
        },
        async resume(startTransfer: () => void) {
            c.markPending()
            startTransfer()
            const info = meta!.knownMovements!
            const swapDigest = info.swapDigest!
            recipient = normalizeSuiId(info.depositAddress!)
            const confirmedDeposit = prior.some(r => r.state === 'sui_deposit_submitted' && !!r.reference)
            open = !confirmedDeposit
            if (!c.readTx) throw Error('resume_receipt_unavailable')
            const first = await c.readTx(swapDigest)
            if (!first || first.status !== 'SUCCESS' || first.gasMist === undefined) throw Error('resume_receipt_unavailable')
            const spend = await resumeChainSpend(async () => first, swapDigest, c.owner)
            const amount = tokenAmount(first.balanceChanges, c.owner, c.coin)
            if (amount <= 0n || String(amount) !== info.receivedRaw) throw Error('resume_swap_amount_mismatch')
            c.known.spentSuiMist = String(spend.spent)
            c.known.receivedRaw = String(amount)
            c.known.swapGasMist = String(spend.gas)
            c.known.swapDigest = swapDigest
            c.setInventory(amount)

            const attempts = new Map<string, string | undefined>()
            for (const row of prior) {
                const d = row.knownMovements?.depositTransferDigest
                if (d) attempts.set(d, row.knownMovements?.transferBytes ?? attempts.get(d))
                else if (row.state === 'deposit_transfer_pending' && !row.reference) unknownSubmission = true
            }
            let absent: { digest: string; bytes?: string } | undefined
            let landed: { digest: string; gas: bigint } | undefined
            for (const [digest, bytes] of attempts) {
                const receipt = await c.readTx!(digest)
                if (!receipt) {
                    if (absent) throw Error('resume_multiple_unknown_transfers')
                    absent = { digest, bytes }
                } else if (receipt.status === 'SUCCESS') {
                    if (landed || receipt.gasMist === undefined) throw Error('resume_transfer_mismatch')
                    assertTransfer(intent(amount), { success: true, digest, gasEffects: { netRaw: receipt.gasMist },
                        balanceChanges: receipt.balanceChanges })
                    landed = { digest, gas: receipt.gasMist }
                } else if (receipt.status === 'FAILURE' && receipt.gasMist !== undefined) {
                    failedGas += receipt.gasMist
                } else throw Error('resume_receipt_unavailable')
            }
            const result = { digest: swapDigest, output: amount, gas: spend.gas }
            if (unknownSubmission) throw Error('resume_transfer_digest_unknown')
            if (landed) {
                if (absent) throw Error('resume_multiple_unknown_transfers')
                c.known.failedTransferGasMist = String(failedGas)
                finish(landed.digest)
                return { result, transfer: { digest: landed.digest, gas: landed.gas + failedGas }, spent: spend.spent }
            }
            if (confirmedDeposit) throw Error('resume_transfer_not_found')
            if (normalizeSuiId(c.recipient) !== recipient) throw Error('resume_deposit_address_changed')
            c.known.failedTransferGasMist = String(failedGas)
            if (absent) latestTransfer = absent.digest
            if (absent && !absent.bytes) throw Error('resume_transfer_bytes_missing')
            // Reuse the identical transaction when it is absent: Sui can execute a given digest only once.
            const transfer = await send(amount, absent ? { bytes: absent.bytes!, digest: absent.digest } : undefined)
                .catch(error => { if (absent && !latestTransfer) latestTransfer = absent.digest; throw error })
            finish(transfer.digest)
            return { result, transfer: { digest: transfer.digest, gas: transfer.gas + failedGas }, spent: spend.spent }
        },
        failure(error: unknown): [LedgerRecord['state'], Partial<LedgerRecord>] | undefined {
            if (!open) return undefined
            const info = executionFailureInfo(error)
            const amount = c.known.receivedRaw
            return ['deposit_transfer_failed', {
                ...info,
                ...(latestTransfer ? { reference: latestTransfer } : {}),
                knownMovements: { ...c.known, path2Flow: 'split', depositAddress: normalizeSuiId(recipient),
                    ...(latestTransfer ? { depositTransferDigest: latestTransfer } : {}) },
                ...(amount !== undefined ? { remainingSize: decimal(BigInt(amount), c.decimals) } : {}),
            }]
        },
    }
}
