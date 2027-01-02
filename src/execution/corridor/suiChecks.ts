import { countRequest } from '../../core/latencyLog.ts'
import { withRedactedErrors } from '../../cex/errors.ts';
import { DEFAULT_POLL_TIMEOUT_MS } from './engineHelpers.ts';
import { tagServiceError } from './preSignRetry.ts';
import { setTimeout as delay } from 'node:timers/promises';
import { SUI_TOKEN, canonicalCoinTypeMatches } from '../../strategies/kucoin-sui-arb/tokens.ts';
import type { fetchAftermathQuote } from '../../strategies/kucoin-sui-arb/clients.ts'
import type { AtomicIntent } from '../../core/ports.ts'

export interface Swap extends AtomicIntent { funding: 'addressBalance' }

export interface Effects {
    success: boolean;
    digest?: string;
    gasEffects: {
        /** Signed net gas in MIST, negative when storage rebates exceed costs. */
        netRaw: bigint;
        computationCost?: bigint;
        storageCost?: bigint;
        storageRebate?: bigint;
    };
    balanceChanges: {
        owner: string;
        coinType: string;
        amount: bigint;
    }[];
}

export interface SuiAdapter {
    build: (intent: Swap, quote?: typeof fetchAftermathQuote) => Promise<{
        bytes: Uint8Array;
        onChainMinOutRaw: bigint;
        digest?: string;
        funding: 'addressBalance';
    }>;
    simulateTransaction: (bytes: Uint8Array, signal?: AbortSignal) => Promise<Effects>;
    onSubmitted?: (digest: string, effects: Effects) => void;
    waitForTransaction?: (digest: string) => Promise<void>;
    signAndExecute: (bytes: Uint8Array) => Promise<Effects>;
}

type BalanceBreakdown = { totalBalance: bigint; coinBalance: bigint; addressBalance: bigint };

async function graphqlRequest<T>(call: () => Promise<T>, body=false) {
    try {
        return await call();
    } catch (error) {
        if (body) countRequest('graphql',0,error)
        throw tagServiceError('sui-graphql', error);
    }
}

async function fetchBalance<K extends keyof BalanceBreakdown>(address: string, type: string, fields: K[]) {
    const query = `query($address:SuiAddress!,$type:String!){address(address:$address){balance(coinType:$type){${fields.join(' ')}}}}`;
    const res = await graphqlRequest(() => fetch('https://graphql.mainnet.sui.io/graphql', {
        method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({
            query, variables: { address, type }
        }), signal: AbortSignal.timeout(10000)
    }));
    const json = await graphqlRequest(() => res.json(),true);
    const balance = json?.data?.address?.balance;
    const result = {} as Record<K, bigint>;
    for (const field of fields) {
        const value = balance?.[field];
        if (!res.ok || json?.errors || typeof value !== 'string' || !/^\d+$/.test(value)) {
            const code = json?.errors?.[0]?.extensions?.code ?? json?.errors?.[0]?.message?.slice(0, 60);
            throw Error('balance unavailable (status=' + res.status + (code ? ', code=' + String(code).slice(0, 60) : '') + ')');
        }
        result[field] = BigInt(value);
    }
    return result;
}

export const readBalance = withRedactedErrors(async function readBalance(address: string, type: string) {
    return (await fetchBalance(address, type, ['totalBalance'])).totalBalance;
});

export const readBalanceBreakdown = withRedactedErrors(async function readBalanceBreakdown(address: string, type: string) {
    return fetchBalance(address, type, ['totalBalance', 'coinBalance', 'addressBalance']);
});

