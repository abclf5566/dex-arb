import { setTimeout as delay } from 'node:timers/promises';
import { SUI_TOKEN, canonicalCoinTypeMatches } from '../../strategies/kucoin-sui-arb/tokens.ts';
import type { Swap, SuiAdapter, Effects } from './types.ts';

export async function readBalance(address: string, type: string) {
    const res = await fetch('https://graphql.mainnet.sui.io/graphql', {
        method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({
            query: 'query($address:SuiAddress!,$type:String!){address(address:$address){balance(type:$type){totalBalance}}}', variables: { address, type }
        }), signal: AbortSignal.timeout(10000)
    });
    const json = await res.json();
    const value = json.data?.address?.balance?.totalBalance;
    if (!res.ok || json.errors || typeof value !== 'string' || !/^\d+$/.test(value))
        throw Error('balance unavailable');
    return BigInt(value);
}

export async function pollReceipt(read: () => Promise<bigint>, baseline: bigint, minExpectedRaw: bigint, timeout = 600000, interval = 3000) {
    const end = Date.now() + timeout;
    do {
        const delta = await read() - baseline;
        if (delta >= minExpectedRaw)
            return delta;
        await delay(interval);
    } while (Date.now() < end);
    throw Error('receipt timeout');
}

export async function executeSui(intent: Swap, adapter: SuiAdapter, live: boolean) {
    if (intent.minOutRaw <= 0n || intent.amountRaw <= 0n || intent.funding !== 'addressBalance')
        throw Error('invalid intent');
    const tx = await adapter.build({ ...intent });
    if (tx.onChainMinOutRaw !== intent.minOutRaw || tx.funding !== intent.funding || !tx.bytes.length)
        throw Error('unsafe transaction');
    function verify(e: Effects) {
        const gas = e.gasEffects.netRaw;
        const delta = (address: string, type: string) => e.balanceChanges.filter(x => x.owner === address && canonicalCoinTypeMatches(x.coinType, type)).reduce((n, x) => n + x.amount, 0n);
        const output = delta(intent.recipient, intent.coinOut) + (intent.coinOut === SUI_TOKEN.coinType ? gas : 0n);
        if (!e.success || typeof gas !== 'bigint' || output < intent.minOutRaw || delta(intent.owner, intent.coinIn) !== -intent.amountRaw - (intent.coinIn === SUI_TOKEN.coinType ? gas : 0n) || intent.kind === 'transfer' && delta(intent.owner, SUI_TOKEN.coinType) !== -gas)
            throw Error('invalid effects');
        return { output, gas, digest: e.digest };
    }
    const bytes = Uint8Array.from(tx.bytes);
    const simulated = verify(await adapter.simulateTransaction(bytes.slice()));
    if (live !== true)
        return simulated;
    const result = verify(await adapter.signAndExecute(bytes));
    if (!result.digest)
        throw Error('missing digest');
    return result;
}
