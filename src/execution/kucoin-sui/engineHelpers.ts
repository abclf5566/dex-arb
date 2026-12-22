import { normalizeSuiHexAddress } from '../sui/walletKey.ts'
import { assertValidLiveDepositAddress } from './riskGuard.ts'
import { redactErrorMessage } from "./kucoinPrivateClient.ts";
import { clientOid } from './ledger.ts'
import {Ledger} from '../../ledger/accounting.ts'
import { utimesSync, mkdirSync, rmdirSync, statSync } from 'node:fs';
import { dirname } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { SUI_TOKEN, toRawUnits } from "../../strategies/kucoin-sui-arb/tokens.ts";
import type { KucoinPrivateClient } from './kucoinPrivateClient.ts'
import type { Order } from './types.ts'
import type { readBalance } from './suiSwapAdapter.ts'

export function executionFailureInfo(error: unknown) {
    const message = redactErrorMessage(error)
    const known = ['manual_reconcile_required', 'invalid_deposit_address', 'deposit_address_missing',
        'insufficient_sui_gas_reserve', 'inner_transfer_not_credited']
    const reason = known.includes(message) ? message : 'execution_failed'
    return message === reason ? { reason } : { reason, detail: message.slice(0, 480) }
}

export function decimal(n: bigint, d: number) {
    if (d === 0) return String(n)
    const s = n.toString().padStart(d + 1, '0');
    return (s.slice(0, -d) + '.' + s.slice(-d)).replace(/0+$/, '').replace(/\.$/, '');
}
const isDecimal = (value: unknown): value is string => typeof value === 'string' && /^\d+(\.\d+)?$/.test(value);
export function raw(value: string, d: number) {
    if (!isDecimal(value)) throw Error();
    const [whole, f = ''] = value.split('.');
    if (/[1-9]/.test(f.slice(d))) throw Error();
    return BigInt(whole + f.padEnd(d, '0').slice(0, d));
}

export function validateDepositAmount(amount: string, output: bigint, decimals: number, precision?: number) {
    const truncate = precision !== undefined && Number.isInteger(precision) && precision >= 0 && precision < decimals
    const unit = truncate ? 10n ** BigInt(decimals - precision) : 1n
    let creditedRaw: bigint
    try { creditedRaw = raw(amount, decimals) }
    catch { throw Error('deposit_amount_mismatch') }
    if (creditedRaw !== output / unit * unit) throw Error('deposit_amount_mismatch')
    return { amount, creditedRaw }
}

export function acquirePathLock(lock: string) {
    mkdirSync(dirname(lock), { recursive: true });
    const existing = statSync(lock, { throwIfNoEntry: false });
    if (existing) {
        if (!existing.isDirectory() || Date.now() - existing.mtimeMs <= 60000)
            throw Error('concurrent_lock');
        rmdirSync(lock);
    }
    try {
        mkdirSync(lock);
    } catch (err) {
        if ((err as NodeJS.ErrnoException).code === 'EEXIST')
            throw Error('concurrent_lock');
        throw Error(redactErrorMessage(err));
    }
    const acquired = statSync(lock);
    function assertLock(){
        if(statSync(lock,{throwIfNoEntry:false})?.ino!==acquired.ino) throw Error('lock_lost')
        const now=new Date()
        utimesSync(lock,now,now)
    }
    let lost = false
    const pulse = setInterval(() => {
        try { assertLock() }
        catch { lost = true }
    }, 10000)
    function release() {
        clearInterval(pulse)
        if (statSync(lock, { throwIfNoEntry: false })?.ino === acquired.ino)
            rmdirSync(lock);
    }
    return { assertLock, release, isLost: () => lost };
}

export async function pollUntil<T>(read: () => Promise<T | undefined>, timeout: number, interval: number) {
    const deadline = Date.now() + timeout;
    do {
        const value = await read();
        if (value !== undefined)
            return value;
        await delay(interval);
    } while (Date.now() < deadline);
    throw Error();
}

