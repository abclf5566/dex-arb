import { SuiGraphQLClient } from "@mysten/sui/graphql"
import assert from 'node:assert/strict'
import test, { type TestContext } from 'node:test'
import { Transaction } from '@mysten/sui/transactions'
import { SUI_TOKEN } from '../src/strategies/kucoin-sui-arb/tokens.ts'
import { MAX_GAS_MIST, readBalance, readBalanceBreakdown, selectSuiFunding } from '../src/execution/corridor/suiChecks.ts'
import { buildPrefixCoinInTx, buildPtb } from '../src/execution/corridor/suiPtbBuilder.ts'
import { createSuiAdapter } from '../src/execution/corridor/suiSwapAdapter.ts'
import type { Swap } from '../src/execution/corridor/suiChecks.ts'

const usdc = '0xdba34672e30cb065b1f93e3ab55318768fd6fef66c15942c9f7cb846e2f900e7::usdc::USDC'
const sui = 10n ** BigInt(SUI_TOKEN.decimals)
const balance = { addressBalance: 4_030_000_000n, coinBalance: 85_900_000_000n, totalBalance: 89_930_000_000n }
const fields = Object.fromEntries(Object.entries(balance).map(([key, value]) => [key, String(value)]))
const swap: Swap = {
    owner: '0x1', recipient: '0x3', kind: 'swap', funding: 'addressBalance', protocols: [],
    coinIn: SUI_TOKEN.coinType, coinOut: usdc, amountRaw: 87n * sui, minOutRaw: 9n,
    completeRoute: { coinOut: { amount: '10' } }
}
const transfer: Swap = { ...swap, kind: 'transfer', coinOut: SUI_TOKEN.coinType, minOutRaw: swap.amountRaw }

function mockBalance(t: TestContext, getBalance: () => unknown) {
    const queries: string[] = []
    t.mock.method(globalThis, 'fetch', async (_url: unknown, init: RequestInit) => {
        const { query, variables } = JSON.parse(String(init.body))
        assert.deepEqual(variables, { address: swap.owner, type: swap.coinIn })
        queries.push(query)
        return Response.json({ data: { address: { balance: getBalance() } } })
    })
    return queries
}

test('Sui balance queries validate only the requested fields and return bigints', async t => {
    let reply: unknown = fields
    const queries = mockBalance(t, () => reply)
    assert.deepEqual(await readBalanceBreakdown(swap.owner, swap.coinIn), balance)
    assert.match(queries[0], /balance\(coinType:\$type\)\{totalBalance coinBalance addressBalance\}/)
    reply = { totalBalance: fields.totalBalance }
    assert.equal(await readBalance(swap.owner, swap.coinIn), balance.totalBalance)
    assert.match(queries[1], /balance\(coinType:\$type\)/)
    const error = { message: 'balance unavailable (status=200)' }
    for (const key of Object.keys(fields)) {
        for (const invalid of [undefined, null, 0, '-1', '1.0', '']) {
            reply = { ...fields, [key]: invalid }
            await assert.rejects(readBalanceBreakdown(swap.owner, swap.coinIn), error)
        }
    }
    reply = null
    await assert.rejects(readBalanceBreakdown(swap.owner, swap.coinIn), error)
    await assert.rejects(readBalance(swap.owner, swap.coinIn), error)
})

test('SUI funding prioritizes address funds, then supports coin-only and mixed balances', () => {
    assert.equal(selectSuiFunding({ addressBalance: sui, totalBalance: sui, coinBalance: 0n }, sui), "addressBalance")
    assert.equal(selectSuiFunding(balance, sui), 'addressBalance')
    assert.equal(selectSuiFunding(balance, balance.addressBalance), 'addressBalance')
    for (const caseValue of [84n, 87n] as const) assert.equal(selectSuiFunding(balance, caseValue * sui), 'gas', 'case: ' + String(caseValue))
    const coinsOnly = { ...balance, addressBalance: 0n, totalBalance: balance.coinBalance }
    assert.equal(selectSuiFunding(coinsOnly, 84n * sui), 'gas')
    assert.throws(() => selectSuiFunding(balance, 89_900_000_000n), /insufficient_balance/)
    assert.throws(() => selectSuiFunding({ ...balance, coinBalance: 0n }, 84n * sui), /insufficient_balance/)
})

test('SUI gas funding requires the full gas reserve down to the last MIST', () => {
    const limit = balance.totalBalance - MAX_GAS_MIST
    assert.equal(selectSuiFunding(balance, limit), 'gas')
    assert.throws(() => selectSuiFunding(balance, limit + 1n), /insufficient_balance/)
})

