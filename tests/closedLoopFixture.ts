import assert from 'node:assert/strict'
import { wrapMock } from './mockFixture.ts'
import { withTempDir } from './tempDir.ts'
import type { KucoinPrivateClient } from '../src/cex/kucoinPrivateClient.ts'
import { withSuiLoop } from './suiLoopFixture.ts'
import { join } from 'node:path'
import type { TestContext } from 'node:test'
import { appendTransition, DEFAULT_KUCOIN_SUI_EXEC_CONFIG as defaults, type Dependencies, type Swap, type SuiAdapter } from '../src/execution/corridor/index.ts'
import { normalizeSuiCoinType, SUI_TOKEN } from '../src/strategies/kucoin-sui-arb/tokens.ts'
import { suiMarket } from './suiSellFixture.ts'

export const sui = SUI_TOKEN.coinType
export const owner = defaults.whitelistedSuiAddress
export const address = '0x' + '1'.repeat(64)
function target(symbol: string, coin: string, decimals: number) {
    return { symbol, kucoinSymbol: symbol + '-USDT', kucoinCurrency: symbol, coinType: normalizeSuiCoinType(coin), decimals }
}
export const cetus = target('CETUS', '0xa::fixture::A', 9)
export const deep = target('DEEP', '0xb::fixture::B', 6)
export const first = { tradeId: 'first', symbol: cetus.symbol, target: cetus, usd: 2 }
export const second = { tradeId: 'second', symbol: deep.symbol, target: deep, usd: 2 }

