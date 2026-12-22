import assert from 'node:assert/strict'
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, symlinkSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test, { type TestContext } from 'node:test'
import { setImmediate } from 'node:timers/promises'
import { parseClosedLoopArgs, runClosedLoopTest } from '../src/cli/closedLoopTest.ts'
import { acquireAssetLock, reserveSuiCapacity } from '../src/execution/kucoin-sui/concurrencyGuards.ts'
import { assertClosedLoopPlan, createClosedLoopCapability, DEFAULT_CLOSED_LOOP_LEDGER } from '../src/execution/kucoin-sui/closedLoopCapability.ts'
import {
    appendTransition, DEFAULT_KUCOIN_SUI_EXEC_CONFIG as defaults, executePath1, executePath2, executeSui,
    guard, hasManualReconcile, loadRecords, type Dependencies, type KucoinPrivateClient, type Swap, type SuiAdapter
} from '../src/execution/kucoin-sui/index.ts'
import { normalizeSuiCoinType, SUI_TOKEN } from '../src/strategies/kucoin-sui-arb/tokens.ts'

const sui = SUI_TOKEN.coinType
const owner = defaults.whitelistedSuiAddress
const address = '0x' + '1'.repeat(64)
function target(symbol: string, coin: string, decimals: number) {
    return { symbol, kucoinSymbol: symbol + '-USDT', kucoinCurrency: symbol, coinType: normalizeSuiCoinType(coin), decimals }
}
const cetus = target('CETUS', '0xa::fixture::A', 9)
const deep = target('DEEP', '0xb::fixture::B', 6)
const first = { tradeId: 'first', symbol: cetus.symbol, target: cetus, usd: 2 }
const second = { tradeId: 'second', symbol: deep.symbol, target: deep, usd: 2 }

