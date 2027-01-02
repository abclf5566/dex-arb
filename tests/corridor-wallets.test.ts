import assert from 'node:assert/strict'
import fs from 'node:fs'
import { syncBuiltinESMExports } from 'node:module'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test, { type TestContext } from 'node:test'
import { parseSerializedSignature } from '@mysten/sui/cryptography'
import { SuiGraphQLClient } from '@mysten/sui/graphql'
import { Ed25519Keypair } from '@mysten/sui/keypairs/ed25519'
import { Transaction } from '@mysten/sui/transactions'
import { exportDashboard } from '../scripts/export-dashboard.ts'
import { lintLedger } from '../scripts/maintenance-gates.ts'
import { main as reconcileCli } from '../scripts/reconcile.ts'
import { corridorFor } from '../src/adapters/index.ts'
import { sui } from '../src/adapters/sui.ts'
import type { SpotExchange } from '../src/cex/baseExchange.ts'
import { runClosedLoopTest } from '../src/cli/closedLoopTest.ts'
import { exitPath1Production } from '../src/cli/exitPath1Production.ts'
import { corridors, ledgerFor } from '../src/core/corridors.ts'
import { appendTransition, loadRecords, type LedgerRecord } from '../src/core/ledger.ts'
import { buildDashboardStatus, dashboardWalletAddresses } from '../src/dashboard/exportStatus.ts'
import { readSnapshots } from '../src/dashboard/watchSnapshot.ts'
import { acquireAssetLock, reservedSui, reserveSuiCapacity } from '../src/execution/corridor/concurrencyGuards.ts'
import { engineSetup } from '../src/execution/corridor/engineSetup.ts'
import { corridorConfig, createSuiAdapter, executePath1, executePath2, loadPolicy } from '../src/execution/corridor/index.ts'
import { liveLimits } from '../src/execution/corridor/liveLimits.ts'
import { manualClosedLoopReconcile } from '../src/ops/manualClosedLoopReconcile.ts'
import { reconcile, type ReconcilePorts } from '../src/ops/reconcile.ts'
import { correctSettledTrade } from '../src/ops/reconcileCorrection.ts'
import { fixture, request, target } from './engineFixture.ts'

const profile = corridorFor('mexc')
const shared = { walletId: 'sui-test-01', chain: 'sui', enabled: true, publicAddress: '0x' + 'ab'.repeat(32) }
const separate = { ...shared, walletId: 'sui-mexc-01', publicAddress: '0x' + 'cd'.repeat(32), gasReserveSui: 1.25 }
const pending: LedgerRecord = {
    tradeId: 'wallet-test', path: 1, symbol: target.symbol, assetId: target.coinType, corridorId: profile.id,
    state: 'manual_reconcile_required', at: 1, usd: 2, dryRun: false,
}

// Serve public-only fixtures to the production entry points, including the final pre-sign checks.
function registry(t: TestContext, wallets: object[] = [shared, separate]) {
    const switches = { liveTradingEnabled: true, mode: 'live' }
    const files = new Map<string, object>([
        ['wallets.json', { ...switches, wallets }], ['rules.json', { ...switches }], ['bot.config.json', { ...switches }]
    ])
    const read = fs.readFileSync
    const mock = t.mock.method(fs, 'readFileSync', (path: unknown, ...args: unknown[]) => {
        const data = path instanceof URL && files.get(path.pathname.split('/').at(-1)!)
        return data ? JSON.stringify(data) : Reflect.apply(read, fs, [path, ...args])
    })
    syncBuiltinESMExports()
    t.after(() => { mock.mock.restore(); syncBuiltinESMExports() })
    return files
}

test('manual closed-loop reconciliation stamps legacy trades without changing the original rows', t => {
    registry(t)
    const { ledgerPath: file } = fixture(t, 1)
    appendTransition({ ...pending, tradeId: 'legacy', corridorId: undefined }, file)
    appendTransition(pending, file)
    manualClosedLoopReconcile(file, 'legacy', '0', 'checked', true)
    manualClosedLoopReconcile(file, pending.tradeId, '0', 'checked', true)
    assert.deepEqual(loadRecords(file).map(r => [r.corridorId, r.walletId]), [
        [undefined, undefined], [profile.id, undefined],
        ['kucoin-sui', shared.walletId], [profile.id, separate.walletId],
    ])
    assert.deepEqual(lintLedger(fs.readFileSync(file, 'utf8')), [])
})

