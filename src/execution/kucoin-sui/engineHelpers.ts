import type { ExchangePort } from '../../core/ports.ts'
import { normalizeSuiHexAddress } from '../sui/walletKey.ts'
import { decimal, raw } from './amounts.ts'
import { ExchangeError, redactErrorMessage } from '../../cex/errors.ts'
import { isRateLimitError, rateLimitBackoffMs, defaultSleep } from '../../cex/rateLimiter.ts';
import { clientOid } from '../../core/ledger.ts'
import {Ledger} from '../../ledger/accounting.ts'
import { setTimeout as delay } from 'node:timers/promises';
import { SUI_TOKEN, toRawUnits } from "../../strategies/kucoin-sui-arb/tokens.ts";
import type { readBalance } from './suiSwapAdapter.ts'
import { failedTxGasOnlyDelta, type TxReceipt } from './suiChecks.ts'
import { SellIncompleteError } from '../../cex/marketOrder.ts'

export function executionFailureInfo(error: unknown) {
    const message = redactErrorMessage(error)
    const known = ['token_transfer_disabled','sui_withdraw_disabled','sui_deposit_disabled','withdrawal_terms_changed',
        'manual_reconcile_required', 'invalid_deposit_address', 'deposit_address_missing',
        'insufficient_sui_gas_reserve', 'inner_transfer_not_credited', 'swap_output_below_minimum']
    const reason = message.startsWith('deposit_address_missing code=') ? 'deposit_address_missing'
        : known.includes(message) ? message : 'execution_failed'
    return message === reason ? { reason } : { reason, detail: message.slice(0, 480) }
}

// A CCXT read already consumed its retry budget. Only back off here for an unhandled limiter response.
// Gate SUI withdrawals sit in EXTPEND ~11 min on mainnet (651 s and 645 s observed), so polling defaults to 20 min.
export const DEFAULT_POLL_TIMEOUT_MS = 1_200_000

export async function pollUntil<T>(read: () => Promise<T | undefined>, timeout: number, interval: number,
    sleep: (ms: number) => Promise<unknown> = defaultSleep) {
    const deadline = Date.now() + timeout;
    let limited = 0;
    do {
        let wait = interval;
        try {
            const value = await read();
            if (value !== undefined)
                return value;
            limited = 0;
        } catch (error) {
            if (error instanceof ExchangeError || !isRateLimitError(error)) throw error;
            wait = rateLimitBackoffMs(limited++);
        }
        const remaining = deadline - Date.now();
        if (remaining <= 0) break;
        await sleep(Math.min(wait, remaining));
    } while (Date.now() < deadline);
    throw Error('poll_timeout');
}

export async function takeSnapshot(k: ExchangePort, balance: typeof readBalance, owner: string,
    currency: string, coinType: string, includeSui: boolean) {
    async function total(symbol: string) {
        const accounts = await k.getAccounts(symbol)
        return accounts.filter(a => a.currency === symbol && ['main', 'trade'].includes(a.type))
            .reduce((sum, a) => sum + raw(a.balance ?? a.available, 18), 0n)
    }
    return {
        ...(includeSui ? {kucoinSui: await total('SUI')} : {}),
        usdt: await total('USDT'),
        token: await total(currency),
        sui: await balance(owner, SUI_TOKEN.coinType),
        target: await balance(owner, coinType)
    }
}

type Snapshot = Awaited<ReturnType<typeof takeSnapshot>>

export function serializeSnapshot(snapshot: Snapshot) {
    return Object.fromEntries(Object.entries(snapshot).map(([key, value]) => [key, String(value)]))
}

export function snapshotValueUsd(x: Snapshot, mid: number) {
    return Number(x.usdt) / 1e18 + Number(x.sui) * mid / 1e9 + Number(x.kucoinSui ?? 0n) / 1e18 * mid
}

export function recordAccounting(file: string, corridorId: string, status: 'confirmed' | 'failed', txHash: string,
    balanceBefore: number, balanceAfter: number, gasPaid = 0) {
    new Ledger({filePath: file + '.accounting.json'}).record({
        walletId: 'sui-test-01', strategyId: corridorId + '-arb', chain: 'sui', baseAsset: 'USDT',
        txHash, balanceBefore, balanceAfter, gasPaid, gasIncludedInBalances: true, status, dryRun: false
    })
}

export interface SpotCreditWait { timeoutMs?: number; intervalMs?: number }

// singleAccount venues (Gate) can mark a deposit DONE before the spot ledger credits it (54.5 s observed on mainnet).
export const SPOT_CREDIT_WAIT = { timeoutMs: 120_000, intervalMs: 4_000 }