export function fixture(t: TestContext, output = 1_100_000_000n, credit = '1.1', bid = 2, cetusBid?: number) {
    const dir = withTempDir('closed-loop-', t)
    const ledgerPath = join(dir, 'test.jsonl')
    const accounting = ledgerPath + '.accounting.json'
    const events: string[] = []
    const orders = new Map<string, Parameters<KucoinPrivateClient['placeOrder']>[0]>()
    let movedSui = '0', soldSui = false
    const boughtSui = { main: 0, trade: 0 }
    // One KuCoin SUI ledger shared by both paths: Path 1 sell-back deposits and Path 2 buy-backs.
    const suiAvailable = (type?: string) => (type === 'trade' && !soldSui ? Number(movedSui) : 0) +
        (type === 'main' || type === 'trade' ? boughtSui[type] : boughtSui.main + boughtSui.trade)
    const kucoin: KucoinPrivateClient = {
        getAccounts: async (currency = '') => {
            if (currency === 'USDT') return [{ currency, type: 'trade', available: '10' }]
            if (currency === 'SUI') return (['main', 'trade'] as const).map(type => ({ currency, type, available: String(suiAvailable(type)) }))
            const amount = currency === 'CETUS' ? '1.9' : '2.2'
            return [{ currency, type: currency === 'CETUS' ? 'main' : 'trade', available: events.includes('move-' + currency) ? amount : '0' }]
        },
        innerTransfer: async x => {
            if (x.currency === 'SUI' && x.from === 'main') movedSui = x.amount
            if (x.currency === 'SUI' && x.from === 'trade' && x.to === 'main') {
                boughtSui.trade -= Number(x.amount)
                boughtSui.main += Number(x.amount)
            }
            events.push('move-' + x.currency)
            return { orderId: x.clientOid }
        },
        getOrderByClientOid: async () => null,
        placeOrder: async x => {
            events.push(x.side)
            orders.set(x.clientOid, x)
            return { orderId: x.clientOid }
        },
        getOrder: async id => {
            const x = orders.get(id)!
            if (x.symbol === 'SUI-USDT' && x.side === 'sell') soldSui = true
            if (x.symbol === 'SUI-USDT' && x.side === 'sell') return { ...x, id, isActive: false, dealSize: x.size!,
                dealFunds: (Number(x.size) * bid).toFixed(8), fee: '0.002', feeCurrency: 'USDT' }
            const amount = x.side === 'buy' ? '1.9' : x.size!
            return { ...x, id, isActive: false, dealSize: amount, dealFunds: amount, fee: '0.002', feeCurrency: 'USDT' }
        },
        listWithdrawals: async () => ({ items: [] }),
        submitWithdrawal: async () => { events.push('withdraw'); return { withdrawalId: 'w' } },
        getDepositAddress: async currency => [{ currency, chain: 'sui', address }],
        listDeposits: async currency => ({ items: [{
            currency: currency!, address, status: 'SUCCESS', amount: currency === 'SUI' ? credit : '2.2',
            walletTxId: currency === 'SUI' ? (events.includes('transfer') ? 'transfer' : 'p1') : events.includes('transfer') ? 'transfer' : 'p2'
        }] })
    }
    let intent: Swap
    const digest = () => intent.kind === 'transfer' ? 'transfer' : intent.coinIn === sui ? 'p2' : 'p1'
    const effects = async () => ({
        success: true, digest: digest(), gasEffects: { netRaw: 1n },
        balanceChanges: [
            { owner, coinType: intent.coinIn, amount: -intent.amountRaw },
            { owner, coinType: sui, amount: -1n },
            { owner: intent.recipient, coinType: intent.coinOut, amount: intent.kind === 'transfer' ? intent.amountRaw : intent.coinOut === sui ? output : 2_200_000n }
        ]
    })
    const adapter: SuiAdapter = {
        build: async i => {
            intent = i
            events.push('build-' + digest())
            return { bytes: Uint8Array.of(1), onChainMinOutRaw: i.minOutRaw, funding: i.funding }
        },
        simulateTransaction: effects,
        signAndExecute: async () => { events.push(digest()); return effects() },
        waitForTransaction: async id => { events.push('wait-' + id) }
    }
    const deps = {
        discoverTargets: async () => [cetus, deep],
        config: { ledgerPath, liveTradingEnabled: true },
        testPolicy: { enabled: true, owner, reserve: 500_000_000n },
        intervalMs: 0, timeoutMs: 100, kucoin, sui: adapter,
        balance: async (_: string, coin: string): Promise<bigint> => coin === sui ? 10_000_000_000n :
            coin === cetus.coinType && events.includes('withdraw') ? 1_900_000_000n : 0n,
        publicClients: {
            fetchKucoinCurrencySui: async (symbol: string) => ({
                chainId: 'sui', precision: symbol === 'SUI' ? 8 : undefined,
                contractAddress: symbol === 'SUI' ? sui : symbol === 'CETUS' ? cetus.coinType : deep.coinType,
                isDepositEnabled: true, isWithdrawEnabled: true, withdrawalMinSize: '0.01', withdrawalMinFee: '0'
            }),
            fetchKucoinSymbol: async (symbol?: string) => symbol === 'SUI-USDT'
                ? suiMarket : ({ enableTrading: true as boolean, feeCategory: 1, baseIncrement: '0.000001' }),
            fetchKucoinMidPrice: async () => 2,
            fetchKucoinOrderbook: async (symbol?: string) => symbol === 'SUI-USDT'
                ? { asks: [[bid + 0.01, 100]], bids: [[bid, 100]] } : symbol === 'CETUS-USDT' && cetusBid !== undefined ? { asks: [[1, 100]], bids: [[cetusBid, 100]] }
                : symbol === 'DEEP-USDT' ? { asks: [[2.1, 100]], bids: [[2, 100]] }
                : { asks: [[1, 100]], bids: [[1, 100]] },
            fetchAftermathQuote: async (_: string, out: string) => ({
                coinOutRaw: out === sui ? output : out === cetus.coinType ? 2_200_000_000n : 2_200_000n, protocols: ['Cetus']
            })
        }
    } satisfies Dependencies & { discoverTargets: () => Promise<typeof cetus[]> }
    const { readTx } = withSuiLoop(deps, events, cetus, { keepSuiSymbol: true, sharedSuiAccounts: true })
    wrapMock(kucoin, 'getOrder', readOrder => async id => {
        const fill = await readOrder(id)
        const x = orders.get(id)
        if (x?.symbol === 'SUI-USDT' && x.side === 'buy' && fill.isActive === false && !events.includes('bought-' + id)) {
            events.push('bought-' + id)
            boughtSui.trade += Number((x as { filled?: string }).filled ?? fill.dealSize)
        }
        return fill
    })
    wrapMock(kucoin, 'submitWithdrawal', submit => async x => {
        if (x.currency === 'SUI') boughtSui.main -= Number(x.amount)
        return submit(x)
    })
    const reconcile = () => appendTransition({
        tradeId: 'other', path: 1, symbol: 'CETUS', usd: 2, dryRun: false, at: Date.now(), state: 'manual_reconcile_required'
    }, ledgerPath)
    return { orders, dir, ledgerPath, accounting, deps: { ...deps, readTx }, events, adapter, kucoin, reconcile, args: ['--ledger', ledgerPath, '--proxy', 'direct'] }
}

export function assertMarketSell(orders: ReturnType<typeof fixture>['orders'], symbol: string) {
    const sells = [...orders.values()].filter(x => x.side === 'sell')
    assert.deepEqual(sells.map(x => [x.symbol, x.type, x.price, x.timeInForce]), [[symbol, 'market', undefined, undefined]])
}
