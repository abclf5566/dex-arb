import { createHash, randomUUID } from 'node:crypto'
import { existsSync, readFileSync, realpathSync, mkdirSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { basename, join } from 'node:path'
import type { ReplayStamp } from './replayHistory.ts'
import { corridorOwner } from './walletAddress.ts'
import { corridors, exposure, type Corridor } from './corridors.ts'
import { credentialEnv, policyFor, verifiedMiss } from '../cex/registry.ts'
import { loopPolicy, MIN_LIVE_LOOP_USD } from './closedLoopCaps.ts'
import { openTrades, type LedgerRecord } from './ledger.ts'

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
    const data = evidence as { passed?: boolean; depositVerified?: boolean; addressVerified?: boolean; balances?: boolean; lot?: string; tick?: string
        miss?: { status: number; code: string }; ids?: string[] }
    const policy = policyFor(c.exchange)
    const valid = stage === 'checks' ? data.passed === true : stage === 'contract'
        ? data[policy.addressProof] === true && verifiedMiss(policy, data.miss)
            && data.balances === true && !!data.lot && !!data.tick
        : Array.isArray(data.ids) && data.ids.length === 2 && new Set(data.ids).size === 2 && data.ids.every(id => typeof id === 'string' && id)
    if (!valid) throw Error('invalid_rollout_evidence')
}

const dir = 'ledger/rollout'
const receiptPath = (c: Corridor, root = dir) => join(root, c.id + '.json')

function canSimulate(c: Corridor, owner?: string) {
    try {
        const stamp: ReplayStamp = JSON.parse(readFileSync('REPLAY_HISTORY.json', 'utf8'))
        if (!fullSha(stamp.sha) || stamp.sha !== readFileSync('RELEASE_SHA', 'utf8').trim()) return false
        const entry = stamp.corridors[c.id].find(e => e.revision === revision(c))
        if (!entry || !fullSha(entry.commit)) return false
        if (![entry.changed, entry.introduced].every(files => Array.isArray(files) && files.every(f => typeof f === 'string'))) return false
        const map = JSON.parse(readFileSync(new URL('../../config/tx-affecting-files.json', import.meta.url), 'utf8'))
        const touched = entry.changed.concat(entry.introduced).filter(f => Object.hasOwn(map, f))
        return touched.length > 0 && touched.every(f => map[f].tier === 'chain') && corridors.some(peer => {
            if (peer.enabled === false || peer.exchange === c.exchange) return false
            try {
                assertStage(peer, 'loop', peer.wallet === c.wallet ? owner : corridorOwner(peer), true)
                return true
            } catch { return false }
        })
    } catch { return false }
}