export async function moveFunds(k: ExchangePort, assertLock: () => void, interval: number,
    x: Parameters<ExchangePort['innerTransfer']>[0], credit: SpotCreditWait = {}) {
    if (k.singleAccount) {
        const required = raw(x.amount, 18)
        try {
            return await pollUntil(async () => {
                assertLock()
                const spot = (await k.getAccounts(x.currency)).find(a => a.currency === x.currency && a.type === 'trade')
                return spot && raw(spot.available, 18) >= required ? spot : undefined
            }, credit.timeoutMs ?? SPOT_CREDIT_WAIT.timeoutMs, credit.intervalMs ?? SPOT_CREDIT_WAIT.intervalMs)
        } catch (error) {
            if (error instanceof Error && error.message === 'poll_timeout') throw Error('spot_credit_missing')
            throw error
        }
    }
    const available=async()=>raw((await k.getAccounts(x.currency)).find(a=>a.currency===x.currency&&a.type===x.to)?.available??'0',18)
    const required=await available()+raw(x.amount,18)
    assertLock()
    await k.innerTransfer(x)
    for(let i=0;i<4;i++){
        if(await available()>=required)return
        await delay(Math.min(interval,500))
    }
    throw Error('inner_transfer_not_credited')
}

type Withdrawal = Awaited<ReturnType<ExchangePort['listWithdrawals']>>['items'][number];

export function matchesWithdrawal(prior: Withdrawal, currency: string, owner: string, bought: bigint, decimals: number) {
    try {
        return typeof prior.id === 'string' && prior.id.trim() !== '' && prior.currency === currency &&
            typeof prior.address === 'string' && normalizeSuiHexAddress(prior.address) === owner &&
            (!('chain' in prior) || prior.chain === 'sui') &&
            ['PENDING', 'PROCESSING', 'WALLET_PROCESSING', 'SUCCESS'].includes(prior.status) &&
            raw(prior.amount, decimals) === bought;
    } catch {
        return false;
    }
}

export function matchesDepositDigest(walletTxId: string, digest: string) {
    return walletTxId === digest || (walletTxId?.startsWith(digest + ':') && /^\d+$/.test(walletTxId.slice(digest.length + 1)))
}

export async function fundUsdtTrade(k: ExchangePort, usd: number, id: string, interval: number, beforeTransfer: () => void) {
    const accounts = await k.getAccounts('USDT')
    const available = (type: string) => raw(accounts.find(x => x.type === type && x.currency === 'USDT')?.available ?? '0', 18)
    const deficit = toRawUnits(usd, 18) - available('trade')
    if (available('main') < deficit) return false
    if (deficit <= 0n) return true
    await moveFunds(k, beforeTransfer, interval, {
        clientOid: clientOid(id, 'in-usdt'), currency: 'USDT', from: 'main', to: 'trade', amount: decimal(deficit, 18)
    })
    return true
}

// Failure accounting from known movements: a definitive on-chain FAILURE that moved only owner gas is aborted with the
// gas delta; an exhausted partial CEX sell keeps manual reconciliation but records real proceeds and remaining inventory.
export async function knownFailureOutcome(error: unknown, digest: string | undefined,
    readTx: ((digest: string) => Promise<TxReceipt | null>) | undefined, owner: string, mid: number, usd: number, loss: number) {
    const partial = error instanceof SellIncompleteError ? error : undefined
    if (partial) {
        const proceeds = Number(partial.proceedsRaw) / 1e18
        const realizedUsd = proceeds - usd
        return { aborted: false, realizedUsd, extra: { realizedUsd, realizedBps: realizedUsd / usd * 10000,
            netUsdt: decimal(partial.proceedsRaw, 18), remainingSize: decimal(partial.remainingRaw, partial.decimals) } }
    }
    if (digest && readTx) {
        let receipt: TxReceipt | null = null
        for (let i = 0; i < 5 && !receipt; i++) {
            if (i > 0) await delay(1000)
            receipt = await readTx(digest).catch(() => null)
        }
        const gasDelta = receipt ? failedTxGasOnlyDelta(receipt, owner) : undefined
        if (gasDelta !== undefined) {
            const realizedUsd = Number(gasDelta) * mid / 1e9
            return { aborted: true, realizedUsd, extra: { reason: 'onchain_tx_failed_gas_only', reference: digest,
                realizedUsd, realizedBps: realizedUsd / usd * 10000 } }
        }
    }
    return { aborted: false, realizedUsd: loss, extra: { realizedUsd: loss, realizedBps: loss / usd * 10000 } }
}
