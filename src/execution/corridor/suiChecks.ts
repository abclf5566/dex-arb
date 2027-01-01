import { countRequest } from '../../core/latencyLog.ts'
import { withRedactedErrors } from '../../cex/errors.ts';
import { DEFAULT_POLL_TIMEOUT_MS } from './engineHelpers.ts';
import { tagServiceError } from './preSignRetry.ts';
import { setTimeout as delay } from 'node:timers/promises';
import { SUI_TOKEN, canonicalCoinTypeMatches } from '../../strategies/kucoin-sui-arb/tokens.ts';
import type { Swap, Effects } from './types.ts';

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
        const [balance] = await Promise.all([read(), checkWithdrawal?.()])
        const delta = balance - baseline;
        if (delta >= minExpectedRaw)
            return delta;
        await delay(interval);
    } while (Date.now() < end);
    throw Error('receipt timeout');
});

import {normalizeCoinType,normalizeSuiId} from './suiPtbBuilder.ts'
import { describeIntermediate, fraction, FRACTION_SCALE, INTERMEDIATE_DUST_CAP_BPS, intermediateFraction,
    intermediateValues, type IntermediateCredit } from './suiIntermediate.ts';
export const MAX_GAS_MIST = 100_000_000n;
export function selectSuiFunding(b: BalanceBreakdown, amountRaw: bigint): 'addressBalance' | 'gas' {
    if (b.addressBalance >= amountRaw) return 'addressBalance';
    if (b.coinBalance > 0n && b.totalBalance >= amountRaw + MAX_GAS_MIST) return 'gas';
    throw Error('insufficient_balance');
}

const aftermathFeeReceiver = normalizeSuiId('0x1fb0c0a6790860fc83c8f26f6fa089868ad94de9468348f98dfb4cdf89a53777');

/** Max Aftermath protocol fee per swap, in bps of the coinIn amount or coinOut output; owner proceeds stay guarded by minOut. */
export const AFTERMATH_FEE_CAP_BPS = 100;

