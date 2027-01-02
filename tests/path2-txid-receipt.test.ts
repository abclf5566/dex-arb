import assert from 'node:assert/strict'
import test from 'node:test'
import { mockWallets } from './walletFixture.ts'
import { primary } from '../src/core/corridors.ts'
import { confirmSuiReturn, type ReplenishContext } from '../src/execution/corridor/path2Replenish.ts'
import { normalizeSuiTxDigest, receivedFromTxReceipt, type TxReceipt } from '../src/execution/corridor/suiChecks.ts'
import { executePath1, executePath2 } from '../src/execution/corridor/index.ts'
import { gate } from '../src/cex/gate.ts'
import { SUI_TOKEN } from '../src/strategies/kucoin-sui-arb/tokens.ts'
import { fixture, request } from './engineFixture.ts'

const OWNER = '0x2bb8a7650efca55edd0af4ed7ffe8b120438c78da912a4315e7c1ad3e6dbdd07'
const OTHER = '0x60dd01bc037e2c1ea2aaf02187701f9f4453ba323338d2f2f521957065b0984d'
const DIGEST = 'AoFzg8hkBGare7iAm1JVLV2qmxTtKz5dFB9QwzjLkodU'
const FULL_SUI = '0x0000000000000000000000000000000000000000000000000000000000000002::sui::SUI'

function makeContext(overrides: Partial<ReplenishContext> & {
    withdrawals: { id: string; status: string; amount: string; walletTxId?: string }[]
}): { ctx: ReplenishContext; recorded: { state: string; reference?: string }[]; polls: () => number } {
    const recorded: { state: string; reference?: string }[] = []
    let pollCount = 0
    const ctx: ReplenishContext = {
        orders: { id: 'cl2-test' } as ReplenishContext['orders'],
        k: {
            listWithdrawals: async () => ({ items: overrides.withdrawals }),
        } as unknown as ReplenishContext['k'],
        market: {
            asks: [[2, 1000]], entryAsk: 2, takerFeeBps: 10, minFunds: 1, lot: 1000n,
            quoteIncrement: 1_000_000_000_000n, withdrawUnit: 1000n, withdrawFeeMist: 1_000_000n, withdrawMinMist: 10_000_000n,
        },
        owner: OWNER,
        unwindBps: 5000,
        move: async () => {},
        start: Date.now() - 1000,
        assertLock: () => {},
        poll: async read => {
            for (let i = 0; i < 10; i++) {
                pollCount++
                const value = await read()
                if (value !== undefined) return value
            }
            throw Error('poll_timeout')
        },
        record: (state, extra) => { recorded.push({ state, reference: extra?.reference }) },
        ...overrides,
    }
    return { ctx, recorded, polls: () => pollCount }
}

test('normalizeSuiTxDigest trims whitespace, strips KuCoin :index suffix, and rejects invalid strings', () => {
    assert.equal(normalizeSuiTxDigest(`  ${DIGEST}:0  `), DIGEST)
    assert.equal(normalizeSuiTxDigest(DIGEST), DIGEST)
    for (const invalid of ['', '0x1234', undefined] as const) assert.equal(normalizeSuiTxDigest(invalid), undefined, 'case: ' + String(invalid))
})

test('confirmSuiReturn requires a receipt reader before polling Bybit withdrawal 271956524', async () => {
    const walletTxId = '7t4qUgwvPvd5ooXT3iHdJK9nJbJrkm8CooivQtTu8BRY'
    const sent = { withdrawalId: '271956524', expected: 9_970_000_000n }
    const { ctx, recorded, polls } = makeContext({
        withdrawals: [{ id: sent.withdrawalId, status: 'SUCCESS', amount: '9.97', walletTxId }],
    })
    await assert.rejects(confirmSuiReturn(ctx, sent), /receipt_reader_missing/)
    assert.equal(polls(), 0)
    ctx.readTx = async digest => {
        assert.equal(digest, walletTxId)
        return { status: 'SUCCESS', balanceChanges: [{ owner: OWNER, coinType: FULL_SUI, amount: 9_970_000_000n }] }
    }
    assert.equal(await confirmSuiReturn(ctx, sent), 9_970_000_000n)
    assert.deepEqual(recorded, [{ state: 'withdrawal_confirmed_onchain', reference: sent.withdrawalId }])
})