export async function takeSnapshot(k: KucoinPrivateClient, balance: typeof readBalance, owner: string,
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

export function recordAccounting(file: string, status: 'confirmed' | 'failed', txHash: string,
    balanceBefore: number, balanceAfter: number, gasPaid = 0) {
    new Ledger({filePath: file + '.accounting.json'}).record({
        walletId: 'sui-test-01', strategyId: 'kucoin-sui-arb', chain: 'sui', baseAsset: 'USDT',
        txHash, balanceBefore, balanceAfter, gasPaid, gasIncludedInBalances: true, status, dryRun: false
    })
}

export async function moveFunds(k: KucoinPrivateClient, assertLock: () => void, interval: number,
    x: Parameters<KucoinPrivateClient['innerTransfer']>[0]) {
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

export const validOrderId = (id: unknown) => typeof id === 'string' && id.trim() !== '';

export function assertIocMetadata(snap: Order, oid: string, symbol: string, side: string, orderId?: string) {
    // A reused order's lookup supplies the ID that all subsequent polls must match.
    const invalidId = orderId === undefined ? !validOrderId(snap.id) : 'id' in snap && snap.id !== orderId;
    if (('timeInForce' in snap && snap.timeInForce !== 'IOC') || ('type' in snap && snap.type !== 'limit') ||
        ('clientOid' in snap && snap.clientOid !== oid) || invalidId ||
        ('symbol' in snap && snap.symbol !== symbol) || ('side' in snap && snap.side !== side)) throw Error('ioc_metadata_mismatch');
}

const isZeroDecimal = (value: unknown) => typeof value === 'string' && /^0+(?:\.0+)?$/.test(value);

export function trackOrderFills(prior: Order | null, size: string, d: number, buy: boolean) {
    const expected = raw(size, d);
    // Active polls can corroborate a reused order's size, but cannot establish it alone.
    const needsTerminalSize = prior !== null && prior.size === undefined;
    let reportedSize = prior === null ? expected : undefined;
    let filled = 0n, sawFundsOrFee = false;

    function observe(snap: Order) {
        if (snap.size !== undefined) {
            const value = raw(snap.size, d);
            if (reportedSize !== undefined && value !== reportedSize) throw Error('order_size_mismatch');
            if (value <= 0n) throw Error('order_size_invalid');
            reportedSize = value;
            if (filled > value) throw Error('order_size_exceeded');
        }
        if ('dealSize' in snap) {
            const value = raw(snap.dealSize, d);
            if (reportedSize !== undefined && value > reportedSize) throw Error('order_size_exceeded');
            if (value < filled) throw Error('ioc_fill_mismatch');
            filled = value;
        }
        sawFundsOrFee ||= ('dealFunds' in snap && !isZeroDecimal(snap.dealFunds)) || ('fee' in snap && !isZeroDecimal(snap.fee));
    }

    function finish(fill: Order) {
        if (needsTerminalSize && fill.size === undefined) throw Error('order_size_missing');
        if (!('dealSize' in fill)) throw Error('ioc_fill_mismatch');
        observe(fill);
        if (!buy && (reportedSize !== expected || filled !== expected)) throw Error('sell_fill_mismatch');
        if (!isDecimal(fill.fee)) throw Error('invalid_order_fee');
        if (!isDecimal(fill.dealFunds)) throw Error('invalid_order_funds');
        if (filled === 0n && sawFundsOrFee) throw Error('ioc_fill_mismatch');
        return filled;
    }
    if (prior !== null) observe(prior);
    return { observe, finish };
}

export function orderBounds(price:number, buy:boolean, slippage:number, tick:bigint, lot:bigint,
    usd:number, d:number, takerFeeBps:number, tokens?:string) {
    const limit = price * (1 + (buy ? 1 : -1) * slippage / 10000);
    // Zero slippage receives a snapped price. Recover its raw integer before directional tick rounding.
    const bound = BigInt((slippage === 0 ? Math.round : buy ? Math.floor : Math.ceil)(limit * 1e10));
    const cap = (buy ? bound : bound + tick - 1n) / tick * tick;
    const effectiveBudgetRaw = toRawUnits(usd, 10 + d) * 10000n / BigInt(10000 + takerFeeBps);
    if (cap <= 0n) throw Error();
    const sizeRaw = tokens !== undefined ? raw(tokens, d) / lot * lot : effectiveBudgetRaw / cap / lot * lot;
    const size = decimal(sizeRaw, d);
    if (sizeRaw <= 0n)
        throw Error();
    return { cap, size }
}

type Withdrawal = Awaited<ReturnType<KucoinPrivateClient['listWithdrawals']>>['items'][number];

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
    const entry = list.find(x => (x.chain?.toLowerCase() === 'sui' || x.chainId?.toLowerCase() === 'sui') &&
        (!x.currency || x.currency === currency) && (x.memo == null || x.memo === ''));
    if (entry) return assertValidLiveDepositAddress(entry.address, owner);
    let address: string | undefined;
    if (typeof k.createDepositAddress === 'function') {
        try {
            const created = await k.createDepositAddress(currency, 'sui');
            if (created?.address && !created.memo && (!('currency' in created) || created.currency === currency) &&
                [created.chain, created.chainId].every(v => v == null || v.toLowerCase() === 'sui'))
                address = created.address;
        } catch {
            throw Error('deposit_address_missing');
        }
    }
    if (!address) throw Error('deposit_address_missing');
    return assertValidLiveDepositAddress(address, owner);
}

export async function fundUsdtTrade(k: KucoinPrivateClient, usd: number, id: string, interval: number, beforeTransfer: () => void) {
    const accounts = await k.getAccounts('USDT')
    const available = (type: string) => raw(accounts.find(x => x.type === type && x.currency === 'USDT')?.available ?? '0', 12)
    const deficit = toRawUnits(usd, 12) - available('trade')
    if (deficit <= 0n) return true
    if (available('main') < deficit) return false
    await moveFunds(k, beforeTransfer, interval, {
        clientOid: clientOid(id, 'in-usdt'), currency: 'USDT', from: 'main', to: 'trade', amount: decimal(deficit, 12)
    })
    return true
}