test('closed-loop plans carry their corridor and wallet on both paths', async t => {
    registry(t)
    const { fixture: loopFixture } = await import('./closedLoopFixture.ts')
    const f = loopFixture(t)
    const result = await runClosedLoopTest(f.args, f.deps)
    assert.equal(result.exitCode, 0)
    const rows = loadRecords(f.ledgerPath)
    assert.deepEqual(rows.map(r => r.path).sort(), [1, 2])
    assert.ok(rows.every(r => r.corridorId === 'kucoin-sui' && r.walletId === shared.walletId))
})

function ports(): ReconcilePorts {
    return {
        owner: separate.publicAddress,
        asset: async () => ({ currency: target.kucoinCurrency, market: target.kucoinSymbol, coinType: target.coinType, decimals: target.decimals }),
        order: async () => null, receipt: async () => null, price: async () => 2,
        deposits: async () => ({ items: [] }), withdrawals: async () => ({ items: [] }),
    }
}

test('Path 1 exit and reconcile resolve the dedicated owner for stamped and legacy rows', async t => {
    registry(t)
    const f = fixture(t, 1)
    for (const walletId of [undefined, separate.walletId]) {
        fs.writeFileSync(f.ledgerPath, JSON.stringify({ ...pending, walletId }) + '\n')
        assert.equal(loadRecords(f.ledgerPath)[0].walletId, walletId)
        const owners: string[] = []
        const result = await exitPath1Production({
            id: pending.tradeId, config: corridorConfig(profile, { ledgerPath: f.ledgerPath }),
            deps: {
                corridor: profile, testPolicy: loadPolicy(undefined, profile), discoverTargets: async () => [target],
                createExchange: { depositAddress: async () => f.address } as unknown as SpotExchange,
                createSuiAdapter: () => f.sui, balance: async owner => { owners.push(owner); return 1000000000n },
                publicClients: { fetchAftermathQuote: async () => ({ coinOutRaw: 1n, protocols: ['Cetus'] }) },
            },
        })
        assert.equal(result.status, 'preview')
        assert.deepEqual(owners, [separate.publicAddress, separate.publicAddress])
        const done = await reconcile(f.ledgerPath, pending.tradeId, row => {
            assert.equal(row.walletId, separate.walletId)
            return ports()
        }, {}, true)
        assert.equal(done.status, 'written')
        const written = loadRecords(f.ledgerPath).at(-1)!
        assert.deepEqual([written.corridorId, written.walletId], [profile.id, separate.walletId])
    }
})

test('an open trade cannot switch wallets or use an unregistered wallet before querying the venue', async t => {
    registry(t)
    const { ledgerPath: file } = fixture(t, 1)
    for (const [walletId, message] of [[shared.walletId, 'wallet_mismatch'], ['unknown', 'wallet_not_registered']]) {
        const rows = [{ ...pending, state: 'planned' }, { ...pending, walletId }, pending]
        const before = rows.map(r => JSON.stringify(r) + '\n').join('')
        fs.writeFileSync(file, before)
        await assert.rejects(reconcile(file, pending.tradeId, () => assert.fail('unexpected connection')), { message })
        await assert.rejects(reconcileCli(['--ledger', file, '--trade-id', pending.tradeId]), { message })
        assert.throws(() => manualClosedLoopReconcile(file, pending.tradeId, '0', 'checked', true), { message })
        await assert.rejects(exitPath1Production({
            id: pending.tradeId, config: corridorConfig(profile, { ledgerPath: file }),
            deps: { corridor: profile, loadPolicy: () => assert.fail('unexpected policy lookup') },
        }), { message })
        assert.equal(fs.readFileSync(file, 'utf8'), before)
    }
})

test('settlement corrections use the recorded wallet even when the corridor has moved', async t => {
    registry(t)
    const { ledgerPath: file } = fixture(t, 1)
    const id = pending.tradeId
    const rows = [{ ...pending, state: 'kucoin_order_placed', reference: 'buy' },
        { ...pending, state: 'settled', walletId: shared.walletId, realizedUsd: 0 }]
    fs.writeFileSync(file, rows.map(r => JSON.stringify(r) + '\n').join(''))
    assert.equal((await reconcile(file, id, () => assert.fail('already closed'))).status, 'already_closed')
    const result = await correctSettledTrade(file, id, row => {
        assert.equal(row.walletId, shared.walletId)
        return {
            ...ports(), owner: shared.publicAddress,
            order: async (symbol, clientOid) => ({
                id: clientOid === 'buy' ? 'buy-id' : 'sell-id', symbol, clientOid, isActive: false,
                side: clientOid === 'buy' ? 'buy' : 'sell', fee: '0', feeCurrency: 'USDT', dealSize: '1', dealFunds: '2',
            }),
        }
    }, { orders: { ['SUI:' + id + '-sell']: 'sell-id' }, reason: 'verified sale' }, true)
    assert.equal(result.status, 'written')
    const written = loadRecords(file).at(-1)!
    assert.deepEqual([written.corridorId, written.walletId], [profile.id, shared.walletId])
})

