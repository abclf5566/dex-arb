import { mkdirSync, rmdirSync, statSync } from 'node:fs';
import { dirname } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { normalizeSuiHexAddress } from '../sui/walletKey.ts';
import { toRawUnits } from '../../strategies/kucoin-sui-arb/tokens.ts';
import { DEFAULT_KUCOIN_SUI_EXEC_CONFIG as defaults, guard, verify } from './riskGuard.ts';
import { loadRecords, appendTransition, tradeId, clientOid, inFlight, hasTrade } from './ledger.ts';
import { createKucoinPrivateClient, type KucoinPrivateClient } from './kucoinPrivateClient.ts';
import { executeSui, pollReceipt, readBalance } from './suiSwapAdapter.ts';
import type { Path1Request, Path1Result, Path2Result, LedgerRecord, KucoinSuiExecConfig, SuiAdapter } from './types.ts';

export interface Dependencies {
    config?: Partial<KucoinSuiExecConfig>;
    publicClients?: Parameters<typeof verify>[4];
    kucoin?: KucoinPrivateClient;
    sui?: SuiAdapter;
    balance?: typeof readBalance;
    timeoutMs?: number;
    intervalMs?: number;
}
function decimal(n: bigint, d: number) {
    const s = n.toString().padStart(d + 1, '0');
    return (s.slice(0, -d) + '.' + s.slice(-d)).replace(/0+$/, '').replace(/\.$/, '');
}
function raw(value: string, d: number) {
    if (!/^\d+(\.\d+)?$/.test(value))
        throw Error();
    const [whole, f = ''] = value.split('.');
    if (/[1-9]/.test(f.slice(d)))
        throw Error();
    return BigInt(whole + f.padEnd(d, '0').slice(0, d));
}
async function run(path: 1 | 2, r: Path1Request, deps: Dependencies): Promise<LedgerRecord> {
    const c = { ...defaults, ...deps.config };
    const dryRun = c.liveTradingEnabled !== true || r.dryRun === true;
    const start = Date.now(), id = r.tradeId ?? tradeId(path, r.symbol, r.usd, start);
    const file = c.ledgerPath;
    const base = { path, tradeId: id, symbol: r.symbol, usd: r.usd, dryRun };
    const record = (state: LedgerRecord['state'], extra: Partial<LedgerRecord> = {}) => appendTransition({ ...base, state, at: Date.now(), ...extra }, file);
    function check() {
        const rows = loadRecords(file);
        guard(r, c, rows);
        if (!/^[a-zA-Z0-9_-]{1,30}$/.test(id) || hasTrade(rows, id) || inFlight(rows).length)
            throw Error('duplicate_or_inflight');
        return rows;
    }
    const plan = await verify(path, r, c, check(), deps.publicClients);
    mkdirSync(dirname(file), { recursive: true });
    const lock = file + '.lock';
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
        throw err;
    }
    const acquired = statSync(lock);
    try {
        check();
        const planned = record('planned', { edgeBps: plan.edge });
        if (dryRun)
            return planned;
    }
    finally {
        if (statSync(lock, { throwIfNoEntry: false })?.ino === acquired.ino)
            rmdirSync(lock);
    }
    const { t, owner, mid, min, fee, price, coinIn, coinOut, amount, quote } = plan;
    const adapter = deps.sui;
    if (!adapter)
        return record('aborted', { reason: 'missing_sui_adapter' });
    const k = deps.kucoin ?? createKucoinPrivateClient({ proxyUrl: c.kucoinProxyUrl, whitelistedSuiAddress: owner });
    const currency = t.kucoinCurrency, d = t.decimals;
    const interval = deps.intervalMs ?? 2000, timeout = deps.timeoutMs ?? 600000;
    let pending = false;
    async function poll<T>(read: () => Promise<T | undefined>) {
        const deadline = Date.now() + timeout;
        do {
            const value = await read();
            if (value !== undefined)
                return value;
            await delay(interval);
        } while (Date.now() < deadline);
        throw Error();
    }
    async function order(buy: boolean, tokens?: string) {
        const oid = clientOid(id, buy ? 'buy' : 'sell');
        const side = buy ? 'buy' : 'sell', symbol = t.kucoinSymbol;
        const prior = await k.getOrderByClientOid(oid);
        const limit = price * (1 + (buy ? 1 : -1) * c.maxSlippageBps / 10000);
        const { tick, lot } = plan;
        const bound = BigInt((buy ? Math.floor : Math.ceil)(limit * 1e10));
        const cap = (buy ? bound : bound + tick - 1n) / tick * tick;
        if (prior !== null && !prior?.id)
            throw Error();
        const effectiveBudgetRaw = toRawUnits(r.usd, 10 + d) * 10000n / BigInt(10000 + plan.takerFeeBps);
        const size = tokens ?? decimal(effectiveBudgetRaw / cap / lot * lot, d);
        if (cap <= 0n || raw(size, d) <= 0n)
            throw Error();
        pending = true;
        record(buy ? 'kucoin_order_placed' : 'kucoin_sell_submitted', { reference: oid });
        const orderId = prior?.id ?? (await k.placeOrder({ clientOid: oid, side, symbol, type: 'limit', timeInForce: 'IOC', size, price: decimal(cap, 10) })).orderId;
        const fill = await poll(async () => {
            const x = await k.getOrder(orderId);
            return x.isActive === false ? x : undefined;
        });
        if (fill.id !== orderId || !Number.isFinite(Number(fill.dealFunds)) || (buy && Number(fill.dealFunds) + (fill.feeCurrency === 'USDT' ? Number(fill.fee) : 0) > r.usd + 1e-6))
            throw Error();
        if (fill.symbol !== symbol || fill.side !== side || raw(fill.dealSize, d) <= 0n || !(Number(fill.dealFunds) > 0) || !Number.isFinite(Number(fill.fee)) || Number(fill.fee) < 0 || ![currency, 'USDT'].includes(fill.feeCurrency))
            throw Error();
        return fill;
    }
    async function swap(input: bigint) {
        const denominator = amount * 10000n;
        const minOutRaw = (quote.coinOutRaw * input * BigInt(10000 - c.maxSlippageBps) + denominator - 1n) / denominator;
        pending = true;
        record('sui_swap_submitted');
        return executeSui({
            kind: 'swap', owner, recipient: owner, coinIn, coinOut, amountRaw: input, minOutRaw, funding: 'addressBalance', protocols: quote.protocols
        }, adapter!, true);
    }
    function settle(pnl: number, reference: string) {
        if (!Number.isFinite(pnl))
            throw Error();
        return record('settled', { reference, realizedUsd: pnl, realizedBps: pnl / r.usd * 10000 });
    }
    try {
        if (path === 1) {
            const accounts = await k.getAccounts('USDT');
            const available = (type: string) => raw(accounts.find(x => x.type === type && x.currency === 'USDT')?.available ?? '0', 12);
            const deficit = toRawUnits(r.usd, 12) - available('trade');
            if (deficit > 0n) {
                if (available('main') < deficit)
                    return record('aborted', { reason: 'insufficient_kucoin_usdt' });
                pending = true;
                record('kucoin_transfer_pending');
                await k.innerTransfer({
                    clientOid: clientOid(id, 'in-usdt'), currency: 'USDT', from: 'main', to: 'trade', amount: decimal(deficit, 12)
                });
            }
            const fill = await order(true);
            const bought = raw(fill.dealSize, d) - (fill.feeCurrency === currency ? raw(fill.fee, d) : 0n);
            const net = bought - toRawUnits(fee, d);
            if (net <= 0n || net < toRawUnits(min, d))
                throw Error();
            const quantity = decimal(bought, d);
            record('kucoin_order_filled', { reference: fill.id });
            record('kucoin_withdraw_transfer_pending');
            await k.innerTransfer({ clientOid: clientOid(id, 'out-tok'), currency, from: 'trade', to: 'main', amount: quantity });
            const read = () => (deps.balance ?? readBalance)(owner, t.coinType);
            const baseline = await read();
            const withdrawal = await k.submitWithdrawal({ currency, address: owner, chain: 'sui', amount: quantity });
            record('withdrawal_submitted', { reference: withdrawal.withdrawalId });
            const minAcceptedNet = net * 999n / 1000n;
            const delta = await pollReceipt(read, baseline, minAcceptedNet || 1n, timeout, interval);
            record('withdrawal_confirmed_onchain');
            const result = await swap(delta > bought ? bought : delta);
            return settle(Number(result.output - result.gas) * mid / 1e9 - Number(fill.dealFunds) - (fill.feeCurrency === 'USDT' ? Number(fill.fee) : 0), result.digest!);
        }
        const destination = (await k.getDepositAddress(currency, 'sui')).find(x => x.chain?.toLowerCase() === 'sui' && x.currency === currency && (x.memo == null || x.memo === ''));
        if (!destination || !/^0x[\da-f]{64}$/i.test(destination.address))
            throw Error();
        const recipient = normalizeSuiHexAddress(destination.address);
        if (recipient === owner || BigInt(recipient) === 0n)
            throw Error();
        const result = await swap(amount);
        record('sui_swap_confirmed', { reference: result.digest });
        record('sui_deposit_submitted');
        const transfer = await executeSui({
            kind: 'transfer', owner, recipient, coinIn: coinOut, coinOut, amountRaw: result.output, minOutRaw: result.output, protocols: [], funding: 'addressBalance'
        }, adapter, true);
        const deposit = await poll(async () => (await k.listDeposits(currency, start)).items.find(x => x.currency === currency &&
            (x.walletTxId === transfer.digest || x.walletTxId?.startsWith(transfer.digest + ':')) &&
            normalizeSuiHexAddress(x.address) === recipient && x.status === 'SUCCESS'));
        if (raw(deposit.amount, d) !== result.output)
            throw Error();
        record('kucoin_deposit_credited', { reference: transfer.digest });
        record('kucoin_sell_transfer_pending');
        await k.innerTransfer({ clientOid: clientOid(id, 'p2-in-tok'), currency, from: 'main', to: 'trade', amount: deposit.amount });
        const fill = await order(false, deposit.amount);
        if (raw(fill.dealSize, d) !== result.output || fill.feeCurrency !== 'USDT')
            throw Error();
        return settle(Number(fill.dealFunds) - Number(fill.fee) - Number(amount + result.gas + transfer.gas) * mid / 1e9, fill.id);
    }
    catch {
        return record(pending ? 'manual_reconcile_required' : 'failed', { reason: 'execution_failed' });
    }
}
export const executePath1 = (r: Path1Request, deps: Dependencies = {}) => run(1, { ...r }, deps) as Promise<Path1Result>;
export const executePath2 = (r: Path1Request, deps: Dependencies = {}) => run(2, { ...r }, deps) as Promise<Path2Result>;
