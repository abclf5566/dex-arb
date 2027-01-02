import assert from 'node:assert/strict'
import { existsSync } from 'node:fs'
import { registerHooks } from 'node:module'
import test, { before } from 'node:test'
import * as adapters from '../src/adapters/index.ts'
import { cents, corridors, exposure } from '../src/core/corridors.ts'
import { loadRecords } from '../src/core/ledger.ts'
import { acquireAssetLock, reservedSui, reservedUsdt } from '../src/execution/corridor/concurrencyGuards.ts'
import { wrapMock } from './mockFixture.ts'
import { mockWallets } from './walletFixture.ts'

// Only the primary adapter accepts injected clients. Give engineSetup a test-local
// primary per case and use the shared mock port while retaining the real profile
// for validation, wallet selection, inventory, locks and the ledger.
export let primary = adapters.primary
export const validateAdapters = adapters.validateAdapters
export const bindWithMocks: typeof adapters.bindWithMocks = (profile, options, deps, api) => {
    assert.equal(profile, primary)
    assert.equal(options.live, false)
    assert.ok(deps.kucoin && deps.sui && deps.balance)
    return adapters.bindWithMocks(adapters.primary, options, deps, api)
}
before(async () => {
    const hook = registerHooks({
        resolve(specifier, context, next) {
            if (context.parentURL?.endsWith('/corridor/engineSetup.ts') && specifier === '../../adapters/index.ts')
                return { url: import.meta.url, shortCircuit: true }
            return next(specifier, context)
        }
    })
    try { await import('../src/execution/corridor/engine.ts') }
    finally { hook.deregister() }
})

for (const corridor of corridors) for (const path of [1, 2] as const) {
    for (const scenario of ['success', 'pre-send abort', 'submission timeout', 'withdrawal timeout']) {
        test(corridor.id + ' path ' + path + ' ' + scenario, async t => {
            primary = corridor
            const owner = '0x' + '2'.repeat(64)
            mockWallets(t, [...new Set([adapters.primary.wallet, corridor.wallet])].map(walletId =>
                ({ walletId, publicAddress: owner, enabled: true, chain: 'sui' })))
            const { executePath1, executePath2 } = await import('../src/execution/corridor/engine.ts')
            const engine = await import('./engineFixture.ts')
            const loop = await import('./closedLoopFixture.ts')
            const { deps, kucoin, ledgerPath } = path === 1 ? engine.fixture(t, path) : loop.fixture(t)
            const request = path === 1 ? { ...engine.request, target: engine.target } : loop.second
            const run = path === 1 ? executePath1 : executePath2
            const sends: string[] = []
            let plannedBeforeSend = false
            let suiAtFirstSend = 0n, usdtAtWithdrawal = 0n
            async function send<T>(name: string, submit: () => Promise<T>) {
                if (!sends.length) {
                    suiAtFirstSend = reservedSui(owner)
                    plannedBeforeSend = loadRecords(ledgerPath).some(row => row.tradeId === request.tradeId &&
                        row.path === path && row.corridorId === corridor.id && row.state === 'planned' && !row.dryRun)
                }
                if (name === 'withdraw') usdtAtWithdrawal = reservedUsdt(corridor.exchange, corridor.account)
                sends.push(name)
                const response = await submit()
                if (scenario === 'submission timeout' || scenario === 'withdrawal timeout' && name === 'withdraw')
                    throw Error('submission_timeout')
                return response
            }
            wrapMock(kucoin, 'placeOrder', order => (...args) => send('order', () => order(...args)))
            wrapMock(kucoin, 'submitWithdrawal', withdraw => x => send('withdraw', () => withdraw(x)))
            wrapMock(kucoin, 'innerTransfer', transfer => x => send('transfer', () => transfer(x)))
            wrapMock(deps.sui!, 'signAndExecute', sign => bytes => send('sign', () => sign(bytes)))
            if (scenario === 'pre-send abort') {
                if (path === 1) kucoin.getAccounts = async () => []
                else kucoin.getDepositAddress = async () => []
            }

            const result = await run(request, { ...deps, corridor })
            const rows = loadRecords(ledgerPath)
            assert.equal(existsSync(ledgerPath + '.path' + path + '.lock'), false)
            assert.equal(reservedSui(owner), 0n)
            assert.equal(reservedUsdt(corridor.exchange, corridor.account), 0n)
            acquireAssetLock(owner, request.target.coinType)()
            assert.equal(rows.at(-1)?.state, result.state)
            assert.equal(rows[0]?.corridorId, corridor.id)
            assert.equal(rows[0]?.state, 'planned')
            if (scenario === 'pre-send abort') {
                assert.deepEqual(sends, [])
                assert.equal(result.state, 'aborted')
                assert.equal(result.outcome, 'aborted')
                assert.equal(result.reason, path === 1 ? 'insufficient_kucoin_usdt' : 'deposit_address_missing')
                return
            }
            assert.ok(plannedBeforeSend, 'missing planned row at first send')
            assert.ok(suiAtFirstSend > 0n)
            const first = path === 1 ? 'order' : 'sign'
            assert.equal(sends[0], first)
            if (scenario === 'success') {
                assert.equal(result.state, 'settled', result.detail ?? result.reason)
            } else {
                if (scenario === 'submission timeout') assert.deepEqual(sends, [first])
                else {
                    assert.equal(sends.filter(name => name === 'withdraw').length, 1)
                    assert.equal(sends.at(-1), 'withdraw')
                    if (path === 2) assert.ok(usdtAtWithdrawal > 0n)
                }
                assert.equal(result.state, 'manual_reconcile_required')
                assert.equal(result.reason, 'submission_timeout')
                assert.equal(result.realizedUsd, undefined)
                assert.equal(exposure(rows, corridor.id).used, cents(request.usd))
            }
        })
    }
}
