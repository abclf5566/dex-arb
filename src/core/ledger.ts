import { closeSync, constants, fsyncSync, mkdirSync, openSync, readFileSync, writeFileSync } from 'node:fs';
import { basename, dirname } from 'node:path';
import { dashboardResult, signalDashboard } from './dashboardEvent.ts';
import { createHash } from 'node:crypto';
type Common = 'planned' | 'sui_swap_submitted' | 'settled' | 'aborted' | 'failed' | 'manual_reconcile_required';
type DepositSale = 'sell_slice_filled' |
    'sui_swap_confirmed' | 'sui_deposit_submitted' | 'kucoin_deposit_credited' | 'kucoin_sell_transfer_pending' | 'kucoin_sell_submitted'
export type Path1State = Common | DepositSale | 'kucoin_transfer_pending' | 'unreferenced_deposit_cleared'
     | 'kucoin_order_placed' | 'kucoin_order_filled' | 'kucoin_withdraw_transfer_pending' | 'withdrawal_submitted' | 'withdrawal_confirmed_onchain';
export type Path2State = Common | DepositSale | 'sui_swap_settled' | 'deposit_transfer_pending' | 'deposit_transfer_failed'
    | 'kucoin_sui_buy_submitted' | 'kucoin_sui_bought' |
    'kucoin_sui_transfer_pending' | 'withdrawal_submitted' | 'withdrawal_confirmed_onchain';

export interface LedgerRecord {
    recordType?: 'settlement_correction' | 'archive_import';
    archiveImport?: {
        kind: 'manual' | 'settled'
        sourceFile: string
        originalUsd: number
        realizedUsd: number
        evidence: { txDigests: string[]; orderIds: string[]; details?: unknown }
        reason: string
        originalReason?: string
        conclusion?: string
        treatment?: string
    };
    supersedes?: { at: number; state: Path1State | Path2State; realizedUsd: number; reference?: string };
    previousRealizedUsd?: number;
    correctionOrderId?: string;
    correctionReason?: string;
    corridorId?: string;
    walletId?: string;
    assetId?: string | null;
    assetIdMissing?: true;
    disposition?: 'retain_native' | 'return_to_cex' | 'replenish_native' | 'manual_reconcile_liquidated';
    outcome?: 'settled' | 'aborted' | 'gas_only' | 'partial' | 'manual' | 'reconciled';
    knownMovements?: Record<string,string>;
    tradeId: string;
    path: 1 | 2;
    symbol: string;
    usd: number;
    dryRun: boolean;
    at: number;
    state: Path1State | Path2State;
    reason?: string;
    detail?: string;
    before?:Record<string,string>; after?:Record<string,string>;
    realizedUsd?: number;
    realizedBps?: number;
    suiDeltaRaw?: string;
    reference?: string;
    sellSize?: string;
    netUsdt?: string;
    remainingSize?: string;
    edgeBps?: number;
}

export const defaultLedger = 'ledger/kucoin-sui-exec.jsonl';
export const tradeId = (path:number,symbol:string,usd:number,bucket=Math.floor(Date.now()/60000)) =>
    createHash('sha256').update(JSON.stringify([path,symbol,usd,bucket])).digest('hex').slice(0, 24);
export const clientOid = (id: string, step: string) => id + '-' + step;

export function appendTransition(record: LedgerRecord, path = defaultLedger) {
    mkdirSync(dirname(path), { recursive: true });
    const { O_WRONLY, O_APPEND, O_CREAT, O_NOFOLLOW } = constants;
    const fd = openSync(path, O_WRONLY | O_APPEND | O_CREAT | O_NOFOLLOW, 0o600);
    try {
        writeFileSync(fd, JSON.stringify(record) + '\n');
        fsyncSync(fd);
    } finally {
        closeSync(fd);
    }
    // Fire only after durable live writes. Monitoring must never change the result of an append.
    const dir = dirname(path)
    const root = basename(dir) === 'closed-loop' ? dirname(dir) : dir
    if (!record.dryRun && basename(root) === 'ledger' && dashboardResult(record)) void signalDashboard(root).catch(() => {})
    return record;
}

