import { createHash, randomUUID } from 'node:crypto'
import { lstatSync, readFileSync, mkdirSync, renameSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import type { Corridor } from './corridors.ts'
import { exposure } from './corridors.ts'
import type { LedgerRecord } from './ledger.ts'

type Stage = 'checks' | 'contract' | 'loop'
type Receipt = { stage: Stage; revision: string; binding?: string; at: number; evidence: object }
const revision = (c: Corridor) => createHash('sha256').update(JSON.stringify(c)).digest('hex')
// Preserve existing KuCoin receipts across removal of the retired 5 USDT cash-floor field only.
function matchesRevision(c:Corridor, digest:string) {
    if (digest===revision(c)) return true
    if (c.id!=='kucoin-sui' || c.adapterRevision!==1) return false
    const {nativeFloorRaw,refillBelowRaw,...identity}=c
    const previous={...identity,cashFloorCents:500,nativeFloorRaw,refillBelowRaw}
    return revision(previous)===digest
}
const binding = (exchange: string, owner: string) => {
    const key = process.env[exchange.toUpperCase() + '_API_KEY']
    if (!owner || !key) throw Error('missing_account_binding')
    return createHash('sha256').update(JSON.stringify([owner, key])).digest('hex')
}
function validateEvidence(stage: Stage, evidence: object, c: Corridor) {
    const data = evidence as { passed?: boolean; created?: boolean; addressVerified?: boolean; balances?: boolean; lot?: string; tick?: string
        miss?: { status: number; code: string }; ids?: string[] }
    const valid = stage === 'checks' ? data.passed === true : stage === 'contract'
        ? (c.exchange==='gate' ? data.addressVerified===true : data.created===true)
            && data.balances === true && data.lot && data.tick && data.miss?.code && data.miss.status
        : Array.isArray(data.ids) && data.ids.length === 2 && new Set(data.ids).size === 2 && data.ids.every(id => typeof id === 'string' && id)
    if (!valid) throw Error('invalid_rollout_evidence')
}

const dir = 'ledger/rollout'
const receiptPath = (c: Corridor) => join(dir, c.id + '.json')

// An unreadable or incomplete rollout must never look like a pre-rollout installation.
export function hasReceipt(c: Corridor) {
    return lstatSync(receiptPath(c), { throwIfNoEntry: false }) !== undefined
}
export function assertStage(c: Corridor, stage: Stage, owner?: string) {
    let receipt: Receipt
    try { receipt = JSON.parse(readFileSync(receiptPath(c), 'utf8')) }
    catch { throw Error('rollout_required_' + stage) }
    if (receipt?.stage !== stage || !matchesRevision(c,receipt.revision) || !receipt.at || !receipt.evidence ||
        (stage !== 'checks' && receipt.binding !== binding(c.exchange, owner ?? ''))) throw Error('rollout_required_' + stage)
    validateEvidence(stage, receipt.evidence,c)
}
export function advance(c: Corridor, stage: Stage, evidence: object, owner?: string) {
    if (stage !== 'checks') assertStage(c, stage === 'loop' ? 'contract' : 'checks', owner)
    validateEvidence(stage, evidence,c)
    const receipt: Receipt = { stage, revision: revision(c), at: Date.now(), evidence }
    if (stage !== 'checks') receipt.binding = binding(c.exchange, owner ?? '')
    mkdirSync(dir, { recursive: true, mode: 0o700 })
    const tmp = join(dir, randomUUID())
    writeFileSync(tmp, JSON.stringify(receipt), { flag: 'wx', mode: 0o600, flush: true })
    renameSync(tmp, receiptPath(c))
}
const flow = {
    1: ['planned','kucoin_order_placed','kucoin_order_filled','kucoin_withdraw_transfer_pending','withdrawal_submitted',
        'withdrawal_confirmed_onchain','sui_swap_confirmed','kucoin_deposit_credited','kucoin_sell_transfer_pending','kucoin_sell_submitted','settled'],
    2: ['planned','sui_swap_submitted','sui_swap_confirmed','sui_deposit_submitted','kucoin_deposit_credited','kucoin_sell_transfer_pending',
        'kucoin_sell_submitted','kucoin_sui_bought','kucoin_sui_transfer_pending','withdrawal_submitted','withdrawal_confirmed_onchain','settled']
}
export function verifyLoop(c: Corridor, rows: LedgerRecord[], ids: string[]) {
    if (exposure(rows, c.id).used !== 0) throw Error('unresolved_loop')
    if (ids.length !== 2 || new Set(ids).size !== 2) throw Error('incomplete_loop')
    if (c.id==='gate-sui') {
        const lastA=rows.map(r=>r.tradeId).lastIndexOf(ids[0])
        if (lastA<0 || rows.findIndex(r=>r.tradeId===ids[1])<=lastA) throw Error('gate_loop_must_be_sequential')
    }
    for (const [i, id] of ids.entries()) {
        const path = i === 0 ? 1 : 2
        const events = rows.filter(r => r.tradeId === id)
        const final = events.at(-1)
        if (!final || final.state !== 'settled' || !final.before || !final.after || !final.reference || !Number.isFinite(final.realizedUsd) ||
            !final.assetId || !(final.usd >= 1 && final.usd <= (c.id==='gate-sui'?5:2.5)) ||
            events.some(r => r.dryRun !== false || r.corridorId !== c.id || r.path !== path || r.assetId !== final.assetId || r.usd !== final.usd))
            throw Error('incomplete_loop')
        let cursor = 0
        for (const event of events) if (event.state === flow[path][cursor]) cursor++
        if (cursor !== flow[path].length) throw Error('incomplete_loop')
    }
    return { ids }
}
