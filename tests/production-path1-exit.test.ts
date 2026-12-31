import assert from 'node:assert/strict'
import { randomBytes } from 'node:crypto'
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test, { type TestContext } from 'node:test'
import { runCli } from '../scripts/exec-kucoin-sui.ts'
import { lintLedger } from '../scripts/maintenance-gates.ts'
import { corridorFor } from '../src/adapters/index.ts'
import type { SpotExchange } from '../src/cex/baseExchange.ts'
import { decimal } from '../src/core/amounts.ts'
import { loopPolicy } from '../src/core/closedLoopCaps.ts'
import { corridors, ledgerFor } from '../src/core/corridors.ts'
import { appendTransition, clientOid, loadRecords, type LedgerRecord } from '../src/core/ledger.ts'
import type { Order } from '../src/core/ports.ts'
import { DEFAULT_KUCOIN_SUI_EXEC_CONFIG as defaults, type SuiAdapter, type Swap } from '../src/execution/corridor/index.ts'
import { SUI_TOKEN } from '../src/strategies/kucoin-sui-arb/tokens.ts'
import { suiMarket } from './suiSellFixture.ts'

const id = '0263919ccb9f4e269b2dea19'
const corridor = corridorFor('gate')
const owner = defaults.whitelistedSuiAddress
const native = SUI_TOKEN.coinType
const token = {
    symbol: 'ALKIMI', decimals: 9, kucoinSymbol: 'ALKIMI-USDT', kucoinCurrency: 'ALKIMI',
    coinType: '0x1a8f4bc33f8ef7fbc851f156857aa65d397a6a6fd27a7ac2ca717b51f2fd9489::alkimi::ALKIMI'
}
const lot = 81_221_329_000_000n
const output = 48_123_000_000n
const args = ['--exit-path1-trade-id', id, '--venue', 'gate', '--proxy', 'direct']