test('corridor wallet selects the execution owner and reserve, preserving all three live switches', t => {
    const files = registry(t)
    assert.equal(profile.wallet, separate.walletId)
    const config = { liveTradingEnabled: true, ledgerPath: ledgerFor(profile), whitelistedSuiAddress: shared.publicAddress }
    const { c, policy } = engineSetup(1, request, { corridor: profile, config })
    assert.equal(c.whitelistedSuiAddress, separate.publicAddress)
    assert.deepEqual(policy, { enabled: true, owner: separate.publicAddress, reserve: 1_250_000_000n })
    assert.throws(() => liveLimits(profile, { ...policy!, owner: shared.publicAddress }, 10), /live_switches_disabled/)
    assert.throws(() => sui(profile, { live: true, owner: shared.publicAddress, proxyUrl: 'direct' }), /wallet_mismatch/)
    const others = corridors.filter(c => c !== profile)
    assert.equal(others.length, 4)
    for (const other of others) {
        assert.equal(other.wallet, shared.walletId)
        assert.deepEqual(loadPolicy(undefined, other), { enabled: true, owner: shared.publicAddress, reserve: 500_000_000n })
    }
    for (const [name, data] of files) {
        files.set(name, { ...data, liveTradingEnabled: false })
        assert.equal(loadPolicy(undefined, profile).enabled, false)
        files.set(name, data)
    }
})

test('missing, disabled, wrong-chain and addressless wallets cannot fall back to a shared wallet', t => {
    const files = registry(t, [shared])
    const error = { message: 'wallet_not_registered' }
    assert.throws(() => engineSetup(1, request, { corridor: profile }), error)
    assert.throws(() => sui(profile, { live: true, owner: shared.publicAddress, proxyUrl: 'direct' }), error)
    assert.equal(dashboardWalletAddresses()[profile.id], null)
    for (const invalid of [{ enabled: false }, { chain: 'other' }, { publicAddress: undefined }, { publicAddress: '' }]) {
        files.set('wallets.json', { wallets: [shared, { ...separate, ...invalid }] })
        assert.throws(() => loadPolicy(undefined, profile), error)
    }
})

function transactionFor(sender: string) {
    const tx = new Transaction()
    tx.setSender(sender)
    tx.setExpiration({ Epoch: '1' })
    tx.setGasPayment([])
    tx.setGasPrice(1)
    tx.setGasBudget(1000)
    return tx.build()
}

test('signing rejects a missing wallet or a mismatched sender before any key lookup', async t => {
    registry(t, [shared])
    const bytes = await transactionFor(separate.publicAddress)
    for (const walletId of [undefined, separate.walletId]) {
        await assert.rejects(createSuiAdapter(true, { walletId }).signAndExecute(bytes), { message: 'wallet_not_registered' })
    }
    await assert.rejects(createSuiAdapter(true, { walletId: shared.walletId }).signAndExecute(bytes), /wallet_mismatch/)
})