export function verifyEffects(intent: Swap, e: Effects, feeCapBps = AFTERMATH_FEE_CAP_BPS) {
    if (!Number.isInteger(feeCapBps) || feeCapBps < 0 || feeCapBps > 10_000) throw Error('invalid fee cap bps');
    const gas = e.gasEffects?.netRaw;
    if (!e.success || typeof gas !== 'bigint' || gas > MAX_GAS_MIST || gas < -MAX_GAS_MIST)
        throw Error('invalid effects: tx_failed_or_gas');
    const owner = normalizeSuiId(intent.owner), recipient = normalizeSuiId(intent.recipient);
    const balances = new Map<string, Map<string, bigint>>();
    for (const change of e.balanceChanges) {
        const address = normalizeSuiId(change.owner);
        const coin = normalizeCoinType(change.coinType);
        const coins = balances.get(address) ?? new Map<string, bigint>();
        coins.set(coin, (coins.get(coin) ?? 0n) + change.amount);
        balances.set(address, coins);
    }
    const delta = (address: string, type: string) => balances.get(address)?.get(normalizeCoinType(type)) ?? 0n;
    const isInSui = canonicalCoinTypeMatches(intent.coinIn, SUI_TOKEN.coinType);
    if (!isInSui && !canonicalCoinTypeMatches(intent.coinOut, SUI_TOKEN.coinType)) {
        const ownerSui = delta(owner, SUI_TOKEN.coinType);
        if (ownerSui < -MAX_GAS_MIST || ownerSui !== -gas) throw Error('invalid effects: owner_sui_gas_mismatch');
    }
    // DeepBook CLOB routes can refund unspent input dust to the owner. Transfers must still move the exact amount.
    const spentIn = -(delta(owner, intent.coinIn) + (isInSui ? gas : 0n));
    if (intent.kind === 'transfer' ? spentIn !== intent.amountRaw : spentIn <= 0n || spentIn > intent.amountRaw)
        throw Error('invalid effects: spent_input_mismatch');
    let output = delta(recipient, intent.coinOut);
    if (intent.kind === 'transfer') {
        if (owner === recipient || !canonicalCoinTypeMatches(intent.coinIn, intent.coinOut)
            || output !== intent.amountRaw || (!isInSui && delta(owner, SUI_TOKEN.coinType) !== -gas))
            throw Error('invalid effects: transfer_mismatch');
    } else if (owner === recipient && canonicalCoinTypeMatches(intent.coinOut, SUI_TOKEN.coinType)) {
        output += gas;
    }
    if (intent.kind === 'swap' && owner !== recipient) {
        const sui = canonicalCoinTypeMatches(intent.coinOut, SUI_TOKEN.coinType);
        if ((!sui || !isInSui) && delta(owner, intent.coinOut) !== (sui ? -gas : 0n))
            throw Error('invalid effects: owner_output_mismatch');
    }
    if (output < intent.minOutRaw)
        throw Error(intent.kind === 'swap' ? 'swap_output_below_minimum' : 'invalid effects: output_below_min');

    // The minimum check above makes output the larger fee basis.
    let route: ReturnType<typeof intermediateValues> | undefined;
    const routed = () => route ??= intermediateValues(intent);
    const intermediateDust: IntermediateCredit[] = [];
    const intermediateFees: IntermediateCredit[] = [];
    let dustTotal = 0n, feeTotal = 0n;
    const feeLimit = BigInt(feeCapBps) * FRACTION_SCALE / 10_000n;
    for (const [address, coins] of balances) {
        for (const [coin, amount] of coins) {
            const isInput = canonicalCoinTypeMatches(coin, intent.coinIn);
            const isOutput = canonicalCoinTypeMatches(coin, intent.coinOut);
            const isSui = canonicalCoinTypeMatches(coin, SUI_TOKEN.coinType);
            if (address === owner) {
                if (amount < 0n && !isOutput && !isSui && !isInput)
                    throw Error('invalid effects: unexpected_owner_debit');
                if (amount > 0n && !isOutput && !isSui && !isInput) {
                    const f = intermediateFraction(routed(), coin, amount);
                    if (f === undefined) throw Error('invalid effects: unexpected_owner_credit');
                    dustTotal += f;
                    if (dustTotal * 10_000n > BigInt(INTERMEDIATE_DUST_CAP_BPS) * FRACTION_SCALE)
                        throw Error('invalid effects: unexpected_owner_credit');
                    intermediateDust.push(describeIntermediate(routed(), coin, amount, f));
                }
            } else if (amount > 0n) {
                if (address === recipient) {
                    if (!isOutput) throw Error('invalid effects: unexpected_recipient_coin');
                    continue;
                }
                const basis = isInput ? intent.amountRaw : output;
                if (intent.kind === 'swap' && address === aftermathFeeReceiver && !isInput && !isOutput) {
                    const f = intermediateFraction(routed(), coin, amount);
                    if (f === undefined || f > feeLimit) throw Error('invalid effects: unexpected_credit');
                    feeTotal += f;
                    intermediateFees.push(describeIntermediate(routed(), coin, amount, f));
                    continue;
                }
                if (intent.kind !== 'swap' || address !== aftermathFeeReceiver || !(isOutput || isInput) || amount * 10_000n > basis * BigInt(feeCapBps))
                    throw Error('invalid effects: unexpected_credit');
                feeTotal += fraction(amount, basis);
            }
        }
    }
    // When fees include intermediate coins, all Aftermath fees together must stay within the same cap.
    if (intermediateFees.length && feeTotal > feeLimit) throw Error('invalid effects: unexpected_credit');
    return { output, gas, digest: e.digest, gasEffects: e.gasEffects, balanceChanges: e.balanceChanges,
        ...(intermediateDust.length ? { intermediateDust } : {}),
        ...(intermediateFees.length ? { intermediateFees } : {}) };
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
    const target = normalizeSuiId(owner);
    let received = 0n;
    for (const change of receipt.balanceChanges) {
        if (normalizeSuiId(change.owner) === target && canonicalCoinTypeMatches(change.coinType, coinType)) {
            received += change.amount;
        }
    }
    return received;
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
        if (typeof addr === 'string' && typeof repr === 'string' && typeof amount === 'string' && /^-?\d+$/.test(amount)) {
            balanceChanges.push({ owner: normalizeSuiId(addr), coinType: normalizeCoinType(repr), amount: BigInt(amount) });
        }
    }
    const g = effects.gasEffects?.gasSummary;
    const gas = [g?.computationCost, g?.storageCost, g?.storageRebate];
    const gasMist = gas.every(v => (typeof v === 'string' || typeof v === 'number') && /^-?\d+$/.test(String(v)))
        ? BigInt(gas[0]) + BigInt(gas[1]) - BigInt(gas[2]) : undefined;
    return { status: effects.status, balanceChanges, ...(gasMist === undefined ? {} : { gasMist }) };
});

function ownerDelta(receipt: TxReceipt, owner: string, coinType: string) {
    const target = normalizeSuiId(owner);
    let sum = 0n;
    for (const change of receipt.balanceChanges) {
        if (normalizeSuiId(change.owner) === target && canonicalCoinTypeMatches(change.coinType, coinType)) sum += change.amount;
    }
    return sum;
}

// A swap measured from its own receipt: owner input debit and owner output credit (net of gas when the output is SUI).
export function swapFillFromTxReceipt(receipt: TxReceipt, owner: string, coinIn: string, coinOut: string) {
    if (receipt.status !== 'SUCCESS') return undefined;
    const soldRaw = -ownerDelta(receipt, owner, coinIn);
    const suiReceivedRaw = ownerDelta(receipt, owner, coinOut);
    if (soldRaw <= 0n || suiReceivedRaw <= 0n) return undefined;
    return { soldRaw, suiReceivedRaw, gasMist: receipt.gasMist ?? 0n };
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