function fixture(t: TestContext, patch: Partial<LedgerRecord> = {}) {
    const cwd = process.cwd()
    const dir = mkdtempSync(join(tmpdir(), 'path1-exit-'))
    process.chdir(dir)
    t.after(() => { process.chdir(cwd); rmSync(dir, { recursive: true, force: true }) })
    const file = ledgerFor(corridor)
    const row: LedgerRecord = {
        tradeId: id, corridorId: corridor.id, assetId: token.coinType, path: 1, symbol: token.symbol, usd: 100,
        at: Date.now() - 7200000, dryRun: false, state: 'manual_reconcile_required',
        knownMovements: { receivedRaw: String(lot), spentUsdt: '99' }, ...patch
    }
    appendTransition({ ...row, state: 'kucoin_order_placed', reference: clientOid(id, 'buy') }, file)
    appendTransition({ ...row, state: 'kucoin_order_filled', reference: 'buy-id' }, file)
    appendTransition(row, file)
    const recipient = '0x' + randomBytes(32).toString('hex')
    const events: string[] = []
    const orders = new Map<string, Order>()
    const wallet = { tokens: lot, sui: 600_000_000n, sent: 0n }
    const stop = { at: '' }
    function interrupt(stage: string) {
        if (stop.at === stage) throw Error('interrupted_' + stage)
    }
    let intent: Swap
    const effects = async () => {
        const transfer = intent.kind === 'transfer'
        const netRaw = transfer ? 100_000_000n : 10_000_000n
        return {
            success: true, digest: intent.kind, gasEffects: { netRaw },
            balanceChanges: [
                { owner, coinType: intent.coinIn, amount: -intent.amountRaw },
                { owner, coinType: native, amount: -netRaw },
                { owner: intent.recipient, coinType: native, amount: transfer ? intent.amountRaw : output }
            ]
        }
    }
    const adapter: SuiAdapter = {
        build: async i => {
            interrupt(i.kind)
            intent = i
            assert.equal(i.owner, owner)
            assert.equal(i.recipient, i.kind === 'swap' ? owner : recipient)
            assert.equal(i.coinIn, i.kind === 'swap' ? token.coinType : native)
            assert.equal(i.coinOut, native)
            assert.equal(i.funding, 'addressBalance')
            if (i.kind === 'swap') assert.equal(i.amountRaw, lot)
            return { bytes: Uint8Array.of(1), onChainMinOutRaw: i.minOutRaw, funding: i.funding, digest: i.kind }
        },
        simulateTransaction: async () => { events.push('simulate-' + intent.kind); return effects() },
        signAndExecute: async () => {
            events.push(intent.kind)
            const result = await effects()
            if (intent.kind === 'swap') {
                wallet.tokens -= intent.amountRaw
                wallet.sui += output
            } else {
                wallet.sent = intent.amountRaw
                wallet.sui -= intent.amountRaw
            }
            wallet.sui -= result.gasEffects.netRaw
            assert.ok(wallet.sui >= 500_000_000n)
            interrupt('signed-' + intent.kind)
            return result
        }
    }
    const exchange: SpotExchange = {
        singleAccount: true,
        depositAddress: async (currency, address) => {
            assert.deepEqual([currency, address], ['SUI', owner])
            return recipient
        },
        network: async () => ({
            chainId: 'sui', precision: 9, contractAddress: native, isDepositEnabled: true, isWithdrawEnabled: true,
            withdrawalMinFee: '0', withdrawalMinSize: '0'
        }),
        listDeposits: async (currency, since) => {
            interrupt('credit')
            const transfer = loadRecords(file).find(r => r.state === 'sui_deposit_submitted')!
            assert.equal(since, transfer.at - 3_600_000)
            assert.equal(currency, 'SUI')
            events.push('credit')
            return { items: [{ currency, address: recipient, status: 'SUCCESS', amount: decimal(wallet.sent, 9), walletTxId: 'transfer:0' }] }
        },
        getAccounts: async () => [{ type: 'trade', currency: 'SUI', available: decimal(wallet.sent, 9) }],
        innerTransfer: async () => assert.fail('Gate single account'),
        submitWithdrawal: async () => assert.fail('unexpected withdrawal'),
        listWithdrawals: async () => assert.fail('unexpected history'),
        mid: async () => 2,
        market: async () => { interrupt('sell'); return suiMarket },
        orderbook: async () => ({ asks: [[2.01, 200]], bids: [[2, 200]] }),
        getOrderByClientOid: async oid => orders.get(oid) ?? null,
        getOrder: async (orderId, symbol) => {
            if (orderId === 'buy-id') {
                assert.equal(symbol, token.kucoinSymbol)
                return { id: orderId, symbol, side: 'buy', isActive: false, dealSize: '81221.329', dealFunds: '95', fee: '0.25', feeCurrency: 'USDT' }
            }
            interrupt('fill')
            return orders.get(orderId)!
        },
        placeOrder: async order => {
            assert.deepEqual([order.clientOid, order.side, order.type, order.symbol], [clientOid(id, 'sell'), 'sell', 'market', 'SUI-USDT'])
            assert.equal(order.size, '48.1')
            events.push('sell')
            orders.set(order.clientOid, { ...order, id: order.clientOid, isActive: false, dealSize: order.size,
                dealFunds: '95', feeCurrency: 'USDT', fee: '0.25' })
            return { orderId: order.clientOid }
        }
    }
    const testPolicy = { enabled: true, owner, reserve: 1n }
    const deps = {
        corridor, testPolicy, loadPolicy: () => testPolicy, discoverTargets: async () => [token],
        createExchange: () => exchange, createSuiAdapter: () => adapter,
        intervalMs: 0, timeoutMs: 20, preSignRetryDelayMs: 0, spotCredit: { attempts: 1, delayMs: 0 },
        balance: async (_address: string, coin: string) => coin === native ? wallet.sui : wallet.tokens,
        publicClients: { fetchAftermathQuote: async (input: string, out: string, amount: bigint) => {
            assert.deepEqual([input, out, amount], [token.coinType, native, lot])
            return { coinOutRaw: output, protocols: ['Cetus'] }
        } }
    }
    const confirm = () => runCli([...args, '--confirm'], deps)
    const preview = () => runCli(args, deps)
    const unlocked = () => {
        assert.equal(existsSync(file + '.path1.lock'), false)
        assert.ok(corridors.every(c => !existsSync(ledgerFor(c) + '.watch.lock')))
    }
    return { file, recipient, events, orders, wallet, stop, deps, row, preview, confirm, unlocked }
}