test('only mexc-sui signs with sui-mexc-01 and all other corridors sign with sui-test-01', async t => {
    function signingWallet(wallet: typeof shared, envVarName: string) {
        const key = Ed25519Keypair.generate()
        const previous = process.env[envVarName]
        t.after(() => {
            if (previous === undefined) delete process.env[envVarName]
            else process.env[envVarName] = previous
        })
        process.env[envVarName] = key.getSecretKey()
        const entry = { ...wallet, publicAddress: key.toSuiAddress(), signingKey: { envVarName } }
        return { entry, publicKey: key.getPublicKey() }
    }
    const common = signingWallet(shared, 'TEST_CORRIDOR_SHARED_KEY')
    const mexc = signingWallet(separate, 'TEST_CORRIDOR_MEXC_KEY')
    registry(t, [common.entry, mexc.entry])
    const execute = t.mock.method(SuiGraphQLClient.prototype, 'executeTransaction', async (_input: { transaction: Uint8Array, signatures: string[] }) => ({
        $kind: 'Transaction', Transaction: { status: { success: true }, balanceChanges: [],
            effects: { gasUsed: { computationCost: '1', storageCost: '0', storageRebate: '0' } } }
    }))
    for (const venue of ['mexc', 'kucoin', 'gate', 'bitget', 'bybit']) {
        const corridor = corridorFor(venue)
        const [expected, other] = venue === 'mexc' ? [mexc, common] : [common, mexc]
        assert.equal(corridor.wallet, expected.entry.walletId)
        const owner = expected.entry.publicAddress
        const { backend } = sui(corridor, { live: true, owner, proxyUrl: 'direct' })
        const bytes = await transactionFor(owner)
        execute.mock.resetCalls()
        await backend.signAndExecute(bytes)
        assert.equal(execute.mock.callCount(), 1)
        const [{ transaction, signatures }] = execute.mock.calls[0].arguments
        assert.deepEqual(transaction, bytes)
        assert.equal(signatures.length, 1)
        const parsed = parseSerializedSignature(signatures[0])
        assert.equal(parsed.signatureScheme, 'ED25519')
        assert.equal(await expected.publicKey.verifyTransaction(bytes, parsed.signature), true)
        assert.equal(await other.publicKey.verifyTransaction(bytes, parsed.signature), false)

        const mismatch = { message: 'wallet_mismatch' }
        await assert.rejects(backend.signAndExecute(await transactionFor(other.entry.publicAddress)), mismatch)
        const name = expected.entry.signingKey.envVarName
        const original = process.env[name]
        process.env[name] = process.env[other.entry.signingKey.envVarName]
        try {
            await assert.rejects(backend.signAndExecute(bytes), mismatch)
        } finally { process.env[name] = original }
        assert.equal(execute.mock.callCount(), 1)
    }
})

test('capacity and asset locks are per address, including normalized aliases of a shared wallet', t => {
    const a = shared.publicAddress, b = separate.publicAddress
    t.after(reserveSuiCapacity(a, 8n, 10n, 2n))
    t.after(acquireAssetLock(a, target.coinType))
    assert.equal(reservedSui(b), 0n)
    assert.throws(() => reserveSuiCapacity(a.toUpperCase(), 1n, 10n, 2n), /insufficient_sui_gas_reserve/)
    assert.throws(() => acquireAssetLock(a.toUpperCase(), target.coinType), /asset_inflight/)
    t.after(reserveSuiCapacity(b, 7n, 10n, 2n))
    t.after(acquireAssetLock(b, target.coinType))
    assert.deepEqual([reservedSui(a), reservedSui(b)], [8n, 7n])
})

test('dashboard displays each owner and sums only the latest sample per address', t => {
    registry(t)
    const root = fs.mkdtempSync(join(tmpdir(), 'wallet-samples-'))
    t.after(() => fs.rmSync(root, { recursive: true, force: true }))
    fs.mkdirSync(join(root, '.dashboard'))
    const walletAddresses = dashboardWalletAddresses()
    const profiles = [corridorFor('gate'), corridorFor('kucoin'), profile]
    const now = Date.now()
    const ledgers = profiles.map(({ id }, i) => {
        const at = now - i
        fs.writeFileSync(join(root, '.dashboard', id + '.json'), JSON.stringify({
            version: 1, id, at, ready: true, durationMs: 0, scanned: 1, price: { at, value: 2 }, sui: { at, value: 0 },
            funds: { at, usdt: 0, owner: walletAddresses[id], walletSui: [4, 99, 7][i] }
        }))
        return { corridorId: id, rows: [] }
    })
    const snapshot = readSnapshots(root, profiles, now, walletAddresses)
    const status = buildDashboardStatus({ ledgers, ...snapshot, walletAddresses, now })
    assert.deepEqual(status.operations.corridors.map(c => c.walletAddress), [shared.publicAddress, shared.publicAddress, separate.publicAddress])
    assert.deepEqual(status.capital.wallet, { sui: 11, address: null })
    assert.equal(status.capital.totalUsd, 22)
})

