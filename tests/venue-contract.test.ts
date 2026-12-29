import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync, readdirSync } from 'node:fs'
import { validateAdapters } from '../src/adapters/index.ts'
import { policyFor, venueIds } from '../src/cex/registry.ts'
import { corridors, ledgerFor } from '../src/core/corridors.ts'
import { loopPolicy } from '../src/core/closedLoopCaps.ts'
import { assertNoSecrets } from '../src/dashboard/exportStatus.ts'

test('every configured corridor binds both adapters and has a distinct explicit rollout policy', () => {
    const ledgers = new Set(corridors.map(ledgerFor))
    assert.equal(ledgers.size, corridors.length)
    for (const c of corridors) {
        const { create, discover, chain } = validateAdapters(c)
        for (const method of [create, discover, chain]) assert.equal(typeof method, 'function', c.id)
        const p = loopPolicy(c.id)
        assert.ok(p.legUsd > 0 && p.totalUsd >= p.legUsd && Number.isFinite(p.totalUsd), c.id)
        assert.ok(!ledgers.has(p.ledger), c.id)
        ledgers.add(p.ledger)
    }
    assert.throws(() => loopPolicy('missing-sui'), /missing_loop_policy/)
    assert.throws(() => policyFor('__proto__'), /unsupported_adapter/)
})

test('all venue credentials are excluded from dashboard output', () => {
    for (const id of venueIds) {
        const policy = policyFor(id)
        if (policy.requiresCredentials) assert.equal(typeof policy.feeReader, 'function', id)
        for (const kind of ['API', 'FEE']) for (const field of ['KEY', 'SECRET', 'PASSPHRASE']) {
            const name = [id.toUpperCase(), kind, field].join('_')
            assert.throws(() => assertNoSecrets('fixture-value', [], { [name]: 'fixture-value' }), /secret_leak/, name)
        }
    }
})

test('shared entry points must not branch on exchange IDs or bypass the order lifecycle', () => {
    const shared = ['scripts/watch.ts', 'scripts/rollout.ts', 'scripts/export-dashboard.ts', 'dashboard/index.html',
        ...['baseExchange','orders','ccxtFactory','errors','unified','feeReader','feeManager'].map(name => 'src/cex/' + name + '.ts')]
    for (const dir of ['src/bots', 'src/core', 'src/cli', 'src/scanners', 'src/execution', 'src/dashboard']) {
        for (const path of readdirSync(dir, { recursive: true, encoding: 'utf8' })) if (path.endsWith('.ts')) shared.push(dir + '/' + path)
    }
    for (const file of shared) {
        const source = readFileSync(file, 'utf8')
        for (const id of venueIds) assert.doesNotMatch(source, new RegExp('["\x27\x60]' + id + '["\x27\x60]'), file)
        if (!file.startsWith('src/cex/')) assert.doesNotMatch(source, /\b(?:privateApi|submitSpot|createOrder)\s*\(/, file)
        if (file !== 'src/cex/orders.ts') assert.doesNotMatch(source, /\.placeOrder\s*\(/, file)
    }
})
