import type { ExchangePort } from '../../core/ports.ts'
import { normalizeSuiHexAddress } from '../sui/walletKey.ts'
import { assertValidLiveDepositAddress } from './riskGuard.ts'
import { decimal, raw } from './amounts.ts'
export { decimal, raw, validateDepositAmount } from './amounts.ts'
export { assertIocMetadata, orderBounds, trackOrderFills, validOrderId } from './kucoinOrder.ts'
import { redactErrorMessage } from "./kucoinPrivateClient.ts";
import { isKucoinRateLimitError, rateLimitBackoffMs, defaultSleep } from './kucoinRateLimit.ts';
import { clientOid } from './ledger.ts'
import {Ledger} from '../../ledger/accounting.ts'
import { setTimeout as delay } from 'node:timers/promises';
import { SUI_TOKEN, toRawUnits } from "../../strategies/kucoin-sui-arb/tokens.ts";
import type { KucoinPrivateClient } from './kucoinPrivateClient.ts'
import type { readBalance } from './suiSwapAdapter.ts'

export function executionFailureInfo(error: unknown) {
    const message = redactErrorMessage(error)
    const known = ['token_transfer_disabled','sui_withdraw_disabled','sui_deposit_disabled','withdrawal_terms_changed',
        'manual_reconcile_required', 'invalid_deposit_address', 'deposit_address_missing',
        'insufficient_sui_gas_reserve', 'inner_transfer_not_credited', 'swap_output_below_minimum']
    const reason = message.startsWith('deposit_address_missing code=') ? 'deposit_address_missing'
        : known.includes(message) ? message : 'execution_failed'
    return message === reason ? { reason } : { reason, detail: message.slice(0, 480) }
}

export { acquirePathLock } from '../../core/concurrency.ts'

// Transient KuCoin 429/429000/429001 reads back off exponentially inside the deadline instead of failing the trade.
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
            if (!isKucoinRateLimitError(error)) throw error;
            wait = rateLimitBackoffMs(limited++);
        }
        const remaining = deadline - Date.now();
        if (remaining <= 0) break;
        await sleep(Math.min(wait, remaining));
    } while (Date.now() < deadline);
    throw Error();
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

export async function moveFunds(k: ExchangePort, assertLock: () => void, interval: number,
    x: Parameters<ExchangePort['innerTransfer']>[0]) {
    if (k.singleAccount) {
        assertLock()
        const spot = (await k.getAccounts(x.currency)).find(a => a.currency === x.currency && a.type === 'trade')
        if (!spot || raw(spot.available,18) < raw(x.amount,18)) throw Error('spot_credit_missing')
        return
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

export async function resolveLiveDepositAddress(k: KucoinPrivateClient, currency: string, owner: string): Promise<string> {
    const list = await k.getDepositAddress(currency, 'sui');
    const entry = list.find(x => (x.chainId ?? x.chain)?.toLowerCase() === 'sui' && (x.to ?? 'main').toLowerCase() === 'main' &&
        (!x.currency || x.currency === currency) && (x.memo == null || x.memo === ''));
    if (entry) return assertValidLiveDepositAddress(entry.address, owner);
    let address: string | undefined;
    if (typeof k.createDepositAddress === 'function') {
        try {
            const created = await k.createDepositAddress(currency, 'sui');
            if (created?.address && !created.memo && (created.to ?? 'main').toLowerCase() === 'main' &&
                (!('currency' in created) || created.currency === currency) &&
                [created.chain, created.chainId].every(v => v == null || v.toLowerCase() === 'sui'))
                address = created.address;
        } catch (error) {
            const code = /\bcode=([0-9]+)\b/.exec(redactErrorMessage(error))
            throw Error('deposit_address_missing' + (code ? ' code=' + code[1] : ''));
        }
    }
    if (!address) throw Error('deposit_address_missing');
    return assertValidLiveDepositAddress(address, owner);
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
