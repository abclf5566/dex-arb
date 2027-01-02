import { outcomeRecord } from '../../core/outcome.ts'
import { accountTotal } from '../../cex/baseExchange.ts'
import type { ExchangePort } from '../../core/ports.ts'
import { normalizeSuiHexAddress } from '../sui/walletKey.ts'
import { decimal, raw } from './amounts.ts'
import { ExchangeError, redactErrorMessage } from '../../cex/errors.ts'
import { isRateLimitError, rateLimitBackoffMs, defaultSleep } from '../../cex/rateLimiter.ts';
import { clientOid } from '../../core/ledger.ts'
import { setTimeout as delay } from 'node:timers/promises';
import { SUI_TOKEN, toRawUnits } from "../../strategies/kucoin-sui-arb/tokens.ts";
import type { readBalance } from './suiSwapAdapter.ts'

export function executionFailureInfo(error: unknown) {
    const message = redactErrorMessage(error) || 'unknown_error'
    if (message.startsWith('path2_sell_floor_unfilled')) return { reason: 'path2_sell_floor_unfilled', detail: message }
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
    return {
        ...(includeSui ? {kucoinSui: await accountTotal(k, 'SUI')} : {}),
        usdt: await accountTotal(k, 'USDT'),
        token: await accountTotal(k, currency),
        sui: await balance(owner, SUI_TOKEN.coinType),
        target: await balance(owner, coinType)
    }
}

type Snapshot = Awaited<ReturnType<typeof takeSnapshot>>

function serializeSnapshot(snapshot: Snapshot) {
    return Object.fromEntries(Object.entries(snapshot).map(([key, value]) => [key, String(value)]))
}

export interface SpotCreditWait { timeoutMs?: number; intervalMs?: number }

// singleAccount venues (Gate) can mark a deposit DONE before the spot ledger credits it (54.5 s observed on mainnet).
export const SPOT_CREDIT_WAIT = { timeoutMs: 120_000, intervalMs: 4_000 }

function spotAccount(accounts: Awaited<ReturnType<ExchangePort['getAccounts']>>, currency: string) {
    return accounts.find(a => a.currency === currency && a.type === 'trade')
        ?? accounts.find(a => a.currency === currency && a.type === 'main')
}

export async function moveFunds(k: ExchangePort, assertLock: () => void, interval: number,
    x: Parameters<ExchangePort['innerTransfer']>[0], credit: SpotCreditWait = {}) {
    if (k.singleAccount) {
        const required = raw(x.amount, 18)
        try {
            return await pollUntil(async () => {
                assertLock()
                const spot = spotAccount(await k.getAccounts(x.currency), x.currency)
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
    const moved = await k.innerTransfer(x)
    // Bitget reports a no-op when the destination already holds the amount and the source does not.
    if (moved.orderId === 'bitget-transfer-noop') {
        if (await available() >= raw(x.amount, 18)) return
        throw Error('inner_transfer_not_credited')
    }
    for(let i=0;i<4;i++){
        if(await available()>=required)return
        await delay(Math.min(interval,500))
    }
    throw Error('inner_transfer_not_credited')
}

type Withdrawal = Awaited<ReturnType<ExchangePort['listWithdrawals']>>['items'][number];

function checkWithdrawal(item: Withdrawal | undefined) {
    if (item?.status === 'CANCELLED') throw Error('withdrawal_cancelled id=' + item.id)
    if (item?.status === 'FAILURE' || item?.status === 'FAILED') throw Error('withdrawal_failed id=' + item.id)
    return item
}

export async function readWithdrawal(k: ExchangePort, currency: string, start: number, id: string) {
    const { items } = await k.listWithdrawals(currency, start)
    return checkWithdrawal(items.find(x => x.id === id))
}

export function matchesWithdrawal(prior: Withdrawal, currency: string, owner: string, bought: bigint, decimals: number) {
    checkWithdrawal(prior)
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
    if (k.singleAccount) {
        const spot = spotAccount(accounts, 'USDT')
        return raw(spot?.available ?? '0', 18) >= toRawUnits(usd, 18)
    }
    const available = (type: string) => raw(accounts.find(x => x.type === type && x.currency === 'USDT')?.available ?? '0', 18)
    const deficit = toRawUnits(usd, 18) - available('trade')
    if (available('main') < deficit) return false
    if (deficit <= 0n) return true
    await moveFunds(k, beforeTransfer, interval, {
        clientOid: clientOid(id, 'in-usdt'), currency: 'USDT', from: 'main', to: 'trade', amount: decimal(deficit, 18)
    })
    return true
}

export function settlementPnl(overlap:boolean,before:Snapshot,after:Snapshot,mid:number,gasPaid:bigint,usdtDelta:number,suiDelta:bigint,
    loopSuiDelta?:bigint){
    let pnl=overlap?usdtDelta+Number(suiDelta-gasPaid)*mid/1e9:
        Number(after.usdt-before.usdt)/1e18+Number(after.sui-before.sui)*mid/1e9+Number((after.kucoinSui??0n)-(before.kucoinSui??0n))/1e18*mid
    // Path 2 closes SUI -> SUI: profit is the confirmed on-chain SUI receipt minus the SUI spent and gas.
    if(loopSuiDelta!==undefined)pnl=Number(loopSuiDelta)*mid/1e9
    return pnl
}

export function settledRecord(path:1|2,usd:number,returnSuiToCex:boolean,before:Snapshot,after:Snapshot,pnl:number,reference:string,
    gasPaid: bigint, known: Record<string, string>, loopSuiDelta?:bigint){
    if(!Number.isFinite(pnl)||after.target<before.target||after.token<before.token) throw Error('settlement_invariant_failed')
    const { soldRaw, suiReceivedRaw, spentSuiMist, receivedRaw, swapDigest, depositTransferDigest } = known
    const knownMovements: Record<string, string> | undefined = path === 1 ? { soldRaw, suiReceivedRaw }
        : swapDigest ? { spentSuiMist, receivedRaw, swapDigest, depositTransferDigest, gasPaidMist: String(gasPaid) } : undefined
    return outcomeRecord({kind:'settled',realizedUsd:pnl,
        fields:{disposition: path === 2 ? 'replenish_native' : returnSuiToCex ? 'return_to_cex' : 'retain_native',
        before:serializeSnapshot(before),after:serializeSnapshot(after),reference, knownMovements,
        ...(loopSuiDelta!==undefined?{suiDeltaRaw:String(loopSuiDelta)}:{})}},usd)

}