test('Gate ALKIMI previews read-only and exits through a separate verified deposit with the gas reserve intact', async t => {
    const f = fixture(t)
    const before = readFileSync(f.file)
    assert.deepEqual(await f.preview(), {
        status: 'preview', tradeId: id, corridorId: corridor.id, path: 1, symbol: token.symbol, assetId: token.coinType, decimals: 9,
        lastState: 'manual_reconcile_required', nextStage: 'swap', stagesCompleted: { swap: false, transfer: false, credit: false },
        walletTokenRaw: String(lot), inputRaw: String(lot), estimatedSuiOutRaw: String(output), depositAddress: f.recipient,
        walletSuiRaw: '600000000', gasReserveMist: '500000000',
        unreferencedDeposit: { decision: 'not_applicable', blockers: [], evidence: {} }
    })
    assert.deepEqual(f.events, [])
    assert.deepEqual(readFileSync(f.file), before)
    f.wallet.tokens += 777n
    const result = await f.confirm()
    assert.ok('status' in result && result.status === 'settled')
    const { record } = result
    assert.deepEqual(f.events, ['simulate-swap', 'swap', 'simulate-transfer', 'transfer', 'credit', 'sell'])
    assert.deepEqual(f.wallet, { tokens: 777n, sui: 500_000_000n, sent: 48_113_000_000n })
    assert.equal(record.outcome, 'reconciled')
    assert.equal(record.disposition, 'return_to_cex')
    assert.equal(record.realizedUsd, -0.5)
    assert.equal(record.realizedBps, -50)
    assert.equal(record.remainingSize, '0.013')
    assert.deepEqual(record.knownMovements, {
        swapDigest: 'swap', depositTransferDigest: 'transfer', creditedSuiRaw: '48113000000',
        proceedsUsdt: '94.75', spentUsdt: '95.25', unsoldSuiDust: '0.013'
    })
    assert.deepEqual(lintLedger(readFileSync(f.file, 'utf8'), corridor.id), [])
    await assert.rejects(f.confirm(), /already_closed/)
    f.unlocked()
})

for (const [at, state, next] of [
    ['transfer', 'sui_swap_confirmed', 'transfer'], ['credit', 'sui_deposit_submitted', 'credit'],
    ['sell', 'kucoin_deposit_credited', 'sell_and_settle'], ['fill', 'kucoin_sell_submitted', 'sell_and_settle']
]) test('resumes from ' + state + ' without repeating any completed stage', async t => {
    const f = fixture(t)
    f.stop.at = at
    await assert.rejects(f.confirm(), new RegExp('interrupted_' + at))
    f.unlocked()
    assert.equal(loadRecords(f.file).at(-1)?.state, state)
    const preview = await f.preview()
    assert.ok('status' in preview && preview.status === 'preview')
    assert.equal(preview.nextStage, next)
    assert.equal(preview.estimatedSuiOutRaw, null)
    f.stop.at = ''
    const result = await f.confirm()
    assert.ok('status' in result && result.status === 'settled')
    assert.equal(result.record.knownMovements?.proceedsUsdt, '94.75')
    assert.deepEqual(f.events, ['simulate-swap', 'swap', 'simulate-transfer', 'transfer', 'credit', 'sell'])
    f.unlocked()
})

