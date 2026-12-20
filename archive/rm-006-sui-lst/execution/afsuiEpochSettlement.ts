import { mkdir, readFile, realpath, rename, rm, writeFile } from 'node:fs/promises'
import { basename, dirname, resolve } from 'node:path'
import { randomUUID } from 'node:crypto'
import { sanitizeLogRecord } from '../../rules/ironRules.ts'
import { normalizeCoinType, normalizeSuiId } from './afsuiAtomicPtb.ts'

export const AFTERMATH_EVENT_PACKAGE_ID = '0x7f6ce7ade63857c4fd16ef7783fed2dfc4d7fb7e40615abdb653030b76aef0c6'
export const AFTERMATH_UNSTAKED_EVENT_TYPE = AFTERMATH_EVENT_PACKAGE_ID + '::events::UnstakedEvent'
export const DEFAULT_SUI_GRAPHQL_URL = 'https://graphql.mainnet.sui.io/graphql'
export type AfsuiSettlementStatus = 'pending_epoch_settlement' | 'settled' | 'settlement_overdue'

interface Request {
  txDigest: string
  walletId: string
  requester: string
  afsuiId: string
  requestEpoch: number
}
type Amounts<T> = {
  spentSuiMist: T
  gasUsedMist: T
  providedAfsuiMist: T
  expectedRedeemedSuiMist: T
}
export interface AfsuiEpochSettlementRecord extends Request, Amounts<string> {
  strategyId: 'sui-lst-discount'
  createdAtIso: string
  status: AfsuiSettlementStatus
  settledEpoch: number | null
  settlementTxDigest: string | null
  actualReceivedSuiMist: string | null
  realizedNetPnlMist: string | null
  realizedNetPnlBps: number | null
  settledAtIso: string | null
  circuitBreakerRecorded: boolean
}
type Input = Request & Amounts<string | bigint> & { createdAtIso?: string }
type Row = AfsuiEpochSettlementRecord

function check(ok: unknown): asserts ok {
  if (!ok) throw Error('Invalid afSUI settlement data')
}
function digest(value: string) {
  check(typeof value === 'string' && /^[1-9A-HJ-NP-Za-km-z]{32,64}$/.test(value.trim()))
  return value.trim()
}
function timestamp(value: string) {
  check(typeof value === 'string' && /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d+)?(?:Z|[+-]\d\d:\d\d)$/.test(value)
    && Number.isFinite(Date.parse(value)) && new Date(value.slice(0, 10)).toISOString().startsWith(value.slice(0, 10)))
  return value
}
function epoch(value: unknown) {
  check(typeof value === 'number' && Number.isSafeInteger(value) && value >= 0)
  return value
}
function amount(value: unknown, zero = false) {
  check(typeof value === 'bigint' || (typeof value === 'string' && /^\d+$/.test(value)))
  const n = BigInt(value)
  check(zero ? n >= 0n : n > 0n)
  return n
}
function pending(i: Input): Row {
  check(typeof i.walletId === 'string' && i.walletId.trim())
  return {
    txDigest: digest(i.txDigest), strategyId: 'sui-lst-discount', walletId: i.walletId.trim(),
    requester: normalizeSuiId(i.requester), afsuiId: normalizeSuiId(i.afsuiId),
    requestEpoch: epoch(i.requestEpoch), createdAtIso: timestamp(i.createdAtIso === undefined ? new Date().toISOString() : i.createdAtIso),
    spentSuiMist: String(amount(i.spentSuiMist)), gasUsedMist: String(amount(i.gasUsedMist, true)),
    providedAfsuiMist: String(amount(i.providedAfsuiMist)), expectedRedeemedSuiMist: String(amount(i.expectedRedeemedSuiMist)),
    status: 'pending_epoch_settlement', settledEpoch: null, settlementTxDigest: null,
    actualReceivedSuiMist: null, realizedNetPnlMist: null, realizedNetPnlBps: null,
    settledAtIso: null, circuitBreakerRecorded: false,
  }
}
function settle(row: Row, received: bigint, at: string, tx: string, height: number): Row {
  const spent = BigInt(row.spentSuiMist)
  const pnl = received - spent - BigInt(row.gasUsedMist)
  const bps = Number(pnl * 1000000n / spent) / 100
  check(Number.isFinite(bps) && epoch(height) >= row.requestEpoch)
  return { ...row, status: 'settled', settledEpoch: height, settlementTxDigest: digest(tx),
    actualReceivedSuiMist: String(received), realizedNetPnlMist: String(pnl), realizedNetPnlBps: bps,
    settledAtIso: timestamp(at), circuitBreakerRecorded: true }
}
function validate(row: Row) {
  let expected = pending(row)
  if (row.status === 'settled') {
    expected = settle(expected, amount(row.actualReceivedSuiMist), row.settledAtIso!, row.settlementTxDigest!, row.settledEpoch!)
  } else if (row.status === 'settlement_overdue') expected.status = row.status
  for (const key of Object.keys(expected) as (keyof Row)[]) check(expected[key] === row[key])
  return expected
}