export const pollReceipt = withRedactedErrors(async function pollReceipt(read: () => Promise<bigint>, baseline: bigint,
            minExpectedRaw: bigint, timeout: number = DEFAULT_POLL_TIMEOUT_MS, interval: number = 3000,
            checkWithdrawal?: () => Promise<unknown>) {
    const end = Date.now() + timeout;
    do {
        const [balance, receipt] = await Promise.all([read(), checkWithdrawal?.()])
        if (typeof receipt === 'bigint' && receipt >= minExpectedRaw) return receipt;
        const delta = balance - baseline;
        if (delta >= minExpectedRaw)
            return delta;
        await delay(interval);
    } while (Date.now() < end);
    throw Error('receipt timeout');
});

import {normalizeCoinType,normalizeSuiId} from './suiPtbBuilder.ts'
export const MAX_GAS_MIST = 100_000_000n;
export function selectSuiFunding(b: BalanceBreakdown, amountRaw: bigint): 'addressBalance' | 'gas' {
    if (b.addressBalance >= amountRaw) return 'addressBalance';
    if (b.coinBalance > 0n && b.totalBalance >= amountRaw + MAX_GAS_MIST) return 'gas';
    throw Error('insufficient_balance');
}

export function verifyEffects(intent: Swap, e: Effects) {
    if (!e.success) throw Error('invalid effects: tx_failed');
    const gas = e.gasEffects.netRaw;
    const owner = normalizeSuiId(intent.owner), recipient = normalizeSuiId(intent.recipient);
    const isInSui = canonicalCoinTypeMatches(intent.coinIn, SUI_TOKEN.coinType);
    // The owner's SUI delta includes signed gas. Remove it once from the relevant swap leg.
    const spent = -ownerDelta(e, owner, intent.coinIn) - (isInSui ? gas : 0n);
    let output = ownerDelta(e, recipient, intent.coinOut);
    if (intent.kind === 'swap') {
        if (owner === recipient && canonicalCoinTypeMatches(intent.coinOut, SUI_TOKEN.coinType)) output += gas;
        if (spent <= 0n || spent > intent.amountRaw) throw Error('invalid effects: spent_input_mismatch');
        if (output < intent.minOutRaw) throw Error('swap_output_below_minimum');
    } else {
        if (spent !== intent.amountRaw) throw Error('invalid effects: spent_input_mismatch');
        if (owner === recipient || !canonicalCoinTypeMatches(intent.coinIn, intent.coinOut)
            || output !== intent.amountRaw || output < intent.minOutRaw
            || (!isInSui && ownerDelta(e, owner, SUI_TOKEN.coinType) !== -gas))
            throw Error('invalid effects: transfer_mismatch');
        for (const change of e.balanceChanges) {
            if (change.amount === 0n) continue;
            const address = normalizeSuiId(change.owner);
            const transferCoin = canonicalCoinTypeMatches(change.coinType, intent.coinIn);
            if (address === owner && (transferCoin || canonicalCoinTypeMatches(change.coinType, SUI_TOKEN.coinType))) continue;
            if (address === recipient && transferCoin && change.amount > 0n) continue;
            throw Error('invalid effects: unexpected_credit');
        }
    }
    return { spent, output, gas, digest: e.digest, gasEffects: e.gasEffects, balanceChanges: e.balanceChanges };
}

export type TxReceipt = {
    status: string;
    balanceChanges: { owner: string; coinType: string; amount: bigint }[];
    gasMist?: bigint;
};

export function normalizeSuiTxDigest(value: unknown): string | undefined {
    if (typeof value !== 'string') return undefined;
    const trimmed = value.trim().replace(/:\d+$/, '');
    return /^[1-9A-HJ-NP-Za-km-z]{43,44}$/.test(trimmed) ? trimmed : undefined;
}

export function receivedFromTxReceipt(receipt: TxReceipt, owner: string, coinType: string): bigint {
    if (receipt.status !== 'SUCCESS') throw Error('withdrawal_tx_failed');
    return ownerDelta(receipt, owner, coinType);
}