test('confirmSuiReturn counts only our address in the withdrawal receipt', async () => {
    // Baseline was 17.163 SUI; concurrent Path 1 deposited 10.7707 SUI out to CEX while +10.67929 SUI landed -> net delta negative.
    const { ctx, recorded } = makeContext({
        withdrawals: [{ id: '270994052', status: 'SUCCESS', amount: '10.68', walletTxId: DIGEST }],
        readTx: async d => {
            assert.equal(d, DIGEST)
            return {
                status: 'SUCCESS',
                balanceChanges: [
                    { owner: OWNER, coinType: FULL_SUI, amount: 10_679_290_000n },
                    { owner: OTHER, coinType: FULL_SUI, amount: -10_681_178_099n },
                ],
            }
        },
    })
    const received = await confirmSuiReturn(ctx, {
        expected: 10_679_290_000n, withdrawalId: '270994052',
    })
    assert.equal(received, 10_679_290_000n)
    assert.deepEqual(recorded, [{ state: 'withdrawal_confirmed_onchain', reference: '270994052' }])
})

test('confirmSuiReturn retries when tx is not yet indexed on Sui GraphQL and accepts KuCoin :0 suffix', async () => {
    let calls = 0
    const { ctx, polls } = makeContext({
        withdrawals: [{ id: 'kc-w1', status: 'SUCCESS', amount: '10.68', walletTxId: `${DIGEST}:0` }],
        readTx: async d => {
            assert.equal(d, DIGEST)
            calls++
            if (calls === 1) return null
            return { status: 'SUCCESS', balanceChanges: [{ owner: OWNER, coinType: SUI_TOKEN.coinType, amount: 10_679_290_000n }] }
        },
    })
    const received = await confirmSuiReturn(ctx, {
        expected: 10_679_290_000n, withdrawalId: 'kc-w1',
    })
    assert.equal(received, 10_679_290_000n)
    assert.equal(calls, 2)
    assert.equal(polls(), 2)
})

test('confirmSuiReturn fails fast on reverted tx or shortfall / wrong owner', async () => {
    const failures: [string, TxReceipt['status'], string, bigint, RegExp, boolean][] = [
        ['w-fail', 'FAILURE', OWNER, 0n, /withdrawal_tx_failed/, true],
        ['w-other', 'SUCCESS', OTHER, 10_000_000_000n, /withdrawal_tx_shortfall/, true],
        ['w-short', 'SUCCESS', OWNER, 9_000_000_000n, /withdrawal_tx_shortfall/, false],
    ]
    for (const [id, status, owner, amount, error, checkPolls] of failures) {
        const { ctx, polls } = makeContext({
            withdrawals: [{ id, status: 'SUCCESS', amount: '10', walletTxId: DIGEST }],
            readTx: async (): Promise<TxReceipt> => ({
                status, balanceChanges: status === 'FAILURE' ? [] : [{ owner, coinType: FULL_SUI, amount }],
            }),
        })
        await assert.rejects(() => confirmSuiReturn(ctx, { expected: 10_000_000_000n, withdrawalId: id }), error, 'case: ' + String(id))
        if (checkPolls) assert.equal(polls(), 1, 'case: ' + String(id))
    }
    assert.equal(receivedFromTxReceipt({ status: 'SUCCESS', balanceChanges: [] }, OWNER, SUI_TOKEN.coinType), 0n)
})

test('missing or malformed walletTxId times out despite another trade inflating the wallet', async () => {
    for (const walletTxId of [undefined, 'invalid']) {
        const { ctx, recorded, polls } = makeContext({
            withdrawals: [{ id: 'w-legacy', status: 'SUCCESS', amount: '6.0043', walletTxId }],
            readTx: async () => assert.fail('no valid digest'),
        })
        const sent = { withdrawalId: 'w-legacy', expected: 6_004_300_000n, baseline: 0n }
        const balance = async () => 16_639_024_080n
        await assert.rejects(confirmSuiReturn({ ...ctx, ...{ balance } }, sent), /poll_timeout/)
        assert.equal(polls(), 10)
        assert.deepEqual(recorded, [])
    }
})

test('concurrent Path 2 returns to one wallet credit only the receipt for each withdrawal ID', async () => {
    const a = 10_634_724_080n, b = 6_004_300_000n
    const otherDigest = '3'.repeat(44)
    const withdrawals = [
        { id: 'A', status: 'SUCCESS', amount: '10.634724080', walletTxId: otherDigest },
        { id: 'B', status: 'SUCCESS', amount: '6.0043', walletTxId: '' },
    ]
    let wallet = 0n
    const readTx = async (digest: string) => {
        const amount = digest === otherDigest ? a : digest === DIGEST ? b : assert.fail('unknown digest')
        wallet += amount
        return { status: 'SUCCESS', balanceChanges: [{ owner: OWNER, coinType: FULL_SUI, amount }] }
    }
    const first = makeContext({ withdrawals, readTx })
    const second = makeContext({ withdrawals, readTx })
    const shared = { balance: async () => wallet }
    const pending = confirmSuiReturn({ ...second.ctx, ...shared }, { withdrawalId: 'B', expected: b })
    const other = confirmSuiReturn({ ...first.ctx, ...shared }, { withdrawalId: 'A', expected: a })
    assert.equal(await other, a)
    withdrawals[1].walletTxId = DIGEST + ':0'
    assert.equal(await pending, b)
    assert.ok(second.polls() > 1)
    assert.equal(wallet, 16_639_024_080n)
})

