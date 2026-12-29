import type { KucoinPrivateClient } from '../src/cex/kucoinPrivateClient.ts'
import { withSuiLoop } from './suiLoopFixture.ts'
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, rmdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { type TestContext } from 'node:test';
import * as exec from '../src/execution/corridor/index.ts';
import { KUCOIN_SUI_TARGETS, SUI_TOKEN, toRawUnits } from '../src/strategies/kucoin-sui-arb/tokens.ts';

export const target = KUCOIN_SUI_TARGETS[0];
export const request = { symbol: target.symbol, usd: 20, dryRun: false, tradeId: 'boundary' };
const output = toRawUnits(2200, target.decimals);
export function fixture(t: TestContext, path: 1 | 2, swapOutput = path === 1 ? 11_000_000_000n : output) {
    const dir = mkdtempSync(join(tmpdir(), 'engine-boundary-'));
    t.after(() => rmSync(dir, { recursive: true, force: true }));
    const ledgerPath = join(dir, 'trades.jsonl');
    const accounting = ledgerPath + '.accounting.json';
    const states = () => exec.loadRecords(ledgerPath).map(row => row.state);
    const events: string[] = [];
    const currency = target.kucoinCurrency;
    const address = '0x' + '1'.repeat(64);
    const order = {
        id: 'order', isActive: false, symbol: target.kucoinSymbol, side: path === 1 ? 'buy' : 'sell',
        dealSize: path === 1 ? '1968' : '2200', dealFunds: path === 1 ? '19.9' : '21.78', fee: '0.02', feeCurrency: 'USDT'
    };
    let intent: exec.Swap;
    const effects = () => ({
        success: true, digest: 'digest', gasEffects: { netRaw: 1n },
        balanceChanges: [
            { owner: intent.owner, coinType: intent.coinIn, amount: -intent.amountRaw },
            { owner: intent.owner, coinType: SUI_TOKEN.coinType, amount: -1n },
            { owner: intent.recipient, coinType: intent.coinOut, amount: intent.kind === 'transfer' ? intent.amountRaw : swapOutput }
        ]
    });
    const sui: exec.SuiAdapter = {
        build: async swap => {
            intent = swap;
            return { bytes: Uint8Array.of(1), funding: swap.funding, onChainMinOutRaw: swap.minOutRaw };
        },
        simulateTransaction: async () => { events.push('simulate'); return effects(); },
        signAndExecute: async () => { events.push(intent.kind); return effects(); }
    };
    const kucoin: KucoinPrivateClient = {
        getAccounts: async asset => {
            if (asset === 'USDT') return [{ currency: asset, type: 'trade', available: '25' }];
            return [{ currency, type: path === 1 ? 'main' : 'trade', available: events.includes('transferFunds') ? order.dealSize : '0' }];
        },
        innerTransfer: async () => { events.push('transferFunds'); return { orderId: 'internal' }; },
        getOrderByClientOid: async () => null,
        placeOrder: async x => { events.push(x.side); return { orderId: order.id }; },
        getOrder: async () => order,
        listWithdrawals: async () => ({ items: [] }),
        submitWithdrawal: async () => { events.push('withdraw'); return { withdrawalId: 'withdraw' }; },
        getDepositAddress: async () => [{ currency, address, chain: 'SUI' }],
        listDeposits: async () => ({ items: [{ currency, address, amount: '2200', walletTxId: 'digest:0', status: 'SUCCESS' }] })
    };
    const deps: exec.Dependencies = {
        testPolicy: { enabled: true, owner: exec.DEFAULT_KUCOIN_SUI_EXEC_CONFIG.whitelistedSuiAddress, reserve: 500000000n, cap: 20 },
        config: { ledgerPath, liveTradingEnabled: true, atomicDepositPtb: path === 2 },
        intervalMs: 0, timeoutMs: 1000, kucoin, sui,
        balance: async (_, type) => {
            if (type === SUI_TOKEN.coinType) return 100000000000n;
            return events.includes('withdraw') ? toRawUnits(1908.541, target.decimals) : 0n;
        },
        publicClients: {
            fetchKucoinCurrencySui: async () => ({
                chainId: 'sui', contractAddress: target.coinType, isDepositEnabled: true, isWithdrawEnabled: true,
                withdrawalMinFee: '59.459', withdrawalMinSize: '118.918'
            }),
            fetchKucoinSymbol: async () => ({ enableTrading: true, feeCategory: 1, baseIncrement: '0.00000001' }),
            fetchKucoinMidPrice: async () => 2,
            fetchKucoinOrderbook: async () => ({ asks: [[.01, 100000]], bids: [[.0099, 100000]] }),
            fetchAftermathQuote: async () => ({ coinOutRaw: path === 1 ? 11000000000n : output, protocols: ['Cetus'] })
        }
    };
    withSuiLoop(deps, events)
    function assertAborted(result: exec.LedgerRecord) {
        assert.equal(result.state, 'aborted');
        assert.equal(result.realizedUsd, undefined);
        assert.deepEqual(states(), ['planned', 'aborted']);
        assert.deepEqual(exec.riskStats(exec.loadRecords(ledgerPath)), { dailyPnl: 0, failures: 0 });
        assert.equal(existsSync(accounting), false);
    }
    function assertManual(result: exec.LedgerRecord) {
        assert.equal(result.state, 'manual_reconcile_required');
        assert.ok(result.outcome === 'manual' || result.outcome === 'partial');
        assert.equal(existsSync(accounting), false);
    }
    const loseLock = () => rmdirSync(ledgerPath + '.path' + path + '.lock');
    return { deps, sui, kucoin, order, events, states, assertAborted, assertManual, loseLock, ledgerPath, accounting, address };
}