export const readTxReceipt = withRedactedErrors(async function readTxReceipt(digest: string, strict = false): Promise<TxReceipt | null> {
    const query = 'query($digest:String!){transaction(digest:$digest){digest effects{status ' +
        'balanceChanges{nodes{owner{address} coinType{repr} amount}} gasEffects{gasSummary{computationCost storageCost storageRebate}}}}}';
    const res = await graphqlRequest(() => fetch('https://graphql.mainnet.sui.io/graphql', {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ query, variables: { digest } }), signal: AbortSignal.timeout(10000)
    }));
    if (res.status === 429 || res.status >= 500) {
        if (strict) throw Error('tx receipt unavailable (status=' + res.status + ')');
        return null;
    }
    const json = await graphqlRequest(() => res.json(),true);
    if (!res.ok || json?.errors) {
        const code = json?.errors?.[0]?.extensions?.code ?? json?.errors?.[0]?.message?.slice(0, 60);
        throw Error('tx receipt unavailable (status=' + res.status + (code ? ', code=' + String(code).slice(0, 60) : '') + ')');
    }
    const effects = json?.data?.transaction?.effects;
    if (!effects || typeof effects.status !== 'string') {
        if (strict && (!json?.data || json.data.transaction !== null)) throw Error('tx receipt unavailable');
        return null;
    }
    const nodes = Array.isArray(effects.balanceChanges?.nodes) ? effects.balanceChanges.nodes : [];
    const balanceChanges: TxReceipt['balanceChanges'] = [];
    for (const node of nodes) {
        const addr = node?.owner?.address, repr = node?.coinType?.repr, amount = node?.amount;
        if (typeof addr !== 'string' || typeof repr !== 'string' || typeof amount !== 'string' || !/^-?\d+$/.test(amount))
            throw Error('incomplete_effects');
        balanceChanges.push({ owner: normalizeSuiId(addr), coinType: normalizeCoinType(repr), amount: BigInt(amount) });
    }
    const g = effects.gasEffects?.gasSummary;
    const gas = [g?.computationCost, g?.storageCost, g?.storageRebate];
    const gasMist = gas.every(v => (typeof v === 'string' || typeof v === 'number') && /^-?\d+$/.test(String(v)))
        ? BigInt(gas[0]) + BigInt(gas[1]) - BigInt(gas[2]) : undefined;
    return { status: effects.status, balanceChanges, ...(gasMist === undefined ? {} : { gasMist }) };
});

function ownerDelta(receipt: Pick<TxReceipt, 'balanceChanges'>, owner: string, coinType: string) {
    const target = normalizeSuiId(owner);
    let sum = 0n;
    for (const change of receipt.balanceChanges) {
        if (normalizeSuiId(change.owner) === target && canonicalCoinTypeMatches(change.coinType, coinType)) sum += change.amount;
    }
    return sum;
}

// A swap measured from its own receipt: owner input debit and owner output credit (net of gas when the output is SUI).
export function swapFillFromTxReceipt(receipt: TxReceipt, owner: string, coinIn: string, coinOut: string) {
    if (receipt.status !== 'SUCCESS' || receipt.gasMist === undefined) return undefined;
    const soldRaw = -ownerDelta(receipt, owner, coinIn);
    const suiReceivedRaw = ownerDelta(receipt, owner, coinOut);
    if (soldRaw <= 0n || suiReceivedRaw + receipt.gasMist <= 0n) return undefined;
    return { soldRaw, suiReceivedRaw, gasMist: receipt.gasMist };
}

// Definitive on-chain failure that moved nothing except the owner's SUI gas: returns the owner SUI gas delta (mist).
export function failedTxGasOnlyDelta(receipt: TxReceipt, owner: string): bigint | undefined {
    if (receipt.status !== 'FAILURE' || !receipt.balanceChanges.length) return undefined;
    const target = normalizeSuiId(owner);
    let delta = 0n;
    for (const change of receipt.balanceChanges) {
        if (normalizeSuiId(change.owner) !== target || !canonicalCoinTypeMatches(change.coinType, SUI_TOKEN.coinType)) return undefined;
        delta += change.amount;
    }
    return delta;
}