function checkInput(tx: Transaction, fromGas: boolean) {
    const { inputs, commands } = tx.getData()
    assert.equal(inputs.some(input => input.$kind === 'FundsWithdrawal'), !fromGas)
    if (fromGas) {
        assert.equal(commands[0].SplitCoins?.coin.$kind, 'GasCoin')
        assert.ok(inputs.every(input => input.$kind === 'Pure'))
        assert.equal(Buffer.from(inputs[0].Pure!.bytes, 'base64').readBigUInt64LE(), swap.amountRaw)
    } else {
        assert.equal(commands[0].MoveCall?.function, 'redeem_funds')
        assert.ok(!commands.some(command => command.SplitCoins))
    }
}

test('prefix and transfer PTBs default to withdrawal and split exactly the SUI input in gas mode', () => {
    checkInput(buildPrefixCoinInTx(swap, []).tx, false)
    checkInput(buildPtb(transfer, []), false)
    const prefix = buildPrefixCoinInTx(swap, [], true)
    checkInput(prefix.tx, true)
    const tx = buildPtb(transfer, [], '', '', true)
    checkInput(tx, true)
    const conversion = tx.getData().commands[1].MoveCall
    assert.equal(conversion?.function, 'into_balance')
    assert.deepEqual(conversion?.arguments[0], prefix.coinInArg)
})

test('adapter routes canonical SUI through the serialized Aftermath prefix and transfer PTB offline', async t => {
    // Serialize real transaction kinds without fetching gas payment objects or gas prices.
    const build = Transaction.prototype.build
    t.mock.method(Transaction.prototype, 'build', function (this: Transaction) {
        return build.call(this, { onlyTransactionKind: true })
    })
    let trades = 0
    t.mock.method(globalThis, 'fetch', async (url: string, init: RequestInit) => {
        const body = JSON.parse(String(init.body))
        if (url === 'https://graphql.mainnet.sui.io/graphql') {
            assert.match(body.query, /totalBalance coinBalance addressBalance/)
            return Response.json({ data: { address: { balance: fields } } })
        }
        assert.ok(url.endsWith('/transactions/add-trade'))
        const fromGas = trades++ === 0
        checkInput(Transaction.fromKind(body.txKind), fromGas)
        if (fromGas) assert.deepEqual(body.coinInId.NestedResult, [0, 0])
        else assert.equal(body.coinInId.Result, 0)
        return Response.json({ txKind: body.txKind, coinOutId: body.coinInId })
    })
    const adapter = createSuiAdapter()
    for (const intent of [{ ...swap, coinIn: '0x2::sui::SUI' }, { ...swap, amountRaw: sui }, transfer]) {
        const built = await adapter.build(intent)
        assert.equal(built.funding, 'addressBalance')
        checkInput(Transaction.fromKind(built.bytes), intent.amountRaw > balance.addressBalance)
    }
    await assert.rejects(adapter.build({ ...swap, amountRaw: 90n * sui }), { message: 'insufficient_balance' })
    assert.equal(trades, 2)
})

test('P1 selects only enough paginated token coins and splits the exact input', async t => {
    const intent = { ...swap, coinIn: usdc, coinOut: SUI_TOKEN.coinType, amountRaw: 10n }
    const client = SuiGraphQLClient.prototype
    const cursors: (string | null)[] = []
    t.mock.method(client, 'getBalance', async () => ({ balance: { addressBalance: '0' } }))
    t.mock.method(client, 'listCoins', async ({ cursor, owner, coinType }: { cursor: string | null; owner: string; coinType: string }) => {
        assert.equal(owner, intent.owner)
        assert.equal(coinType, intent.coinIn)
        cursors.push(cursor)
        const ids = cursor ? ['0xb', '0xc'] : ['0xa']
        return { objects: ids.map(objectId => ({ objectId, balance: '6' })), hasNextPage: !cursor, cursor: 'second' }
    })
    t.mock.method(globalThis, 'fetch', async () => { throw Error('unexpected fetch') })
    const prefixes: ReturnType<Transaction['getData']>[] = []
    t.mock.method(Transaction.prototype, 'build', async function (this: Transaction) {
        prefixes.push(this.getData())
        throw Error('prefix captured')
    })
    const adapter = createSuiAdapter()
    await assert.rejects(adapter.build(intent), /prefix captured/)
    assert.deepEqual(cursors, [null, 'second'])
    const { inputs, commands } = prefixes[0]
    assert.deepEqual(inputs.slice(0, 2).map(x => BigInt(x.UnresolvedObject!.objectId)), [10n, 11n])
    assert.equal(inputs.length, 3)
    assert.equal(Buffer.from(inputs[2].Pure!.bytes, 'base64').readBigUInt64LE(), 10n)
    assert.deepEqual(commands.map(c => c.$kind), ['MergeCoins', 'SplitCoins'])
    const source = commands[0].MergeCoins!.sources[0], coin = commands[1].SplitCoins!.coin
    assert.ok(source.$kind === 'Input' && source.Input === 1)
    assert.ok(coin.$kind === 'Input' && coin.Input === 0)
    await assert.rejects(adapter.build({ ...intent, amountRaw: 19n }), /insufficient_coins/)
    assert.equal(prefixes.length, 1)
})
