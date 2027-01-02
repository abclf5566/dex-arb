import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync, readdirSync, writeFileSync } from 'node:fs'
import { bind, validateAdapters } from '../src/adapters/index.ts'
import { credentialEnv, policyFor, venueIds } from '../src/cex/registry.ts'
import { catalog, corridors, ledgerFor } from '../src/core/corridors.ts'
import { loopPolicy } from '../src/core/closedLoopCaps.ts'
import { probeTarget } from '../scripts/probe-venue.ts'
import { resolveSuiTargets } from '../src/execution/corridor/discovery.ts'
import { normalizeSuiCoinType } from '../src/strategies/kucoin-sui-arb/tokens.ts'
import { withTempDir } from './tempDir.ts'
import { assertNoSecrets } from '../src/dashboard/exportStatus.ts'

test('every configured corridor binds both adapters and has a distinct explicit rollout policy', () => {
    const ledgers = new Set(corridors.map(ledgerFor))
    assert.equal(ledgers.size, corridors.length)
    for (const c of corridors) {
        const { create, discover, chain } = validateAdapters(c)
        for (const method of [create, discover, chain]) assert.equal(typeof method, 'function', c.id)
        assert.partialDeepStrictEqual(policyFor(c.exchange), c.capabilities)
        const p = loopPolicy(c.id)
        assert.ok(p.legUsd > 0 && p.totalUsd >= p.legUsd && Number.isFinite(p.totalUsd), c.id)
        assert.ok(!ledgers.has(p.ledger), c.id)
        ledgers.add(p.ledger)
    }
    assert.throws(() => loopPolicy('missing-sui'), /missing_loop_policy/)
    assert.throws(() => validateAdapters({ ...corridors[0], exchange: 'missing' }), /unsupported_adapter/)
    assert.throws(() => policyFor('__proto__'), /unsupported_adapter/)
})

test('all venue credentials are excluded from dashboard output', () => {
    for (const id of venueIds) {
        for (const name of Object.values(credentialEnv(id)))
            assert.throws(() => assertNoSecrets('fixture-value', [], { [name]: 'fixture-value' }), /secret_leak/, name)
    }
})

test('shared entry points must not branch on exchange IDs or bypass the order lifecycle', () => {
    const shared = ['scripts/watch.ts', 'scripts/rollout.ts', 'scripts/export-dashboard.ts', 'dashboard/index.html',
        ...['baseExchange','orders','ccxtFactory','errors','unified','feeManager'].map(name => 'src/cex/' + name + '.ts')]
    for (const dir of ['src/core', 'src/cli', 'src/execution', 'src/dashboard']) {
        for (const path of readdirSync(dir, { recursive: true, encoding: 'utf8' })) if (path.endsWith('.ts')) shared.push(dir + '/' + path)
    }
    for (const file of shared) {
        const source = readFileSync(file, 'utf8')
        for (const id of venueIds) assert.doesNotMatch(source, new RegExp('["\x27\x60]' + id + '["\x27\x60]'), file)
        if (!file.startsWith('src/cex/')) assert.doesNotMatch(source, /\b(?:privateApi|submitSpot|createOrder)\s*\(/, file)
        if (file !== 'src/cex/orders.ts') assert.doesNotMatch(source, /\.placeOrder\s*\(/, file)
    }
})

for (const c of corridors) test(c.id + ' read-only market and network contract', async t => {
    const { exchange } = bind(c, { live: false, proxyUrl: 'direct', owner: '' })
    const network = { chainId: 'sui', contractAddress: '0xA::coin::TOKEN', isDepositEnabled: true,
        isWithdrawEnabled: false, withdrawalMinFee: '0.01', withdrawalMinSize: '1' }
    const coinType = normalizeSuiCoinType(network.contractAddress)
    const other = normalizeSuiCoinType('0xb::coin::TOKEN')
    const [target, collision] = await resolveSuiTargets([network, { ...network, contractAddress: other }]
        .map(row => ({ currency: 'TOKEN', chains: [row] })), new Set(['TOKEN-USDT']), 'ALL', true,
        new Map([[coinType, 6], [other, 9]]))
    t.mock.method(exchange, 'market', async (pair: string) => {
        assert.equal(pair, 'TOKEN-USDT')
        return { enableTrading: true, feeCategory: 1, baseIncrement: '0.001', takerFeeBps: 0 }
    })
    t.mock.method(exchange, 'network', async (currency: string) => {
        assert.equal(currency, 'TOKEN')
        return network
    })
    const result = await probeTarget(exchange, target)
    assert.partialDeepStrictEqual(result, { coinType, decimals: 6, normalized: true, matched: true,
        baseIncrement: '0.001', takerFeeBps: 0, isWithdrawEnabled: false, withdrawalMinSize: '1',
        confirmations: null, withdrawRiskControlReason: 'not_exposed_by_adapter' })
    assert.partialDeepStrictEqual(await probeTarget(exchange, collision), { coinType: other, decimals: 9, matched: false })
    await assert.rejects(probeTarget(exchange, { ...target, decimals: -1 }), /invalid_asset/)
})

test('catalog rejects unsafe thresholds and malformed capabilities', t => {
    const dir = withTempDir('venue-contract-', t)
    const c = corridors[0]
    for (const patch of [{ expectedScanned: 0 }, { baseline: 'false' }, { loop: { ...c.loop, totalUsd: 0 } },
        { capabilities: { ...c.capabilities, preview: { trade: 'account', withdrawal: 'public' } } },
        { capabilities: { ...c.capabilities, marketSharing: 'all' } }]) {
        writeFileSync(dir + '/' + c.id + '.json', JSON.stringify({ ...c, ...patch }))
        assert.throws(() => catalog(dir), /invalid_corridor/)
    }
})