test('existing sell fills must have positive proceeds and are summed net of fees', async t => {
    const f = fixture(t)
    f.stop.at = 'fill'
    await assert.rejects(f.confirm(), /interrupted_fill/)
    const first = f.orders.get(clientOid(id, 'sell'))!
    first.dealFunds = '0'
    await assert.rejects(f.confirm(), /sell_fill_mismatch/)
    assert.equal(loadRecords(f.file).at(-1)?.state, 'kucoin_sell_submitted')
    first.dealSize = '40'
    first.dealFunds = '80'
    const second = clientOid(id, 'sell2')
    f.orders.set(second, { ...first, id: second, clientOid: second, dealSize: '8.1', dealFunds: '15' })
    const result = await f.confirm()
    assert.ok('status' in result && result.status === 'settled')
    assert.equal(result.record.knownMovements?.proceedsUsdt, '94.5')
    assert.equal(result.record.remainingSize, '0.013')
    assert.equal(f.events.filter(e => e === 'sell').length, 1)
})

for (const [patch, error] of [
    [{ path: 2 }, /exit_path1_only/], [{ usd: 100.01 }, /exit_cap_exceeded/], [{ state: 'planned' }, /exit_state_mismatch/],
    [{ assetId: '0x1::bad::BAD' }, /identity/]
] as const) test('rejects ' + error, async t => {
    const f = fixture(t, patch)
    await assert.rejects(f.confirm(), error)
    assert.deepEqual(f.events, [])
    f.unlocked()
})

test('no inventory and insufficient gas stop before signing', async t => {
    const f = fixture(t)
    f.wallet.tokens = 0n
    await assert.rejects(f.confirm(), /no_wallet_inventory/)
    f.wallet.tokens = lot
    f.wallet.sui = 599_999_999n
    await assert.rejects(f.confirm(), /insufficient_gas_reserve/)
    assert.deepEqual(f.events, [])
    f.unlocked()
})

test('a lost transfer response cannot trigger another signature', async t => {
    const f = fixture(t)
    f.stop.at = 'signed-transfer'
    await assert.rejects(f.confirm(), /interrupted_signed-transfer/)
    await assert.rejects(f.confirm(), /exit_state_mismatch/)
    assert.equal(f.events.filter(e => e === 'transfer').length, 1)
    f.unlocked()
})

test('CLI checks conflicts, confirmation, policy, ledger override and the closed-loop cap', async t => {
    const f = fixture(t)
    for (const conflict of [['--watch'], ['--simulate-ptb'], ['--resume-trade-id', id], ['--trade-id', id], ['--path', '2'], ['--recipient', f.recipient]])
        await assert.rejects(runCli([...args, ...conflict], f.deps), /invalid_exit_arguments/)
    await assert.rejects(runCli([...args, '--confirm', '--dry-run'], f.deps), /confirmation_required/)
    await assert.rejects(runCli([...args, '--confirm', '--ledger', 'other'], { ...f.deps, corridor: undefined }), /live_ledger_override_forbidden/)
    f.deps.testPolicy.enabled = false
    await assert.rejects(f.confirm(), /live_switches_disabled/)
    f.deps.testPolicy.enabled = true
    const previous = process.env.CLOSED_LOOP_LEDGER_DIR
    process.env.CLOSED_LOOP_LEDGER_DIR = join(process.cwd(), 'loop')
    t.after(() => {
        if (previous === undefined) delete process.env.CLOSED_LOOP_LEDGER_DIR
        else process.env.CLOSED_LOOP_LEDGER_DIR = previous
    })
    const { ledger, legUsd } = loopPolicy(corridor.id)
    appendTransition({ ...f.row, usd: legUsd + 0.01 }, ledger)
    await assert.rejects(runCli([...args, '--confirm', '--ledger', ledger], f.deps), /exit_cap_exceeded/)
    assert.deepEqual(f.events, [])
    f.unlocked()
})

test('Gate private address lookup can be skipped only in preview', async t => {
    const f = fixture(t)
    f.deps.createExchange().depositAddress = async () => { throw Error('gate_private_disabled') }
    assert.equal((await f.preview() as { depositAddress: string | null }).depositAddress, null)
    await assert.rejects(f.confirm(), /gate_private_disabled/)
})