// Use the same token boundary for newly redacted messages and legacy ledger details.
export function ledgerFailureInfo(message: string) {
    const code = /^[a-z][a-z0-9]*(?:_[a-z0-9]+)+(?=\s|$)/.exec(message)?.[0]
    if (!code) return { reason: message.slice(0, 480) }
    return message.slice(code.length).trim() ? { reason: code, detail: message.slice(0, 480) } : { reason: code }
}

export function parseRecords(data: string): LedgerRecord[] {
    if (data && !data.endsWith('\n'))
        throw Error('incomplete ledger');
    return data.trimEnd().split('\n').filter(Boolean).map(line => {
        const row: LedgerRecord = JSON.parse(line)
        if (row.reason === 'execution_failed' && typeof row.detail === 'string' && row.detail.trim())
            row.reason = ledgerFailureInfo(row.detail).reason
        return row
    });
}

export function loadRecords(path = defaultLedger): LedgerRecord[] {
    try {
        return parseRecords(readFileSync(path, 'utf8'));
    }
    catch (e) {
        if ((e as NodeJS.ErrnoException).code === 'ENOENT')
            return [];
        throw e;
    }
}
// Each file belongs to one corridor. A simulated event cannot supersede a live trade.
export function latestStates(rows: LedgerRecord[]) {
    const states = new Map<string, LedgerRecord>()
    for (const row of rows) {
        if (row.dryRun && states.get(row.tradeId)?.dryRun === false) continue
        states.set(row.tradeId, row)
    }
    return states
}
// Single definition of a closed trade, shared by exposure, the ledger lint, deploy idle checks and reconciliation.
export const isTerminal = (r: Pick<LedgerRecord, 'state' | 'realizedUsd'>) =>
    r.state === 'settled' || r.state === 'aborted' || (r.state === 'failed' && Number.isFinite(r.realizedUsd));
export const openTrades = (rows: LedgerRecord[]) => [...latestStates(rows).values()].filter(r => !r.dryRun && !isTerminal(r));
export const hasTrade = (rows: LedgerRecord[], id: string) => latestStates(rows).has(id);
export const inFlight = (rows: LedgerRecord[],path?:1|2) =>
    [...latestStates(rows).values()].filter(r => (!path||r.path===path) && !r.dryRun && !['settled', 'failed', 'aborted'].includes(r.state));
const day = (at: number) => Math.floor((at + 28800000) / 86400000);

export const hasManualReconcile=(rows:LedgerRecord[])=>[...latestStates(rows.filter(r=>!r.dryRun)).values()].some(r=>
    r.state==="manual_reconcile_required"||r.state==="failed"&&r.realizedUsd===undefined)
export function riskStats(rows:LedgerRecord[],now=Date.now(),options?:{path?:1|2;ignoreActiveInFlight?:boolean}){
    if(hasManualReconcile(rows)||!options?.ignoreActiveInFlight&&inFlight(rows,options?.path).length) throw Error("manual_reconcile_required")
    let dailyPnl = 0, failures = 0;
    for (const r of [...latestStates(rows).values()].sort((a, b) => a.at - b.at)) {
        if (r.dryRun)
            continue;
        if (day(r.at) === day(now))
            dailyPnl += r.realizedUsd ?? 0;
        if (r.state === 'settled')
            failures = 0;
        if (['failed', 'manual_reconcile_required'].includes(r.state))
            failures++;
    }
    return { dailyPnl, failures };
}