async function ledgerFile(path: string) {
  const file = resolve(path)
  const target = await realpath(file).catch(error => {
    if (error.code !== 'ENOENT') throw error
    return file
  })
  for (const name of [file, target]) {
    if (['wallets.json', 'rules.json', 'bot.config.json', 'sui-lst-scans.jsonl'].includes(basename(name)))
      throw Error('Protected ledger path')
  }
  return file
}
export async function loadAfsuiSettlementLedger(ledgerPath: string): Promise<Row[]> {
  const data = await readFile(await ledgerFile(ledgerPath), 'utf8').catch(error => {
    if (error.code !== 'ENOENT') throw error
    return ''
  })
  const rows = new Map<string, Row>()
  for (const line of data.split('\n')) {
    if (!line.trim()) continue
    const row = validate(JSON.parse(line))
    rows.set(row.txDigest, row)
  }
  return [...rows.values()]
}
export async function writeAfsuiSettlementLedger(ledgerPath: string, records: readonly Row[]) {
  const file = await ledgerFile(ledgerPath)
  const data = records.map(row => JSON.stringify(sanitizeLogRecord(validate(row))) + '\n').join('')
  await mkdir(dirname(file), { recursive: true })
  const tmp = file + '.' + randomUUID()
  try {
    await writeFile(tmp, data, { flag: 'wx' })
    await rename(tmp, file)
  } finally {
    await rm(tmp, { force: true })
  }
}
export async function recordPendingAfsuiUnstake(input: Input, { ledgerPath }: { ledgerPath: string }) {
  const record = pending(input)
  const rows = await loadAfsuiSettlementLedger(ledgerPath)
  const existing = rows.find(r => r.txDigest === record.txDigest)
  if (existing) return { created: false, record: existing }
  await writeAfsuiSettlementLedger(ledgerPath, [...rows, record])
  return { created: true, record }
}
export function toAfsuiCircuitBreakerHistory(records: readonly Row[], { suiPriceUsdt }: { suiPriceUsdt: number }) {
  check(Number.isFinite(suiPriceUsdt) && suiPriceUsdt > 0)
  const seen = new Set<string>()
  return records.flatMap(r => {
    if (r.status !== 'settled' || r.realizedNetPnlMist == null || !r.settledAtIso || seen.has(r.txDigest)) return []
    seen.add(r.txDigest)
    return [{ walletId: r.walletId, strategyId: r.strategyId, txDigest: r.txDigest,
      timestamp: r.settledAtIso, status: 'confirmed' as const, baseAsset: 'SUI',
      netPnlUsdt: Number(BigInt(r.realizedNetPnlMist)) / 1e9 * suiPriceUsdt }]
  })
}

export interface MainnetUnstakedEventCandidate {
  eventType: string
  timestamp: string
  settlementTxDigest: string
  settlementEpoch: number
  json: {
    afsui_id?: unknown
    provided_afsui_amount?: unknown
    sui_id?: unknown
    returned_sui_amount?: unknown
    requester?: unknown
    epoch?: unknown
  }
  requesterSuiBalanceChangeMist: string | null
  suiCoinObject?: { address: string; owner: string; coinType: string; balanceMist: string } | null
}
export interface AfsuiSettlementFetcher {
  fetchCurrentEpoch(): Promise<number>
  fetchUnstakedEvents(params: { eventType: string; limit?: number }): Promise<MainnetUnstakedEventCandidate[]>
}

function id(value: unknown) {
  check(typeof value === 'string')
  return normalizeSuiId(value)
}
function tryId(value: unknown) {
  try { return id(value) } catch { return null }
}
function parseEpoch(value: unknown) {
  return epoch(typeof value === 'string' && /^\d+$/.test(value) ? Number(value) : value)
}
const sui = normalizeCoinType('0x2::sui::SUI')
const coin = normalizeCoinType('0x2::coin::Coin')
function match(row: Row, event: MainnetUnstakedEventCandidate) {
  try {
    const { json, suiCoinObject: output, requesterSuiBalanceChangeMist: credit } = event
    check(normalizeCoinType(event.eventType) === AFTERMATH_UNSTAKED_EVENT_TYPE)
    check(id(json.requester) === row.requester && id(json.afsui_id) === row.afsuiId)
    check(amount(json.provided_afsui_amount) === BigInt(row.providedAfsuiMist))
    check(parseEpoch(json.epoch) >= row.requestEpoch)
    check(output && id(output.address) === id(json.sui_id) && id(output.owner) === row.requester)
    const type = /^([^<>]+)<([^<>]+)>$/.exec(output.coinType)
    check(type && normalizeCoinType(type[1]) === coin && normalizeCoinType(type[2]) === sui)
    // The event reports gross SUI before default_unstake_protocol_fee.
    // Balance changes can aggregate multiple credits to the same requester.
    check(typeof output.balanceMist === 'string' && typeof credit === 'string')
    const received = amount(output.balanceMist)
    check(received <= amount(json.returned_sui_amount) && amount(credit) >= received)
    return settle(row, received, event.timestamp, event.settlementTxDigest, event.settlementEpoch)
  } catch {
    return null
  }
}