test('Path 1 times out when only another trade raises the wallet token balance', async t => {
    mockWallets(t, [{ walletId: primary.wallet, enabled: true, chain: 'sui', publicAddress: OWNER }])
    const { deps, events, assertManual } = fixture(t, 1)
    deps.timeoutMs = 0
    deps.balance = async (_, coin) => coin === SUI_TOKEN.coinType ? 100_000_000_000n :
        events.includes('withdraw') ? 3_000_000_000_000n : 0n
    let reads = 0
    deps.readTx = async () => { reads++; return null }
    const result = await executePath1(request, deps)
    assertManual(result)
    assert.equal(result.reason, 'receipt timeout')
    assert.equal(reads, 1)
    assert.ok(!events.includes('swap'))
})

test('executePath2 uses the default receipt reader with an injected balance reader', async t => {
    mockWallets(t, [{ walletId: primary.wallet, enabled: true, chain: 'sui', publicAddress: OWNER }])
    const { deps, events } = fixture(t, 2)
    delete deps.readTx
    const balance = deps.balance!
    deps.balance = async (owner, coin) => await balance(owner, coin) +
        (coin === SUI_TOKEN.coinType && events.includes('withdraw-sui') ? 10_634_724_080n : 0n)
    const reads: string[] = []
    t.mock.method(globalThis, 'fetch', async (_url: string, init: RequestInit) => {
        const { digest } = JSON.parse(String(init.body)).variables
        reads.push(digest)
        const nodes = [{ owner: { address: deps.testPolicy!.owner }, coinType: { repr: FULL_SUI }, amount: '10880000000' }]
        return Response.json({ data: { transaction: { digest, effects: { status: 'SUCCESS', balanceChanges: { nodes } } } } })
    })
    const result = await executePath2(request, deps)
    assert.equal(result.state, 'settled', result.reason)
    assert.deepEqual(reads, ['4'.repeat(43) + '1'])
    assert.equal(result.suiDeltaRaw, '879999998')
})

test('gate listWithdrawals maps txid to walletTxId', async () => {
    const call = async (path: string) => {
        if (path === '/wallet/withdrawals') {
            return [{
                id: 'gw-1', currency: 'SUI', chain: 'SUI', address: OWNER,
                amount: '10.68', status: 'DONE', txid: DIGEST, withdraw_order_id: 'cl2-gate',
            }]
        }
        return []
    }
    const ex = gate(
        { id: 'gate-sui', exchange: 'gate', chain: 'sui', wallet: 'sui-test-01', account: 'spot' } as never,
        { owner: OWNER, live: true } as never,
        call as never,
    )
    const { items } = await ex.listWithdrawals('SUI', Date.now() - 60_000)
    assert.equal(items.length, 1)
    assert.equal(items[0]!.walletTxId, DIGEST)
    assert.equal(items[0]!.status, 'SUCCESS')
})

test('executePath2 settles via readTx when concurrent Path 1 outflow makes SUI balance delta negative', async t => {
    mockWallets(t, [{ walletId: primary.wallet, enabled: true, chain: 'sui', publicAddress: OWNER }])
    const { deps, events } = fixture(t, 2)
    const k = deps.kucoin!
    const origListWithdrawals = k.listWithdrawals
    k.listWithdrawals = async (c, start) => {
        const res = await origListWithdrawals(c, start)
        return { items: res.items.map(x => c === 'SUI' ? { ...x, walletTxId: DIGEST } : x) }
    }
    // Simulate concurrent Path 1 transferring 20 SUI out during the Path 2 withdrawal
    const origBalance = deps.balance!
    deps.balance = async (owner, coin) => {
        const bal = await origBalance(owner, coin)
        return coin === SUI_TOKEN.coinType && events.includes('withdraw-sui') ? bal - 20_000_000_000n : bal
    }
    deps.readTx = async d => {
        assert.equal(d, DIGEST)
        return {
            status: 'SUCCESS',
            balanceChanges: [{ owner: deps.testPolicy!.owner, coinType: FULL_SUI, amount: 11_000_000_000n }],
        }
    }
    const result = await executePath2({ ...request, returnSuiToCex: true }, deps)
    assert.equal(result.state, 'settled')
})
