import { closeSync, constants, fsyncSync, mkdirSync, openSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { createHash } from 'node:crypto';
import type { LedgerRecord } from './types.ts';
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
    return record;
}

export function loadRecords(path = defaultLedger): LedgerRecord[] {
    try {
        const data = readFileSync(path, 'utf8');
        if (data && !data.endsWith('\n'))
            throw Error('incomplete ledger');
        return data.trimEnd().split('\n').filter(Boolean).map(x => JSON.parse(x));
    }
    catch (e) {
        if ((e as NodeJS.ErrnoException).code === 'ENOENT')
            return [];
        throw e;
    }
}
export const latestStates = (rows: LedgerRecord[]) => new Map(rows.map(r => [r.tradeId, r]));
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