interface EventNode {
  timestamp: string
  contents: { type: { repr: string }; json: MainnetUnstakedEventCandidate['json'] }
  transaction: {
    digest: string
    effects: {
      epoch: { epochId: number }
      balanceChanges: { nodes: { owner: { address: string } | null; coinType: { repr: string }; amount: string }[] }
      objectChanges: { nodes: {
        address: string
        outputState: {
          owner: { address?: { address: string } } | null
          asMoveObject: { contents: { type: { repr: string }; json: { balance: string } } } | null
        } | null
      }[] }
    }
  }
}

function graphqlFetcher(url: string): AfsuiSettlementFetcher {
  async function query<T>(query: string, variables = {}): Promise<T> {
    const response = await fetch(url, {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ query, variables }), redirect: 'error', signal: AbortSignal.timeout(10000),
    })
    if (!response.ok) throw Error('Sui GraphQL request failed')
    const result = await response.json() as { data?: T; errors?: unknown[] }
    if (result.errors?.length || !result.data) throw Error('Invalid Sui GraphQL response')
    return result.data
  }
  return {
    async fetchCurrentEpoch() {
      const data = await query<{ epoch: { epochId: number } }>('{ epoch { epochId } }')
      return parseEpoch(data.epoch.epochId)
    },
    async fetchUnstakedEvents({ eventType, limit = 50 }) {
      const data = await query<{ events: { nodes: EventNode[] } }>(`
        query Events($limit: Int!, $eventType: String!) {
          events(last: $limit, filter: { type: $eventType }) {
            nodes {
              contents { type { repr } json }
              timestamp
              transaction {
                digest
                effects {
                  epoch { epochId }
                  balanceChanges(first: 50) { nodes { owner { address } coinType { repr } amount } }
                  objectChanges(first: 50) {
                    nodes {
                      address
                      outputState {
                        owner { ... on AddressOwner { address { address } } }
                        asMoveObject { contents { type { repr } json } }
                      }
                    }
                  }
                }
              }
            }
          }
        }`, { eventType, limit })
      return data.events.nodes.flatMap(({ contents, timestamp, transaction }) => {
        const { json } = contents
        const requester = tryId(json?.requester)
        const suiId = tryId(json?.sui_id)
        if (!requester || !suiId) return []
        const { effects } = transaction
        const change = effects.balanceChanges.nodes.find(c => c.owner &&
          tryId(c.owner.address) === requester && /^0x0*2::sui::SUI$/.test(c.coinType.repr))
        const object = effects.objectChanges.nodes.find(o => tryId(o.address) === suiId)
        const owner = tryId(object?.outputState?.owner?.address?.address)
        const move = object?.outputState?.asMoveObject?.contents
        return {
          eventType: contents.type.repr, timestamp, json, settlementTxDigest: transaction.digest,
          settlementEpoch: parseEpoch(effects.epoch.epochId), requesterSuiBalanceChangeMist: change?.amount ?? null,
          suiCoinObject: object && owner && move ? {
            address: object.address, owner, coinType: move.type.repr, balanceMist: move.json.balance,
          } : null,
        }
      })
    },
  }
}

export async function reconcilePendingAfsuiSettlements(options: {
  ledgerPath: string
  graphqlUrl?: string
  fetcher?: AfsuiSettlementFetcher
}) {
  const rows = await loadAfsuiSettlementLedger(options.ledgerPath)
  const fetcher = options.fetcher ?? graphqlFetcher(options.graphqlUrl ?? DEFAULT_SUI_GRAPHQL_URL)
  const currentEpoch = epoch(await fetcher.fetchCurrentEpoch())
  const eligible = (r: Row) => r.status === 'pending_epoch_settlement' && currentEpoch > r.requestEpoch
  const events = rows.some(eligible)
    ? await fetcher.fetchUnstakedEvents({ eventType: AFTERMATH_UNSTAKED_EVENT_TYPE }) : []
  const newlySettled: Row[] = []
  const newlyOverdue: Row[] = []
  for (const row of rows) {
    if (!eligible(row)) continue
    for (const event of events) {
      const settled = match(row, event)
      if (settled) {
        Object.assign(row, settled)
        newlySettled.push(row)
        break
      }
    }
    if (eligible(row) && currentEpoch >= row.requestEpoch + 2) {
      row.status = 'settlement_overdue'
      newlyOverdue.push(row)
    }
  }
  const changed = newlySettled.length + newlyOverdue.length
  if (changed) await writeAfsuiSettlementLedger(options.ledgerPath, rows)
  const count = (status: AfsuiSettlementStatus) => rows.filter(r => r.status === status).length
  return {
    currentEpoch, totalRecords: rows.length, pendingCount: count('pending_epoch_settlement'),
    settledCount: count('settled'), overdueCount: count('settlement_overdue'),
    newlySettled, newlyOverdue, unchangedCount: rows.length - changed,
  }
}
