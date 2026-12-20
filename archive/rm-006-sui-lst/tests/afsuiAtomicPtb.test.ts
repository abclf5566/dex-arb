import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import test from 'node:test'
import {
  assertAfsuiAtomicPtb, buildAfsuiBuyAndUnstakePtb as build, normalizeCoinType, normalizeSuiId,
  parseAfsuiSimulationResponse as parse, simulateAfsuiBuyAndUnstake as simulate,
} from '../src/execution/sui/afsuiAtomicPtb.ts'
import { AFSUI } from '../src/scanners/sui-lst/tokens.ts'

const input = { sender: '0xAf', amountSuiRaw: 10_000_000_000n, minAfsuiOutRaw: 8_000_000_000n }
const json = { afsui_id: '0x1', provided_afsui_amount: '9000000000', requester: '0xaf', epoch: '100' }
const eventType = AFSUI.stakingObjects.packageId + '::events::UnstakeRequestedEvent'
const effects = { gasUsed: { computationCost: '2000000', storageCost: '3000000', storageRebate: '1000000' } }
const tx = { status: { success: true }, effects, events: [{ eventType, json }] }
const response = { $kind: 'Transaction', Transaction: tx }

test('normalize addresses and preserve Move identifier case', () => {
  assert.equal(normalizeSuiId('0xAf'), '0x' + '0'.repeat(62) + 'af')
  assert.equal(normalizeCoinType('0xAf::_a::B1'), normalizeSuiId('0xaf') + '::_a::B1')
  for (const id of ['0x', 'af', '0xg', '0x1 ', '0x' + '0'.repeat(65)])
    assert.throws(() => normalizeSuiId(id), /invalid_sui_id/)
})

test('withdrawal, flash swap, repayment, output guard and unstake share one PTB', () => {
  const built = build({ ...input, clockObjectId: '0x6' })
  const { inputs, commands } = built.tx.getData()
  assert.equal(built.metadata.simulationScope, 'full_atomic_swap_and_unstake')
  assert.equal(built.metadata.fundingMode, 'address_balance')
  assert.ok(inputs.some(i => i.FundsWithdrawal))
  assert.ok(!commands.some(c => c.SplitCoins))
  const calls = commands.map(c => c.MoveCall!)
  assert.deepEqual(calls.map(c => c.module + '::' + c.function), [
    'balance::redeem_funds', 'pool::flash_swap', 'balance::destroy_zero', 'pool::swap_pay_amount',
    'balance::split', 'balance::zero', 'pool::repay_flash_swap', 'balance::send_funds',
    'balance::split', 'balance::join', 'coin::from_balance', 'staked_sui_vault::request_unstake',
  ])
  assert.equal(normalizeCoinType(calls[8].typeArguments[0]), normalizeCoinType(AFSUI.coinType))
  assert.deepEqual(calls[8].arguments[0], { $kind: "NestedResult", NestedResult: [1, 0] })
  assert.deepEqual(calls[11].arguments[2], { $kind: "Result", Result: 10 })
  built.tx.splitCoins(built.tx.gas, [1])
  assert.throws(() => assertAfsuiAtomicPtb(built), /address_balance_required/)
})

test('reject unverified objects, tokens, funding and invalid amounts', () => {
  for (const key of ['cetusPackageId', 'cetusGlobalConfigId', 'cetusPoolId', 'aftermathPackageId',
    'aftermathVaultId', 'aftermathSafeId', 'clockObjectId'])
    assert.throws(() => build({ ...input, [key]: '0x123' }), /unverified_object_id/)
  for (const key of ['baseCoinType', 'lstCoinType'])
    for (const value of ['0x2::fake::SUI', 'bad'])
      assert.throws(() => build({ ...input, [key]: value }), /invalid_coin_type/)
  for (const value of [0n, -1n, 1 as unknown as bigint]) {
    assert.throws(() => build({ ...input, amountSuiRaw: value }), /invalid_amount/)
    assert.throws(() => build({ ...input, minAfsuiOutRaw: value }), /invalid_min_out/)
  }
  assert.throws(() => build({ ...input, amountSuiRaw: 999999999n }), /below_min_unstake_threshold/)
  assert.throws(() => build({ ...input, fundingMode: 'gas' as never }), /address_balance_required/)
})

test('simulate with event-based output and net gas', async () => {
  const result = await simulate({ ...input, exchangeRate: 1.2, epochUnstakeFeeBps: 10, client: {
    async simulateTransaction({ include }) {
      assert.deepEqual(include, { effects: true, events: true, balanceChanges: true })
      return response
    },
  } })
  assert.equal(result.ok, true)
  assert.deepEqual(result.gasUsed, {
    computationCostMist: 2000000n, storageCostMist: 3000000n, storageRebateMist: 1000000n,
    netGasMist: 4000000n, netGasSui: 0.004,
  })
  const profit = 9 * 1.2 * 0.999 - 0.004 - 10
  assert.equal(result.effectiveBuyPriceSui, 10 / 9)
  assert.equal(result.actualNetProfitSui, profit)
  assert.equal(result.actualNetProfitBps, profit / 10 * 10000)
  assert.equal(result.actualAnnualizedAprPct, profit / 10 * 365 * 100)
  const gasUsed = { ...effects.gasUsed, storageRebate: '6000000' }
  assert.equal(parse({ ...response, Transaction: { ...tx, effects: { gasUsed } } }, input).gasUsed?.netGasMist, 0n)
})

