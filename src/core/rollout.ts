import { createHash, randomUUID } from 'node:crypto'
import { existsSync, readFileSync, realpathSync, mkdirSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { basename, join } from 'node:path'
import { exposure, ledgerFor, loopPolicy, MIN_LIVE_LOOP_USD, type Corridor } from './corridors.ts'
import { credentialEnv, policyFor, verifiedMiss } from '../cex/registry.ts'
import { loadRecords, openTrades, type LedgerRecord } from './ledger.ts'

type Stage = 'checks' | 'contract' | 'loop'
type Receipt = { stage: Stage; revision: string; binding?: string; at: number; evidence: object }
const revision = (c: Corridor) => createHash('sha256').update(JSON.stringify(c)).digest('hex')
export const corridorRevision = revision
const binding = (exchange: string, owner: string) => {
    const key = process.env[credentialEnv(exchange).key]
    if (!owner || !key) throw Error('missing_account_binding')
    return createHash('sha256').update(JSON.stringify([owner, key])).digest('hex')
}
function validateEvidence(stage: Stage, evidence: object, c: Corridor) {
    const data = evidence as { passed?: boolean; depositVerified?: boolean; addressVerified?: boolean; balances?: boolean
        lot?: string; tick?: string; miss?: { status: number; code: string }; ids?: string[] }
    const policy = policyFor(c.exchange)
    const valid = stage === 'checks' ? data.passed === true : stage === 'contract'
        ? data[policy.addressProof] === true && verifiedMiss(policy, data.miss)
            && data.balances === true && !!data.lot && !!data.tick
        : Array.isArray(data.ids) && data.ids.length === 2 && data.ids[0] !== data.ids[1] &&
            data.ids.every(id => typeof id === 'string' && id)
    if (!valid) throw Error('invalid_rollout_evidence')
}

const dir = 'ledger/rollout'
const receiptPath = (c: Corridor, root = dir) => join(root, c.id + '.json')

function readStage(c: Corridor, stage: Stage, owner?: string, root = dir) {
    let receipt: Receipt
    try {
        receipt = JSON.parse(readFileSync(receiptPath(c, root), 'utf8'))
        if (receipt?.stage !== stage || !receipt.at || !receipt.evidence ||
            typeof receipt.revision !== 'string' || !/^[a-f0-9]{64}$/.test(receipt.revision) ||
            (stage !== 'checks' && receipt.binding !== binding(c.exchange, owner ?? ''))) throw Error()
    } catch { throw Error('rollout_required_' + stage) }
    validateEvidence(stage, receipt.evidence, c)
    return receipt.revision
}
export function rolloutMode(c: Corridor, owner?: string, root = dir): 'loop' | 'canary' {
    return readStage(c, 'loop', owner, root) === revision(c) ? 'loop' : 'canary'
}
export function assertStage(c: Corridor, stage: Stage, owner?: string) {
    if (readStage(c, stage, owner) !== revision(c)) throw Error('rollout_required_' + stage)
}
export function assertLoopReady(c: Corridor, owner?: string) {
    try { return assertStage(c, 'contract', owner) } catch {
        try { readStage(c, 'loop', owner) } catch { throw Error('rollout_required_contract') }
    }
}
export function advance(c: Corridor, stage: Stage, evidence: object, owner?: string) {
    if (stage !== 'checks') assertStage(c, stage === 'loop' ? 'contract' : 'checks', owner)
    writeStage(c, stage, evidence, owner, dir)
    return true
}
function writeStage(c: Corridor, stage: Stage, evidence: object, owner: string | undefined, root: string) {
    validateEvidence(stage, evidence, c)
    const receipt: Receipt = { stage, revision: revision(c), at: Date.now(), evidence }
    if (stage === 'checks') rmSync(join(root, c.id + '.paths.json'), { force: true })
    else receipt.binding = binding(c.exchange, owner ?? '')
    writeReceipt(c, receipt, root)
}
function writeReceipt(c: Corridor, data: object, root: string, file = receiptPath(c, root)) {
    mkdirSync(root, { recursive: true, mode: 0o700 })
    const tmp = join(root, randomUUID())
    writeFileSync(tmp, JSON.stringify(data), { flag: 'wx', mode: 0o600, flush: true })
    renameSync(tmp, file)
}
export function rebindLoop(c: Corridor, evidence: {
    ids: [string, string]; rebound_by_replay: true; sourceTradeIds: [string, string]
    digests: { path1: string[]; path2: string[] }; fromRef: string
}, owner: string, root = dir) {
    writeStage(c, 'loop', evidence, owner, root)
}
// Stage 1 is split: the full check runs off the VPS and binds its result to a commit; the VPS only verifies that proof.
type CheckProof = { sha: string; passed: boolean; at: number; corridors: Record<string, { adapterRevision: number; revision: string }> }
const fullSha = (sha: unknown): sha is string => typeof sha === 'string' && /^[0-9a-f]{40}$/.test(sha)
export function checkProof(sha: string, all: readonly Corridor[]): CheckProof {
    if (!fullSha(sha)) throw Error('invalid_check_sha')
    return { sha, passed: true, at: Date.now(),
        corridors: Object.fromEntries(all.map(c => [c.id, { adapterRevision: c.adapterRevision, revision: revision(c) }])) }
}
export function releaseSha(root: string) {
    const file = join(root, 'RELEASE_SHA'), name = basename(realpathSync(root))
    const sha = existsSync(file) ? readFileSync(file, 'utf8').trim() : ''
    if (!fullSha(sha) || !/^[0-9a-f]{7,40}$/.test(name) || !sha.startsWith(name)) throw Error('release_sha_unknown')
    return sha
}
export function acceptChecks(c: Corridor, proof: CheckProof, sha: string, ready: { config: () => boolean; credentials: () => boolean }) {
    if (proof?.passed !== true || !fullSha(proof.sha) || !proof.at) throw Error('invalid_check_proof')
    if (proof.sha !== sha) throw Error('check_sha_mismatch')
    const checked = proof.corridors?.[c.id]
    if (checked?.adapterRevision !== c.adapterRevision) throw Error('check_adapter_revision_mismatch')
    if (checked.revision !== revision(c)) throw Error('check_corridor_mismatch')
    let configured = false
    try { configured = ready.config() } catch { /* reported below */ }
    if (!configured) throw Error('check_config_invalid')
    if (!ready.credentials()) throw Error(c.exchange + '_credentials_missing')
    advance(c, 'checks', { passed: true, sha, adapterRevision: c.adapterRevision, checkedAt: proof.at })
}
const flow = {
    1: ['planned','kucoin_order_placed','kucoin_order_filled','kucoin_withdraw_transfer_pending','withdrawal_submitted',
        'withdrawal_confirmed_onchain','sui_swap_confirmed','sui_deposit_submitted',
        'kucoin_deposit_credited','kucoin_sell_transfer_pending','kucoin_sell_submitted','settled'],
    2: ['planned','sui_swap_submitted','sui_swap_confirmed','sui_deposit_submitted','kucoin_deposit_credited',
        'kucoin_sell_transfer_pending','kucoin_sell_submitted','kucoin_sui_bought','kucoin_sui_transfer_pending',
        'withdrawal_submitted','withdrawal_confirmed_onchain','settled']
}
export function verifyLoop(c: Corridor, rows: LedgerRecord[], ids: string[]) {
    if (exposure(rows, c.id).used !== 0) throw Error('unresolved_loop')
    if (ids.length !== 2 || new Set(ids).size !== 2) throw Error('incomplete_loop')
    if (loopPolicy(c.id).sequential) {
        const lastA=rows.map(r=>r.tradeId).lastIndexOf(ids[0])
        if (lastA<0 || rows.findIndex(r=>r.tradeId===ids[1])<=lastA) throw Error(c.exchange + '_loop_must_be_sequential')
    }
    verifyLeg(c, rows, ids[0], 1)
    verifyLeg(c, rows, ids[1], 2)
    return { ids }
}
export function verifyLoopPath(c: Corridor, rows: LedgerRecord[], id: string, path: 1 | 2) {
    if (openTrades(rows.filter(r => (r.corridorId ?? c.id) === c.id)).some(r => r.path === path && r.tradeId !== id))
        throw Error('unresolved_loop')
    const final = verifyLeg(c, rows, id, path)
    if (path === 1 && final.disposition !== 'return_to_cex') throw Error('incomplete_loop')
    return { id, path }
}
function verifyLeg(c: Corridor, rows: LedgerRecord[], id: string, path: 1 | 2) {
    const { legUsd } = loopPolicy(c.id)
    const events = rows.filter(r => r.tradeId === id)
    const final = events.at(-1)
    if (!final || final.state !== 'settled' || !final.before || !final.after || !final.reference || !Number.isFinite(final.realizedUsd) ||
        !final.assetId || !(final.usd >= MIN_LIVE_LOOP_USD && final.usd <= legUsd) ||
        events.some(r => r.dryRun !== false || r.corridorId !== c.id || r.path !== path ||
            r.assetId !== final.assetId || r.usd !== final.usd))
        throw Error('incomplete_loop')
    let cursor = 0
    for (const event of events) if (event.state === flow[path][cursor]) cursor++
    if (cursor !== flow[path].length) throw Error('incomplete_loop')
    return final
}

type Leg = { path: 1 | 2; id: string }
function savePath(c: Corridor, root: string, leg?: Leg, ledgerPath?: string | readonly string[]) {
    const file = join(root, c.id + '.paths.json'), current = revision(c)
    let saved: { revision: string; path1?: string; path2?: string } = { revision: current }
    try {
        const prior = JSON.parse(readFileSync(file, 'utf8'))
        if (prior?.revision === current) saved = prior
    } catch (error) {
        if (!leg && (error as NodeJS.ErrnoException).code === 'ENOENT') return
        if (!(error instanceof SyntaxError) && (error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
    }
    if (ledgerPath !== undefined) {
        const rows = (Array.isArray(ledgerPath) ? ledgerPath : [ledgerPath]).flatMap(loadRecords)
        const valid = (path: 1 | 2, id?: string) => {
            const first = id && rows.find(r => r.tradeId === id && r.dryRun !== true)
            return first && first.state === 'planned' && first.dryRun === false && first.path === path &&
                (first.corridorId ?? c.id) === c.id && first.corridorRevision === current
        }
        if (!valid(1, saved.path1)) delete saved.path1
        if (!valid(2, saved.path2)) delete saved.path2
        if (leg && !valid(leg.path, leg.id)) leg = undefined
    }
    if (leg) {
        const key = leg.path === 1 ? 'path1' : 'path2'
        if (ledgerPath === undefined || !saved[key]) saved[key] = leg.id
    }
    if (saved.path1 || saved.path2) writeReceipt(c, saved, root, file)
    else rmSync(file, { force: true })
    if (leg && saved.path1 && saved.path2 && saved.path1 !== saved.path2) return { ids: [saved.path1, saved.path2] }
}
export function mergeLoopPaths(c: Corridor, path: 1 | 2, id: string, root = dir) {
    return savePath(c, root, { path, id })
}
export const cleanCanaryPaths = (c: Corridor, ledgerPath: string | readonly string[], root = dir) => savePath(c, root, undefined, ledgerPath)
export function recordCanarySettlement(c: Corridor, path: 1 | 2, id: string, owner: string, root = dir,
    ledgerPath: string | readonly string[] = [ledgerFor(c), loopPolicy(c.id).ledger]) {
    const evidence = savePath(c, root, { path, id }, ledgerPath)
    if (!evidence) return false
    writeStage(c, 'loop', { ...evidence, canary: true }, owner, root)
    rmSync(join(root, c.id + '.paths.json'), { force: true })
    return true
}
