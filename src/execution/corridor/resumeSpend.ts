import { normalizeSuiId } from './suiPtbBuilder.ts'
import { SUI_TOKEN } from '../../strategies/kucoin-sui-arb/tokens.ts'
import type { TxReceipt } from './suiChecks.ts'
import type { LedgerRecord } from '../../core/ledger.ts'

export async function resumeChainSpend(
    readTx: ((digest: string) => Promise<TxReceipt | null>) | undefined,
    digest: string | undefined,
    owner: string,
) {
    if (!readTx || !digest) throw Error('resume_receipt_unavailable')
    const receipt = await readTx(digest)
    if (!receipt || receipt.status !== 'SUCCESS' || receipt.gasMist === undefined) throw Error('resume_receipt_unavailable')
    const sui = receipt.balanceChanges
        .filter(change => normalizeSuiId(change.owner) === normalizeSuiId(owner) && change.coinType === SUI_TOKEN.coinType)
        .reduce((sum, change) => sum + change.amount, 0n)
    if (sui >= 0n) throw Error('resume_spend_missing')
    const gas = receipt.gasMist
    const spent = -sui - gas
    if (spent <= 0n) throw Error('resume_spend_missing')
    return { spent, gas }
}

// Legacy atomic Path 2 already sent tokens to the exchange. Never send another transfer.
export async function legacyPath2Resume(prior: LedgerRecord[], readTx: Parameters<typeof resumeChainSpend>[0], owner: string) {
    const digest = [...prior].reverse().find(row => row.state === 'sui_deposit_submitted')?.reference
        || [...prior].reverse().find(row => row.state === 'sui_swap_confirmed')?.reference
    if (!digest) throw Error('resume_digest_missing')
    const { spent, gas } = await resumeChainSpend(readTx, digest, owner)
    return { result: { digest, output: 0n, gas }, transfer: { digest, gas: 0n }, spent }
}