const states: Record<LedgerRecord['state'], true> = {
  planned: true, sui_swap_submitted: true, settled: true, aborted: true, failed: true, manual_reconcile_required: true,
  sell_slice_filled: true, sui_swap_confirmed: true, sui_swap_settled: true, deposit_transfer_pending: true,
  deposit_transfer_failed: true, sui_deposit_submitted: true, unreferenced_deposit_cleared: true, kucoin_deposit_credited: true,
  kucoin_sell_transfer_pending: true, kucoin_sell_submitted: true, kucoin_transfer_pending: true, kucoin_order_placed: true,
  kucoin_order_filled: true, kucoin_withdraw_transfer_pending: true, withdrawal_submitted: true, withdrawal_confirmed_onchain: true,
  kucoin_sui_buy_submitted: true, kucoin_sui_bought: true, kucoin_sui_transfer_pending: true,
}
// manual_reconcile_liquidated closes a reconciled trade whose funds were recovered outside the engine.
const dispositions = ['retain_native', 'return_to_cex', 'replenish_native', 'manual_reconcile_liquidated']
const isStr = (v: unknown) => typeof v === 'string'
const isNum = (v: unknown) => typeof v === 'number' && Number.isFinite(v)
const isMap = (v: unknown) => !!v && typeof v === 'object' && !Array.isArray(v) && Object.values(v).every(isStr)
const required: Record<string, (v: unknown) => boolean> = {
  tradeId: v => isStr(v) && v !== '', path: v => v === 1 || v === 2, symbol: isStr, usd: v => isNum(v) && (v as number) > 0,
  dryRun: v => typeof v === 'boolean', at: isNum, state: v => isStr(v) && Object.hasOwn(states, v as string),
}
const optional: Record<string, (v: unknown) => boolean> = {
  ...Object.fromEntries([
    'corridorId', 'walletId', 'assetId', 'reason', 'detail', 'suiDeltaRaw', 'reference', 'sellSize', 'netUsdt', 'remainingSize'
  ].map(k => [k, isStr])),
  recordType: v => v === 'settlement_correction' || v === 'archive_import',
  previousRealizedUsd: isNum, correctionOrderId: isStr, correctionReason: isStr,
  supersedes: v => {
    if (!v || typeof v !== 'object' || Array.isArray(v)) return false
    const { at, state, realizedUsd, reference } = v as Record<string, unknown>
    return isNum(at) && required.state(state) && isNum(realizedUsd) && (reference === undefined || isStr(reference))
  },
  realizedUsd: isNum, realizedBps: isNum, edgeBps: isNum, before: isMap, after: isMap, knownMovements: isMap,
  outcome: v => ['settled', 'aborted', 'gas_only', 'partial', 'manual', 'reconciled'].includes(v as string),
  disposition: v => dispositions.includes(v as string),
}
export function lintLedger(text: string, corridorId?: string) {
  const out: string[] = [], closed = new Map<string, string>()
  if (text && !text.endsWith('\n')) out.push('missing trailing newline')
  text.split('\n').forEach((line, i) => {
    if (!line) return
    const bad = (msg: string) => out.push('line ' + (i + 1) + ': ' + msg)
    let r: Record<string, unknown>
    try { r = JSON.parse(line) } catch { return void bad('invalid JSON') }
    if (!r || typeof r !== 'object' || Array.isArray(r)) return void bad('not an object')
    for (const [k, ok] of Object.entries(required)) if (!ok(r[k])) bad('invalid ' + k)
    for (const [k, ok] of Object.entries(optional)) {
      if (k === 'assetId' && r[k] === null && r.recordType === 'archive_import' && r.assetIdMissing === true) continue
      if (r[k] !== undefined && !ok(r[k])) bad('invalid ' + k)
    }
    if (corridorId && (r.corridorId ?? 'kucoin-sui') !== corridorId) bad('corridor mismatch')
    if (r.dryRun !== false) return
    const id = String(r.tradeId)
    const correction = closed.get(id) === 'settled' && r.recordType === 'settlement_correction' && r.state === 'settled' &&
      isNum(r.realizedUsd) && r.supersedes !== undefined && isStr(r.correctionOrderId) && isStr(r.correctionReason)
    if (closed.has(id) && !correction) bad('record after terminal state for ' + id)
    if (r.state === 'settled' && !isNum(r.realizedUsd)) bad('settled without realizedUsd')
    if (isTerminal(r as unknown as LedgerRecord)) closed.set(id, String(r.state))
  })
  return out
}