function fixture(t: TestContext) {
    const dir = mkdtempSync(join(tmpdir(), 'closed-loop-'))
    t.after(() => rmSync(dir, { force: true, recursive: true }))
    const ledgerPath = join(dir, 'test.jsonl')
    const accounting = ledgerPath + '.accounting.json'
    const events: string[] = []
    const orders = new Map<string, Parameters<KucoinPrivateClient['placeOrder']>[0]>()
    const kucoin: KucoinPrivateClient = {
        getAccounts: async (currency = '') => {
            if (currency === 'USDT') return [{ currency, type: 'trade', available: '10' }]
            const amount = currency === 'CETUS' ? '1.9' : '2.2'
            return [{ currency, type: currency === 'CETUS' ? 'main' : 'trade', available: events.includes('move-' + currency) ? amount : '0' }]
        },
        innerTransfer: async x => { events.push('move-' + x.currency); return { orderId: x.clientOid } },
        getOrderByClientOid: async () => null,
        placeOrder: async x => {
            events.push(x.side)
            orders.set(x.clientOid, x)
            return { orderId: x.clientOid }
        },
        getOrder: async id => {
            const x = orders.get(id)!
            const amount = x.side === 'buy' ? '1.9' : '2.2'
            return { ...x, id, isActive: false, dealSize: amount, dealFunds: amount, fee: '0.002', feeCurrency: 'USDT' }
        },
        listWithdrawals: async () => ({ items: [] }),
        submitWithdrawal: async () => { events.push('withdraw'); return { withdrawalId: 'w' } },
        getDepositAddress: async currency => [{ currency, chain: 'sui', address }],
        listDeposits: async currency => ({ items: [{
            currency: currency!, address, status: 'SUCCESS', amount: currency === 'SUI' ? '1.1' : '2.2',
            walletTxId: currency === 'SUI' ? 'p1' : events.includes('transfer') ? 'transfer' : 'p2'
        }] })
    }
    let intent: Swap
    const digest = () => intent.kind === 'transfer' ? 'transfer' : intent.coinIn === sui ? 'p2' : 'p1'
    const effects = async () => ({
        success: true, digest: digest(), gasEffects: { netRaw: 1n },
        balanceChanges: [
            { owner, coinType: intent.coinIn, amount: -intent.amountRaw },
            { owner, coinType: sui, amount: -1n },
            { owner: intent.recipient, coinType: intent.coinOut, amount: intent.coinOut === sui ? 1_100_000_000n : 2_200_000n }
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
        testPolicy: { enabled: true, owner, reserve: 500_000_000n, cap: 20, approved: [] },
        intervalMs: 0, timeoutMs: 100, kucoin, sui: adapter,
        balance: async (_: string, coin: string) => coin === sui ? 10_000_000_000n :
            coin === cetus.coinType && events.includes('withdraw') ? 1_900_000_000n : 0n,
        publicClients: {
            fetchKucoinCurrencySui: async (symbol: string) => ({
                chainId: 'sui', contractAddress: symbol === 'CETUS' ? cetus.coinType : deep.coinType,
                isDepositEnabled: true, isWithdrawEnabled: true, withdrawalMinSize: '0.01', withdrawalMinFee: '0'
            }),
            fetchKucoinSymbol: async () => ({ enableTrading: true as boolean, feeCategory: 1, baseIncrement: '0.000001' }),
            fetchKucoinMidPrice: async () => 2,
            fetchKucoinOrderbook: async () => ({ asks: [[1, 100]], bids: [[1, 100]] }),
            fetchAftermathQuote: async (_: string, out: string) => ({
                coinOutRaw: out === sui ? 1_100_000_000n : out === cetus.coinType ? 2_200_000_000n : 2_200_000n, protocols: ['Cetus']
            })
        }
    } satisfies Dependencies & { discoverTargets: () => Promise<typeof cetus[]> }
    const reconcile = () => appendTransition({
        tradeId: 'other', path: 1, symbol: 'CETUS', usd: 2, dryRun: false, at: Date.now(), state: 'manual_reconcile_required'
    }, ledgerPath)
    return { dir, ledgerPath, accounting, deps, events, adapter, kucoin, reconcile, args: ['--ledger', ledgerPath, '--proxy', 'direct'] }
}

test('distinct assets overlap, settle both JSONL trades and persist both entries atomically', async t => {
    const f = fixture(t)
    const results = await Promise.all([executePath1(first, f.deps), executePath2(second, f.deps)])
    assert.deepEqual(results.map(x => x.state), ['settled', 'settled'])
    const rows = loadRecords(f.ledgerPath)
    assert.deepEqual(rows.slice(0, 2).map(x => x.state), ['planned', 'planned'])
    assert.deepEqual(rows.filter(x => x.state === 'settled').map(x => x.tradeId).sort(), ['first', 'second'])
    const entries: { txHash: string }[] = JSON.parse(readFileSync(f.accounting, 'utf8')).entries
    assert.deepEqual(entries.map(x => x.txHash).sort(), ['p1', 'transfer'])
    assert.equal(statSync(f.accounting).mode & 0o777, 0o600)
    assert.ok(!readdirSync(f.dir).some(file => file.endsWith('.tmp')))
    assert.ok(f.events.includes('wait-p1') && f.events.includes('wait-p2') && f.events.includes('wait-transfer'))
})

test('same canonical asset blocks the second path before planned', async t => {
    const f = fixture(t)
    await Promise.all([
        executePath1(first, f.deps).then(r => assert.equal(r.state, 'settled')),
        assert.rejects(executePath2({ ...first, tradeId: 'other' }, f.deps), /asset_inflight/)
    ])
    assert.ok(loadRecords(f.ledgerPath).every(x => x.path === 1))
})

test('normalization and idempotent releases preserve subsequent locks and reservations', () => {
    const unlock = acquireAssetLock('0xA', '0xA::fixture::A')
    assert.throws(() => acquireAssetLock('0x0a', cetus.coinType), /asset_inflight/)
    unlock()
    const next = acquireAssetLock('0xa', cetus.coinType)
    unlock()
    assert.throws(() => acquireAssetLock('0xa', cetus.coinType), /asset_inflight/)
    next()
    const a = reserveSuiCapacity('0xA', 2n, 10n, 5n)
    const b = reserveSuiCapacity('0x0a', 3n, 10n, 5n)
    a()
    a()
    assert.throws(() => reserveSuiCapacity('0xa', 3n, 10n, 5n), /insufficient_sui_gas_reserve/)
    b()
})

for (const atomicDepositPtb of [false, true]) test('shared SUI reserve blocks one leg before commitment, atomic=' + atomicDepositPtb, async t => {
    const f = fixture(t)
    const balance = f.deps.balance
    const tight = atomicDepositPtb ? 1_699_999_999n : 1_799_999_999n
    const deps = { ...f.deps, balance: async (a: string, c: string) => c === sui ? tight : balance(a, c) }
    const [a, b] = await Promise.all([executePath1(first, deps), executePath2({ ...second, atomicDepositPtb }, deps)])
    assert.equal(a.state, 'settled')
    assert.equal(b.state, 'aborted')
    assert.equal(b.reason, 'insufficient_sui_gas_reserve')
    assert.ok(!f.events.includes('build-p2'))
    assert.ok(!hasManualReconcile(loadRecords(f.ledgerPath)))
    assert.equal((await executePath2({ ...second, tradeId: 'retry', atomicDepositPtb }, deps)).state, 'settled')
})

test('visibility barrier holds the signing mutex until the prior digest is visible', async t => {
    const { adapter, events } = fixture(t)
    adapter.waitForTransaction = async id => {
        await setImmediate()
        events.push('visible-' + id)
    }
    const intent: Swap = { owner, recipient: owner, kind: 'swap', coinIn: sui, coinOut: deep.coinType,
        amountRaw: 10n, minOutRaw: 1n, protocols: [], funding: 'addressBalance' }
    await Promise.all([executeSui(intent, adapter, true), executeSui(intent, adapter, true)])
    assert.deepEqual(events, ['build-p2', 'p2', 'visible-p2', 'build-p2', 'p2', 'visible-p2'])
})

test('manual reconciliation after planned blocks Path 2 even after simulation', async t => {
    const f = fixture(t)
    const simulate = f.adapter.simulateTransaction
    f.adapter.simulateTransaction = async bytes => {
        f.reconcile()
        return simulate(bytes)
    }
    const result = await executePath2(second, f.deps)
    assert.equal(result.state, 'aborted')
    assert.equal(result.reason, 'manual_reconcile_required')
    assert.deepEqual(f.events, ['build-p2'])
    assert.ok(!existsSync(f.accounting))
})

for (const transfer of [true, false]) test('commit gate rechecks Path 1 before ' + (transfer ? 'funding' : 'buy'), async t => {
    const f = fixture(t)
    if (transfer) {
        let reads = 0
        const accounts = f.kucoin.getAccounts
        f.kucoin.getAccounts = async currency => {
            if (currency !== 'USDT') return accounts(currency)
            if (++reads === 3) f.reconcile()
            return [{ currency, type: 'main', available: '10' }]
        }
    } else f.kucoin.getOrderByClientOid = async () => { f.reconcile(); return null }
    const result = await executePath1(first, f.deps)
    assert.equal(result.state, 'aborted')
    assert.equal(result.reason, 'manual_reconcile_required')
    assert.equal(f.events.length, 0)
})

test('Path 2 reconciliation after USDT funding blocks a fresh Path 1 buy', async t => {
    const f = fixture(t)
    const accounts = f.kucoin.getAccounts
    f.kucoin.getAccounts = async currency => {
        if (currency !== 'USDT' || f.events.includes('move-USDT')) return accounts(currency)
        return [{ currency, type: 'main', available: '10' }]
    }
    f.kucoin.getOrderByClientOid = async () => {
        appendTransition({ ...second, path: 2, dryRun: false, at: Date.now(), state: 'manual_reconcile_required' }, f.ledgerPath)
        return null
    }
    const place = t.mock.method(f.kucoin, 'placeOrder')
    const result = await executePath1(first, f.deps)
    assert.deepEqual(f.events, ['move-USDT'])
    assert.equal(place.mock.callCount(), 0)
    assert.equal(result.state, 'manual_reconcile_required')
    assert.equal(result.reason, 'manual_reconcile_required')
})

test('Path 2 sale cannot satisfy the Path 1 USDT credit check', async t => {
    const f = fixture(t)
    const accounts = f.kucoin.getAccounts
    f.kucoin.getAccounts = async currency => {
        if (currency !== 'USDT') return accounts(currency)
        if (f.events.includes('move-USDT')) {
            await setImmediate()
            f.events.push('credit-check')
        }
        return [{ currency, type: 'main', available: '10' },
            { currency, type: 'trade', available: f.events.includes('sell') ? '2.2' : '0' }]
    }
    const [a, b] = await Promise.all([executePath1(first, f.deps), executePath2(second, f.deps)])
    assert.equal(a.reason, 'inner_transfer_not_credited')
    assert.equal(a.state, 'manual_reconcile_required')
    assert.equal(b.state, 'settled')
    assert.equal(f.events.slice(0, f.events.indexOf('sell')).filter(x => x === 'credit-check').length, 4)
})

test('closed-loop parsing and hard caps reject before discovery', async t => {
    const f = fixture(t)
    let calls = 0
    const discoverTargets = async () => { calls++; return [] }
    const invalid: [string[], RegExp][] = [
        [['--path1-usd', '2.51'], /invalid_leg_usd/],
        [['--usd', '2.51'], /invalid_total_usd/],
        [['--mode', 'path2', '--usd', '0'], /invalid_total_usd/],
        [['--path2-usd=-1'], /invalid_leg_usd/],
        [['--usd', 'NaN'], /invalid_total_usd/],
        [['--path1-symbol', 'DEEP'], /duplicate_symbol_not_allowed/],
        [['--ledger', defaults.ledgerPath], /production_ledger_forbidden/],
        [['--proxy', 'https://example.invalid'], /invalid_proxy/],
        [['--mode', 'unknown'], /invalid_mode/],
        [['--execute=false'], /option|argument/i]
    ]
    for (const [args, expected] of invalid) {
        await assert.rejects(runClosedLoopTest([...f.args, ...args], { discoverTargets }), expected)
    }
    assert.equal(calls, 0)
    const options = parseClosedLoopArgs(['--proxy', 'direct'])
    assert.equal(options.ledgerPath, DEFAULT_CLOSED_LOOP_LEDGER)
    assert.equal(options.totalUsd, 4)
    assert.ok(!options.execute && !options.allowLossTest && !options.atomicDepositPtb)
    assert.deepEqual(options.legs.map(x => x.symbol), ['CETUS', 'DEEP'])
    const single = parseClosedLoopArgs(['--mode', 'path2', '--symbol', 'CETUS', '--usd', '2.5', '--proxy', defaults.kucoinProxyUrl])
    assert.deepEqual(single.legs, [{ path: 2, symbol: 'CETUS', usd: 2.5 }])
})

test('closed-loop ledger paths must be absolute even outside the production directory', () => {
    assert.throws(() => parseClosedLoopArgs(['--ledger', 'tmp/test.jsonl']), /production_ledger_forbidden/)
})

test('ledger isolation rejects a production directory and symlinked ancestors before discovery', async t => {
    const f = fixture(t)
    const production = join(f.dir, 'ledger')
    const link = join(f.dir, 'alias')
    mkdirSync(production)
    symlinkSync(production, link)
    for (const path of ['', '   ', production, join(production, 'a'), join(link, 'new', 'file')]) {
        await assert.rejects(runClosedLoopTest(['--ledger', path, '--execute'], {
            repoRoot: f.dir, discoverTargets: async () => assert.fail('unexpected discovery')
        }), /production_ledger_forbidden/)
    }
    assert.deepEqual(readdirSync(production), [])
})

test('production floors, ledger override and issued capability identity remain mandatory', async t => {
    const f = fixture(t)
    assert.throws(() => guard(first, { ...defaults, minEdgeBps: 9 }, []), /invalid_limits/)
    await assert.rejects(executePath1(first, { config: f.deps.config }), /live_ledger_override_forbidden/)
    const cap = createClosedLoopCapability({
        tradeId: first.tradeId, path: 1, symbol: first.symbol, ledgerPath: f.ledgerPath, legUsd: 2, totalUsd: 4, allowLossTest: false
    })
    assert.ok(Object.isFrozen(cap))
    const deps = { ...f.deps, closedLoop: cap }
    await assert.rejects(executePath1(first, { ...deps, closedLoop: { ...cap, allowLossTest: true } }), /invalid_closed_loop_capability/)
    await assert.rejects(executePath1({ ...first, usd: 2.51 }, deps), /invalid_closed_loop_capability/)
    await assert.rejects(executePath2(first, deps), /invalid_closed_loop_capability/)
    await assert.rejects(executePath1({ ...second, tradeId: first.tradeId }, deps), /invalid_closed_loop_capability/)
    const config = { ...deps.config, ledgerPath: join(f.dir, 'wrong') }
    await assert.rejects(executePath1(first, { ...deps, config }), /invalid_closed_loop_capability/)
    await assert.rejects(executePath1(first, { ...deps, testPolicy: { ...deps.testPolicy, enabled: false } }), /live_switches_disabled/)
    assert.ok(!existsSync(f.ledgerPath))
})

test('appendTransition refuses a ledger replaced by a symlink', t => {
    const f = fixture(t)
    const target = join(f.dir, 'target.jsonl')
    const record = f.reconcile()
    appendTransition(record, target)
    rmSync(f.ledgerPath)
    symlinkSync(target, f.ledgerPath)
    assert.throws(() => appendTransition(record, f.ledgerPath), { code: 'ELOOP' })
    assert.deepEqual(loadRecords(target), [record])
})

function closedLoopFixture(t: TestContext) {
    const f = fixture(t)
    const closedLoop = createClosedLoopCapability({
        tradeId: first.tradeId, path: 1, symbol: first.symbol, ledgerPath: f.ledgerPath, legUsd: 2, totalUsd: 2, allowLossTest: true
    })
    const deps = { ...f.deps, closedLoop }
    return { f, deps }
}

test('a closed-loop capability rejects a substituted tradeId before first use', async t => {
    const { f, deps } = closedLoopFixture(t)
    await assert.rejects(executePath1({ ...first, tradeId: 'substitute' }, deps), /invalid_closed_loop_capability/)
    assert.ok(!existsSync(f.ledgerPath))
    assert.deepEqual(f.events, [])
})

test('a closed-loop capability cannot authorize a second trade with a new ID', async t => {
    const { f, deps } = closedLoopFixture(t)
    assert.equal((await executePath1(first, deps)).state, 'settled')
    await assert.rejects(executePath1({ ...first, tradeId: 'again' }, deps), /closed_loop_capability_reused/)
    assert.equal(f.events.filter(x => x === 'buy').length, 1)
})

test('untrusted orderbook fields cannot increase a 2 USDT closed-loop Path 2 swap', async t => {
    const f = fixture(t)
    const clients = f.deps.publicClients
    const book = await clients.fetchKucoinOrderbook()
    const args = [...f.args, '--mode', 'path2', '--usd', '2', '--allow-loss-test']
    assert.equal((await runClosedLoopTest(args, f.deps)).exitCode, 0)
    clients.fetchKucoinOrderbook = async () => ({
        ...book, tradeSizeUsd: 4, suiPriceUsd: 1, gate: { ok: true, takerFeeBps: 0 }
    })
    const build = t.mock.method(f.adapter, 'build')
    const [result] = (await runClosedLoopTest([...args, '--execute'], f.deps)).results
    assert.equal(result.state, 'settled')
    const [swap] = build.mock.calls[0].arguments
    assert.equal(swap.kind, 'swap')
    assert.equal(swap.amountRaw, 1_000_000_000n) // Trusted mid is 2 USDT per SUI.
    const plans = loadRecords(f.ledgerPath).filter(row => row.state === 'planned')
    assert.equal(plans[1].edgeBps, plans[0].edgeBps)
})

test('closed-loop Path 2 independently rejects a plan one MIST above the authorized amount', t => {
    const { ledgerPath } = fixture(t)
    const cap = createClosedLoopCapability({
        tradeId: second.tradeId, path: 2, symbol: second.symbol, ledgerPath, legUsd: 2, totalUsd: 2, allowLossTest: true
    })
    assert.throws(() => assertClosedLoopPlan(cap, { mid: 2, amount: 1_000_000_001n }), /closed_loop_amount_mismatch/)
})

test('loss opt-in permits negative edge with independent results per leg', async t => {
    const f = fixture(t)
    const clients = f.deps.publicClients
    const quote = clients.fetchAftermathQuote
    clients.fetchAftermathQuote = async (coin, out) => out === sui ? { coinOutRaw: 950_000_000n, protocols: ['Cetus'] } : quote(coin, out)
    const blocked = await runClosedLoopTest(f.args, f.deps)
    assert.equal(blocked.exitCode, 1)
    assert.deepEqual(blocked.results.map(r => r.state), ['rejected', 'planned'])
    assert.match(blocked.results[0].reason!, /edge_or_slippage/)
    const args = [...f.args, '--allow-loss-test', '--mode', 'path1']
    const allowed = await runClosedLoopTest(args, f.deps)
    assert.equal(allowed.exitCode, 0)
    const [result] = allowed.results
    assert.ok(result.state === 'planned' && result.edgeBps! < 0)
    clients.fetchKucoinOrderbook = async () => ({ asks: [[1, 0.01], [2, 10]], bids: [[1, 10]] })
    assert.match((await runClosedLoopTest(args, f.deps)).results[0].reason!, /edge_or_slippage/)
    clients.fetchKucoinSymbol = async () => ({ enableTrading: false, feeCategory: 1, baseIncrement: '0.000001' })
    assert.equal((await runClosedLoopTest(args, f.deps)).results[0].reason, 'token_gate')
    assert.equal(f.events.length, 0)
})

for (const atomic of [false, true]) test('CLI defaults to planning and executes both real paths with mocks, atomic=' + atomic, async t => {
    const f = fixture(t)
    const args = atomic ? [...f.args, '--atomic-deposit-ptb'] : f.args
    const { discoverTargets, publicClients } = f.deps
    const dry = await runClosedLoopTest(args, { discoverTargets, publicClients })
    assert.deepEqual(dry.results.map(r => r.state), ['planned', 'planned'])
    assert.ok(dry.results.every(r => r.dryRun))
    assert.equal(f.events.length, 0)
    const live = await runClosedLoopTest([...args, '--execute'], f.deps)
    assert.equal(live.exitCode, 0)
    assert.deepEqual(live.results.map(r => r.state), ['settled', 'settled'])
    assert.ok(live.results.every(r => !r.dryRun))
    const rows = loadRecords(f.ledgerPath).filter(x => !x.dryRun)
    assert.deepEqual(rows.slice(0, 2).map(x => x.state), ['planned', 'planned'])
    const ids = [...dry.results, ...live.results].map(r => r.tradeId)
    assert.equal(new Set(ids).size, 4)
    assert.ok(ids.every(id => /^cl[12]-[a-f0-9]+$/.test(id) && id.length <= 30))
    assert.equal(f.events.includes('transfer'), !atomic)
})

test('non-atomic Path 2 rechecks both gas buffers before signing the swap', async t => {
    const f = fixture(t)
    const balance = f.deps.balance
    const deps = { ...f.deps, balance: async (a: string, c: string) =>
        c === sui && f.events.includes('build-p2') ? 1_699_999_999n : balance(a, c) }
    const result = await executePath2(second, deps)
    assert.equal(result.state, 'aborted')
    assert.equal(result.reason, 'insufficient_sui_gas_reserve')
    assert.deepEqual(f.events, ['build-p2'])
})

test('visibility timeout after signing stops the transfer and requires reconciliation', async t => {
    const f = fixture(t)
    f.adapter.waitForTransaction = async () => { throw Error('visibility_timeout') }
    const result = await executePath2(second, f.deps)
    assert.equal(result.state, 'manual_reconcile_required')
    assert.equal(result.detail, 'visibility_timeout')
    assert.equal(result.reference, 'p2')
    assert.equal(loadRecords(f.ledgerPath).at(-1)?.reference, 'p2')
    assert.deepEqual(f.events, ['build-p2', 'p2'])
})

test('transfer visibility failure records the transfer digest separately from the swap', async t => {
    const f = fixture(t)
    f.adapter.waitForTransaction = async digest => {
        if (digest === 'transfer') throw Error('visibility_timeout')
    }
    const result = await executePath2(second, f.deps)
    assert.equal(result.state, 'manual_reconcile_required')
    assert.equal(loadRecords(f.ledgerPath).at(-1)?.reference, 'transfer')
    assert.ok(!f.events.includes('sell'))
})

test('loss opt-in lowers the swap minimum while preserving negative edge on the isolated ledger', async t => {
    const f = fixture(t)
    // The approved 1.98 tokens leave room for a 50 bps minimum inside the lot.
    f.deps.publicClients.fetchKucoinSymbol = async () => ({ enableTrading: true, feeCategory: 1, baseIncrement: '0.022' })
    const coinOutRaw = 2_000_000n
    f.deps.publicClients.fetchAftermathQuote = async () => ({ coinOutRaw, protocols: ['Cetus'] })
    const build = t.mock.method(f.adapter, 'build')
    const args = [...f.args, '--mode', 'path2', '--execute']
    assert.equal((await runClosedLoopTest(args, f.deps)).results[0].state, 'rejected')
    assert.equal(f.events.length, 0)
    const live = await runClosedLoopTest([...args, '--allow-loss-test'], f.deps)
    assert.equal(live.results[0].state, 'settled')
    const swap = build.mock.calls[0].arguments[0]
    assert.equal(swap.kind, 'swap')
    assert.equal(swap.minOutRaw, 1_990_000n)
    assert.ok(swap.minOutRaw < coinOutRaw)
    assert.ok(loadRecords(f.ledgerPath)[0].edgeBps! < 0)
})