export function assertStage(c: Corridor, stage: Stage, owner?: string, liveOnly = false) {
    let receipt: Receipt
    try { receipt = JSON.parse(readFileSync(receiptPath(c), 'utf8')) }
    catch { throw Error('rollout_required_' + stage) }
    if (receipt?.stage !== stage || receipt.revision !== revision(c) || !receipt.at || !receipt.evidence ||
        (stage !== 'checks' && receipt.binding !== binding(c.exchange, owner ?? ''))) throw Error('rollout_required_' + stage)
    if (stage === 'loop' && 'simulated' in receipt.evidence && receipt.evidence.simulated !== false &&
        (liveOnly || receipt.evidence.simulated !== true || !canSimulate(c, owner))) throw Error('rollout_required_loop')
    validateEvidence(stage, receipt.evidence,c)
}
export function advance(c: Corridor, stage: Stage, evidence: object, owner?: string) {
    if (stage === 'loop' && 'simulated' in evidence && evidence.simulated === true) {
        if (!canSimulate(c, owner)) return false
        try { assertStage(c, 'contract', owner) } catch { return false } // Dry runs must preserve existing loop receipts.
    } else if (stage !== 'checks') assertStage(c, stage === 'loop' ? 'contract' : 'checks', owner)
    validateEvidence(stage, evidence,c)
    const receipt: Receipt = { stage, revision: revision(c), at: Date.now(), evidence }
    if (stage === 'checks') rmSync(join(dir, c.id + '.paths.json'), { force: true })
    else receipt.binding = binding(c.exchange, owner ?? '')
    writeReceipt(c, receipt, dir)
    return true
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
    validateEvidence('loop', evidence, c)
    writeReceipt(c, { stage: 'loop', revision: revision(c), binding: binding(c.exchange, owner), at: Date.now(), evidence }, root)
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
    2: ['planned','sui_swap_submitted','sui_swap_confirmed','sui_deposit_submitted','kucoin_deposit_credited','kucoin_sell_transfer_pending',
        'kucoin_sell_submitted','kucoin_sui_bought','kucoin_sui_transfer_pending','withdrawal_submitted','withdrawal_confirmed_onchain','settled']
}
export function verifyLoop(c: Corridor, rows: LedgerRecord[], ids: string[]) {
    if (exposure(rows, c.id).used !== 0) throw Error('unresolved_loop')
    if (ids.length !== 2 || new Set(ids).size !== 2) throw Error('incomplete_loop')
    const { sequential, legUsd } = loopPolicy(c.id)
    if (sequential) {
        const lastA=rows.map(r=>r.tradeId).lastIndexOf(ids[0])
        if (lastA<0 || rows.findIndex(r=>r.tradeId===ids[1])<=lastA) throw Error(c.exchange + '_loop_must_be_sequential')
    }
    for (const [i, id] of ids.entries()) {
        const path = i === 0 ? 1 : 2
        const events = rows.filter(r => r.tradeId === id)
        const final = events.at(-1)
        if (!final || final.state !== 'settled' || !final.before || !final.after || !final.reference || !Number.isFinite(final.realizedUsd) ||
            !final.assetId || !(final.usd >= MIN_LIVE_LOOP_USD && final.usd <= legUsd) ||
            events.some(r => r.dryRun !== false || r.corridorId !== c.id || r.path !== path || r.assetId !== final.assetId || r.usd !== final.usd))
            throw Error('incomplete_loop')
        let cursor = 0
        for (const event of events) if (event.state === flow[path][cursor]) cursor++
        if (cursor !== flow[path].length) throw Error('incomplete_loop')
    }
    return { ids }
}

export function verifyLoopPath(c: Corridor, rows: LedgerRecord[], id: string, path: 1 | 2) {
    if (openTrades(rows.filter(r => (r.corridorId ?? c.id) === c.id)).some(r => r.path === path && r.tradeId !== id))
        throw Error('unresolved_loop')
    const { legUsd } = loopPolicy(c.id)
    const events = rows.filter(r => r.tradeId === id)
    const final = events.at(-1)
    if (!final || final.state !== 'settled' || !final.before || !final.after || !final.reference || !Number.isFinite(final.realizedUsd) ||
        !final.assetId || !(final.usd >= MIN_LIVE_LOOP_USD && final.usd <= legUsd) ||
        events.some(r => r.dryRun !== false || r.corridorId !== c.id || r.path !== path || r.assetId !== final.assetId || r.usd !== final.usd))
        throw Error('incomplete_loop')
    let cursor = 0
    for (const event of events) if (event.state === flow[path][cursor]) cursor++
    if (cursor !== flow[path].length) throw Error('incomplete_loop')
    if (path === 1 && final.disposition !== 'return_to_cex') throw Error('incomplete_loop')
    return { id, path }
}

export function mergeLoopPaths(c: Corridor, path: 1 | 2, id: string, root = dir) {
    const file = join(root, c.id + '.paths.json')
    let saved: { path1?: string; path2?: string } = {}
    try { saved = JSON.parse(readFileSync(file, 'utf8')) } catch { saved = {} }
    if (path === 1) saved.path1 = id
    else saved.path2 = id
    writeReceipt(c, saved, root, file)
    if (saved.path1 && saved.path2 && saved.path1 !== saved.path2) return { ids: [saved.path1, saved.path2] }
    return undefined
}
