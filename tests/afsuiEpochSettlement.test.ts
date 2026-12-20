import test, { type TestContext } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { evaluateCircuitBreaker } from '../src/rules/ironRules.ts'
import {
  AFTERMATH_EVENT_PACKAGE_ID, AFTERMATH_UNSTAKED_EVENT_TYPE, loadAfsuiSettlementLedger as load,
  recordPendingAfsuiUnstake as record, reconcilePendingAfsuiSettlements as reconcile,
  toAfsuiCircuitBreakerHistory as history, type MainnetUnstakedEventCandidate as Event,
} from '../src/execution/sui/afsuiEpochSettlement.ts'

const v2 = '0x1575034d2729907aefca1ac757d6ccfcd3fc7e9e77927523c06007d8353ad836'
const timestamp = '2026-12-20T00:00:00Z'
const now = Date.parse(timestamp)
const price = { suiPriceUsdt: 2 }
const input = (i = 1) => ({
  txDigest: String(i).repeat(44), walletId: 'test', requester: '0xa', afsuiId: '0x' + i,
  requestEpoch: 8, spentSuiMist: 1000000000n, gasUsedMist: '100000',
  providedAfsuiMist: '900000000', expectedRedeemedSuiMist: '1003000000',
})
function event(i = 1, balanceMist = '999500000') {
  return {
    eventType: AFTERMATH_UNSTAKED_EVENT_TYPE, timestamp, settlementTxDigest: 'B'.repeat(44), settlementEpoch: 9,
    json: { requester: '0xa', afsui_id: input(i).afsuiId, epoch: '8', provided_afsui_amount: '900000000',
      returned_sui_amount: '1003000000', sui_id: '0xb' + i },
    requesterSuiBalanceChangeMist: '3009000000',
    suiCoinObject: { address: '0xb' + i, owner: '0xa', coinType: '0x2::coin::Coin<0x2::sui::SUI>', balanceMist },
  }
}
async function setup(t: TestContext, count = 1) {
  const dir = await mkdtemp(join(tmpdir(), 'afsui-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const ledgerPath = join(dir, 'ledger.jsonl')
  for (let i = 1; i <= count; i++) assert.ok((await record(input(i), { ledgerPath })).created)
  const run = (epoch: number, ...events: Event[]) => reconcile({ ledgerPath, fetcher: {
    async fetchCurrentEpoch() { return epoch },
    async fetchUnstakedEvents({ eventType }) {
      assert.equal(eventType, AFTERMATH_UNSTAKED_EVENT_TYPE)
      return events
    },
  } })
  return { ledgerPath, run }
}

test('validate requests, protect files and compact latest state', async t => {
  const { ledgerPath } = await setup(t)
  const before = await readFile(ledgerPath, 'utf8')
  assert.equal((await record(input(), { ledgerPath })).created, false)
  for (const bad of [{ requester: '0xz' }, { afsuiId: '' }, { txDigest: '0'.repeat(44) },
    { spentSuiMist: 0n }, { providedAfsuiMist: '-1' }, { expectedRedeemedSuiMist: '1.2' },
    { gasUsedMist: -1n }, { walletId: ' ' }, { requestEpoch: 0.5 }, { createdAtIso: 'today' }])
    await assert.rejects(record({ ...input(), ...bad }, { ledgerPath }))
  assert.equal(await readFile(ledgerPath, 'utf8'), before)
  for (const name of ['wallets.json', 'rules.json', 'bot.config.json', 'sui-lst-scans.jsonl'])
    await assert.rejects(load(join(ledgerPath, '..', name)))
  await writeFile(ledgerPath, before + before.replace('"test"', '"latest"'))
  assert.deepEqual((await load(ledgerPath)).map(r => r.walletId), ['latest'])
  await writeFile(ledgerPath, '{}')
  await assert.rejects(load(ledgerPath))
})

test('pending and overdue requests never count as losses', async t => {
  const { ledgerPath, run } = await setup(t, 5)
  assert.equal((await run(8, event())).pendingCount, 5)
  const rows = await load(ledgerPath)
  assert.equal(evaluateCircuitBreaker(rows).tripped, false)
  assert.equal(evaluateCircuitBreaker(history(rows, price)).tripped, false)
  assert.throws(() => history(rows, { suiPriceUsdt: Infinity }))
  const result = await run(10)
  assert.equal(result.newlyOverdue.length, 5)
  assert.ok(result.newlyOverdue.every(r => !r.circuitBreakerRecorded))
  assert.deepEqual(history(await load(ledgerPath), price), [])
  assert.equal((await run(11, event())).unchangedCount, 5)
})

test('three actual post-fee losses trip the breaker exactly once per digest', async t => {
  const { ledgerPath, run } = await setup(t, 3)
  const events = [event(), event(2), event(3)]
  const result = await run(9, ...events)
  assert.equal(result.newlySettled.length, 3)
  for (const row of result.newlySettled) {
    assert.equal(row.actualReceivedSuiMist, '999500000')
    assert.equal(row.realizedNetPnlMist, '-600000')
    assert.equal(row.realizedNetPnlBps, -6)
    assert.ok(row.circuitBreakerRecorded)
  }
  const before = await readFile(ledgerPath, 'utf8')
  assert.equal((await run(10, ...events)).newlySettled.length, 0)
  assert.equal((await record(input(), { ledgerPath })).record.status, 'settled')
  assert.equal(await readFile(ledgerPath, 'utf8'), before)
  const trades = history([...result.newlySettled, ...await load(ledgerPath)], price)
  assert.equal(trades.length, 3)
  assert.equal(evaluateCircuitBreaker(trades, { now }).metrics.consecutiveLosses, 3)
  assert.ok(evaluateCircuitBreaker(trades, { now }).tripped)
})

test('reject forged events and missing or inconsistent credit', async t => {
  const { run } = await setup(t)
  const e = event()
  const forged: Event[] = [
    { ...e, eventType: v2 + '::events::UnstakedEvent' },
    ...[{ requester: '0xf' }, { afsui_id: '0xf' }, { provided_afsui_amount: '1' },
      { epoch: 7 }, { returned_sui_amount: '1' }].map(json => ({ ...e, json: { ...e.json, ...json } })),
    { ...e, settlementEpoch: 7 }, { ...e, suiCoinObject: null },
    ...[null, '1', '-1'].map(requesterSuiBalanceChangeMist => ({ ...e, requesterSuiBalanceChangeMist })),
    ...[{ owner: '0xf' }, { address: '0xf' }, { balanceMist: '0' }, { coinType: '0x2::sui::SUI' }]
      .map(obj => ({ ...e, suiCoinObject: { ...e.suiCoinObject, ...obj } })),
  ]
  assert.equal((await run(9, ...forged)).pendingCount, 1)
})

test('missing ledger still queries the current epoch through GraphQL', async t => {
  const { ledgerPath } = await setup(t, 0)
  const request = t.mock.method(globalThis, 'fetch', async (_url: string, init: RequestInit) => {
    assert.match(String(init.body), /epochId/)
    return Response.json({ data: { epoch: { epochId: 1347 } } })
  })
  const result = await reconcile({ ledgerPath })
  assert.equal(request.mock.callCount(), 1)
  assert.equal(result.totalRecords, 0)
  assert.equal(result.currentEpoch, 1347)
})

test('GraphQL skips a malformed event and settles its profitable sibling', async t => {
  const { ledgerPath } = await setup(t)
  const e = event(1, '1003000000')
  const coin = e.suiCoinObject
  const node = {
    timestamp, contents: { type: { repr: e.eventType }, json: e.json },
    transaction: { digest: e.settlementTxDigest, effects: {
      epoch: { epochId: 9 },
      balanceChanges: { nodes: [{ owner: { address: coin.owner }, coinType: { repr: '0x2::sui::SUI' }, amount: e.requesterSuiBalanceChangeMist }] },
      objectChanges: { nodes: [{ address: coin.address, outputState: {
        owner: { address: { address: coin.owner } },
        asMoveObject: { contents: { type: { repr: coin.coinType }, json: { balance: coin.balanceMist } } },
      } }] },
    } },
  }
  const malformed = { ...node, contents: { ...node.contents, json: { afsui_id: '0xb' } } }
  t.mock.method(globalThis, 'fetch', async (_url: string, init: RequestInit) => {
    assert.equal(init.redirect, 'error')
    return Response.json({ data: String(init.body).includes('events(') ? { events: { nodes: [malformed, node] } } : { epoch: { epochId: 9 } } })
  })
  const result = await reconcile({ ledgerPath })
  assert.equal(result.newlySettled.length, 1)
  assert.equal(result.newlySettled[0].realizedNetPnlMist, '2900000')
  assert.equal(result.newlySettled[0].realizedNetPnlBps, 29)
})

test('both Aftermath packages verified once', async () => {
  const config = JSON.parse(await readFile('config/wallets.json', 'utf8'))
  assert.equal(typeof config.liveTradingEnabled,'boolean')
  assert.equal(config.mode, config.liveTradingEnabled?'live':'dry_run')
  for (const address of [v2, AFTERMATH_EVENT_PACKAGE_ID])
    assert.equal(config.verifiedContracts.filter((c: { chain: string; address: string }) =>
      c.chain === 'sui' && c.address === address).length, 1)
})
