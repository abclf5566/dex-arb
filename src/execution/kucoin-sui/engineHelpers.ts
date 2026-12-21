import { assertValidLiveDepositAddress } from './riskGuard.ts'
import { redactErrorMessage } from "./kucoinPrivateClient.ts";
import {Ledger} from '../../ledger/accounting.ts'
import { utimesSync, mkdirSync, rmdirSync, statSync } from 'node:fs';
import { dirname } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { SUI_TOKEN, toRawUnits } from "../../strategies/kucoin-sui-arb/tokens.ts";
import type { KucoinPrivateClient } from './kucoinPrivateClient.ts'
import type { readBalance } from './suiSwapAdapter.ts'

export function decimal(n: bigint, d: number) {
    if (d === 0) return String(n)
    const s = n.toString().padStart(d + 1, '0');
    return (s.slice(0, -d) + '.' + s.slice(-d)).replace(/0+$/, '').replace(/\.$/, '');
}
export function raw(value: string, d: number) {
    if (!/^\d+(\.\d+)?$/.test(value))
        throw Error();
    const [whole, f = ''] = value.split('.');
    if (/[1-9]/.test(f.slice(d)))
        throw Error();
    return BigInt(whole + f.padEnd(d, '0').slice(0, d));
}

export function acquirePathLock(lockPath: string) {
    const lock = lockPath;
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

export async function resolveLiveDepositAddress(k: KucoinPrivateClient, currency: string, owner: string): Promise<string> {
    const list = await k.getDepositAddress(currency, 'sui');
    const entry = list.find(x => (x.chain?.toLowerCase() === 'sui' || x.chainId?.toLowerCase() === 'sui') &&
        (!x.currency || x.currency === currency) && (x.memo == null || x.memo === ''));
    if (entry) return assertValidLiveDepositAddress(entry.address, owner);
    let address: string | undefined;
    if (typeof k.createDepositAddress === 'function') {
        try {
            const created = await k.createDepositAddress(currency, 'sui');
            if (created?.address && !created.memo && [created.chain, created.chainId].every(v => v == null || v.toLowerCase() === 'sui'))
                address = created.address;
        } catch {
            throw Error('deposit_address_missing');
        }
    }
    if (!address) throw Error('deposit_address_missing');
    return assertValidLiveDepositAddress(address, owner);
}
