import { normalizeSuiId } from './suiPtbBuilder.ts'
import { SUI_TOKEN } from '../../strategies/kucoin-sui-arb/tokens.ts'
import type { TxReceipt } from './suiChecks.ts'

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