test('fail closed on failed or incomplete simulations and invalid event data', () => {
  const check = (transaction: Parameters<typeof parse>[0]['Transaction'], error: string) => {
    const result = parse({ ...response, Transaction: transaction }, input)
    assert.equal(result.ok, false)
    assert.equal(result.statusError, error)
  }
  check({ status: { success: false, error: { message: 'abort' } } }, 'abort')
  check({ ...tx, effects: {} }, 'missing_gas_used')
  check({ ...tx, events: [] }, 'missing_unstake_requested_event')
  const withEvent = (patch: Partial<typeof json>) => ({ ...tx, events: [{ eventType, json: { ...json, ...patch } }] })
  check(withEvent({ requester: '0x2' }), 'requester_mismatch')
  check(withEvent({ provided_afsui_amount: '0' }), 'invalid_unstake_amount')
  check(withEvent({ provided_afsui_amount: '7999999999' }), 'min_out_not_met')
})

for (const aborted of [true, false]) {
  test('slippage probe reports abort = ' + aborted, async () => {
    let count = 0
    const result = await simulate({ ...input, checkSlippageAbort: true, client: {
      async simulateTransaction({ transaction }) {
        const { commands, inputs } = transaction.getData()
        const arg = commands[8].MoveCall!.arguments[1]
        assert.equal(arg.$kind, "Input")
        const bytes = inputs[arg.Input].Pure!.bytes
        assert.equal(Buffer.from(bytes, 'base64').readBigUInt64LE(), count ? 9450000001n : input.minAfsuiOutRaw)
        if (++count === 1 || !aborted) return response
        return { $kind: 'FailedTransaction', FailedTransaction: {
          status: { success: false, error: { message: 'MoveAbort balance::split abort code: 2' } },
        } }
      },
    } })
    assert.equal(count, 2)
    assert.equal(result.slippageGuardCheck?.testedMinAfsuiOutRaw, 9450000001n)
    assert.equal(result.slippageGuardCheck?.abortedAsExpected, aborted)
  })
}

test('simulation modules stay read-only', () => {
  for (const path of ['src/execution/sui/afsuiAtomicPtb.ts', 'scripts/sim-sui-lst-afsui.ts'])
    assert.doesNotMatch(readFileSync(path, 'utf8'), /walletKey|executeTransaction|signAndExecute/i)
})

test('reject spoofed unstake event packages', () => {
  const events = [{ eventType: '0x123::events::UnstakeRequestedEvent', json }]
  const result = parse({ ...response, Transaction: { ...tx, events } }, input)
  assert.equal(result.ok, false)
  assert.equal(result.statusError, 'missing_unstake_requested_event')
})

test('invalid profit context fails without profitability metrics', () => {
  for (const patch of [{ epochDurationHours: 0 }, { epochDurationHours: Infinity },
    { epochUnstakeFeeBps: NaN }, { epochUnstakeFeeBps: -1 }, { epochUnstakeFeeBps: 10000 }]) {
    const result = parse(response, { ...input, exchangeRate: 1.2, epochUnstakeFeeBps: 0, ...patch })
    assert.equal(result.ok, false)
    assert.equal(result.statusError, 'invalid_profit_context')
    assert.equal('actualAnnualizedAprPct' in result, false)
    assert.equal('actualNetProfitBps' in result, false)
  }
})

test('unrelated MoveAbort does not confirm slippage protection', async () => {
  let count = 0
  const result = await simulate({ ...input, checkSlippageAbort: true, client: {
    async simulateTransaction() {
      if (++count === 1) return response
      const message = 'MoveAbort assert_provided_afsui_amount abort code: 7'
      return { $kind: 'FailedTransaction', FailedTransaction: {
        status: { success: false, error: { message } },
      } }
    },
  } })
  assert.equal(result.slippageGuardCheck?.abortedAsExpected, false)
})

test('a rate without an epoch fee fails closed', () => {
  const result = parse(response, { ...input, exchangeRate: 1.2 })
  assert.equal(result.ok, false)
  assert.equal(result.statusError, 'invalid_profit_context')
  assert.equal('actualNetProfitBps' in result, false)
})

test('Aftermath rewards fee exceeds an 8 bps discount', () => {
  const result = parse(response, { ...input, exchangeRate: 10 / (9 * .9992), epochUnstakeFeeBps: 35.00365 })
  assert.ok(result.ok && result.actualNetProfitBps! < 0)
})