test('optional enabled MEXC adds its dedicated wallet without becoming required for watch completeness', async t => {
    const files = registry(t)
    assert.equal(profile.enabled, true)
    assert.equal(profile.wallet, 'sui-mexc-01')
    const root = fs.mkdtempSync(join(tmpdir(), 'optional-wallet-'))
    t.after(() => fs.rmSync(root, { recursive: true, force: true }))
    fs.mkdirSync(join(root, '.dashboard'))
    const now = Date.now()
    function sample(id: string, walletSui: number, owner = shared.publicAddress, at = now) {
        fs.writeFileSync(join(root, '.dashboard', id + '.json'), JSON.stringify({
            version: 1, id, at, ready: true, durationMs: 0, scanned: 1, price: { at, value: 2 },
            funds: { at, owner, walletSui, usdt: 0 }, sui: { at, value: 0 },
        }))
    }
    const read = () => exportDashboard(['--ledger-dir', root, '--out', join(root, 'status.json'), '--watch-snapshot'])
    sample('kucoin-sui', 4)
    sample('gate-sui', 99, shared.publicAddress, now - 100)
    sample('bybit-sui', 88, shared.publicAddress, now - 200)
    const initial = await read()
    assert.equal(initial.watch?.complete, true)
    assert.deepEqual(initial.watch?.missing, [])
    assert.equal(initial.capital.totalUsd, 8)
    sample(profile.id, 7, separate.publicAddress)
    const both = await read()
    assert.equal(both.capital.totalUsd, 22)
    assert.deepEqual(both.capital.wallets, [
        { address: shared.publicAddress, sui: 4 }, { address: separate.publicAddress, sui: 7 },
    ])
    sample('kucoin-sui', 5)
    sample(profile.id, 6, separate.publicAddress)
    assert.deepEqual((await read()).capital.wallets.map(w => w.sui), [5, 6])
    sample(profile.id, 99, separate.publicAddress, now - 121000)
    assert.equal((await read()).capital.totalUsd, 10)
    files.set('wallets.json', { wallets: [shared, { ...separate, publicAddress: shared.publicAddress }] })
    sample(profile.id, 9, shared.publicAddress, now - 100)
    assert.equal((await read()).capital.totalUsd, 10)
})

test('ledger fallback counts the newest sample per enabled owner and respects recorded wallet IDs', t => {
    const files = registry(t)
    function ledger(corridorId: string, at: number, sui: number, walletId?: string) {
        return { corridorId, rows: [{ ...pending, corridorId, walletId, at, after: { sui: String(sui * 1e9) } }] }
    }
    const ledgers = [ledger('gate-sui', 1, 99), ledger('kucoin-sui', 2, 4), ledger(profile.id, 3, 7, separate.walletId)]
    ledgers[2].rows.push(...ledger(profile.id, 4, 5, shared.walletId).rows)
    const read = () => buildDashboardStatus({ ledgers, walletAddresses: dashboardWalletAddresses(), live: { suiPriceUsd: 2 } })
    assert.equal(read().capital.totalUsd, 24)
    assert.deepEqual(read().capital.wallets, [
        { address: shared.publicAddress, sui: 5 }, { address: separate.publicAddress, sui: 7 },
    ])
    files.set('wallets.json', { wallets: [shared, { ...separate, publicAddress: shared.publicAddress }] })
    assert.deepEqual(read().capital.wallets, [{ address: shared.publicAddress, sui: 5 }])
    assert.equal(read().capital.totalUsd, 10)
})

for (const path of [1, 2] as const) {
    for (const status of ['CANCELLED', 'FAILED', 'FAILURE']) {
        test('Path ' + path + ' stops on matching ' + status + ' without reaching the receipt timeout', async t => {
            registry(t)
            const f = fixture(t, path)
            const id = path === 1 ? 'withdraw' : 'sui-0-withdraw'
            let polls = 0
            f.kucoin.listWithdrawals = async currency => {
                if (!f.events.includes('withdraw')) return { items: [] }
                assert.equal(currency, path === 1 ? target.kucoinCurrency : 'SUI')
                return { items: [
                    { id: 'other', status: 'CANCELLED', amount: '1' },
                    { id, status: ++polls === 1 ? 'PENDING' : status, amount: '1' }
                ] }
            }
            if (path === 1) {
                const balance = f.deps.balance!
                f.deps.balance = async (owner, coin) => coin === target.coinType ? 0n : balance(owner, coin)
            }
            const result = await (path === 1 ? executePath1 : executePath2)(request, f.deps)
            f.assertManual(result)
            assert.ok(loadRecords(f.ledgerPath).every(r => r.corridorId === 'kucoin-sui' && r.walletId === shared.walletId))
            assert.equal(result.detail, (status === 'CANCELLED' ? 'withdrawal_cancelled' : 'withdrawal_failed') + ' id=' + id)
            assert.equal(polls, 2)
            assert.equal(f.events.filter(x => x === 'withdraw').length, 1)
            assert.ok(!f.states().includes('withdrawal_confirmed_onchain'))
        })
    }
}
