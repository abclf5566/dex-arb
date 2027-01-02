import { replayHistory, type ReplayStamp } from './replayHistory.ts'
import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { verifyEffects, readTxReceipt, normalizeSuiTxDigest, type TxReceipt } from '../execution/corridor/suiChecks.ts'
import { SUI_TOKEN, canonicalCoinTypeMatches } from '../strategies/kucoin-sui-arb/tokens.ts'
import { latestStates, loadRecords, type LedgerRecord } from './ledger.ts'
import { loopPolicy } from './closedLoopCaps.ts'
import { rebindLoop } from './rollout.ts'
import { corridorOwner, normalizeSuiHexAddress } from './walletAddress.ts'
import type { Corridor } from './corridors.ts'

type ReadTx = (digest: string) => Promise<TxReceipt | null>
type Options = {
    root?: string; ledgerDir?: string; rolloutDir?: string; owner?: string; fromRef?: string; targetRef?: string; now?: number
    readTx?: ReadTx; changedFilesSince?: (fromRef: string) => string[]
}
const sui = SUI_TOKEN.coinType
const json = (path: string) => JSON.parse(readFileSync(path, 'utf8'))

function checkDiff(id: string, root: string, rolloutDir: string, options: Options) {
    const resolve = () => {
        const marker = join(root, 'RELEASE_SHA')
        const sha = existsSync(marker) ? readFileSync(marker, 'utf8').trim() : undefined
        if (sha !== undefined && !/^[a-f0-9]{40}$/.test(sha)) throw Error()
        const revision = options.fromRef ? undefined : json(join(rolloutDir, id + '.json')).revision
        if (!options.fromRef && (typeof revision !== 'string' || !/^[a-f0-9]{64}$/.test(revision))) throw Error()
        const stampPath = join(root, 'REPLAY_HISTORY.json')
        if (sha && existsSync(stampPath) && (!options.targetRef || ['HEAD', sha].includes(options.targetRef))) {
            const stamp: ReplayStamp = json(stampPath)
            if (stamp.sha !== sha) throw Error()
            const entry = stamp.corridors[id]?.find(e => options.fromRef ? e.commit === options.fromRef : e.revision === revision)
            if (entry) {
                if (!/^[a-f0-9]{40}$/.test(entry.commit) || !Array.isArray(entry.changed) ||
                    !entry.changed.every(f => typeof f === 'string')) throw Error()
                return { fromRef: entry.commit, changed: entry.changed }
            }
        }
        const git = replayHistory(root)
        let fromRef = options.fromRef
        if (fromRef && options.changedFilesSince) return { fromRef, changed: options.changedFilesSince(fromRef) }
        const target = git.commit(options.targetRef ?? sha ?? 'HEAD')
        if (!fromRef) {
            for (const entry of git.revisions(id, target)) {
                if (entry.revision === revision) { fromRef = entry.commit; break }
            }
        }
        if (!fromRef) throw Error()
        return { fromRef, changed: options.changedFilesSince?.(fromRef) ?? git.diff(git.commit(fromRef), target) }
    }
    let result: ReturnType<typeof resolve>
    try { result = resolve() } catch { throw Error('cannot_resolve_receipt_revision') }
    const { fromRef, changed } = result
    const map: Record<string, { corridors: 'all' | string[] }> = json(join(root, 'config/tx-affecting-files.json'))
    const touched = changed.filter(file => {
        const scope = map[file]?.corridors
        return scope === 'all' || scope?.includes(id)
    })
    if (touched.length) throw Error('tx_affecting_diff:' + touched.join(','))
    return fromRef
}

function latestTrade(rows: LedgerRecord[], settled: LedgerRecord[], path: 1 | 2, now: number) {
    const final = settled.find(r => r.path === path)
    if (!final) throw Error('missing_settled_path' + path)
    if (!Number.isFinite(final.at) || now - final.at > 7 * 86_400_000 || final.at > now) throw Error('path' + path + '_older_than_7d')
    const asset = final.assetId
    if (!asset?.trim()) throw Error('missing_asset_id')
    const events = rows.filter(r => r.tradeId === final.tradeId)
    if (events.some(r => r.path !== path || (r.assetId && !canonicalCoinTypeMatches(r.assetId, asset)))) throw Error('trade_mismatch')
    const last = (state: LedgerRecord['state']) => events.filter(r => r.state === state).at(-1)
    return { final, asset, swap: last('sui_swap_confirmed'), deposit: last('sui_deposit_submitted') }
}

function positive(value?: string) {
    if (typeof value !== 'string' || !/^[1-9]\d*$/.test(value)) throw Error('invalid_movement')
    return BigInt(value)
}

async function effects(digest: string, read: ReadTx) {
    const receipt = await read(digest)
    if (receipt?.status !== 'SUCCESS' || receipt.gasMist === undefined) throw Error('invalid_tx_receipt:' + digest)
    return { success: true, digest, gasEffects: { netRaw: receipt.gasMist }, balanceChanges: receipt.balanceChanges }
}

async function replay(trade: ReturnType<typeof latestTrade>, owner: string, read: ReadTx) {
    const { final, asset, swap, deposit } = trade
    const digest = normalizeSuiTxDigest(swap?.reference)
    if (!digest) throw Error('missing_swap_digest')
    const digests = [digest], first = final.path === 1
    const movement = { ...final.knownMovements, ...swap?.knownMovements }
    const output = positive(first ? movement.suiReceivedRaw : movement.receivedRaw)
    const swapEffects = await effects(digest, read)
    const wallet = normalizeSuiHexAddress(owner)
    const input = first && movement.soldRaw === undefined
        ? -swapEffects.balanceChanges.filter(b => normalizeSuiHexAddress(b.owner) === wallet && canonicalCoinTypeMatches(b.coinType, asset))
            .reduce((sum, b) => sum + b.amount, 0n)
        : positive(first ? movement.soldRaw : movement.spentSuiMist)
    const coinOut = first ? sui : asset
    const intent = { owner, coinOut, funding: 'addressBalance' as const, protocols: [] }
    const checked = verifyEffects({
        ...intent, kind: 'swap', recipient: owner, coinIn: first ? asset : sui, amountRaw: input, minOutRaw: output
    }, swapEffects)
    if (checked.spent !== input || checked.output !== output) throw Error('swap_amount_mismatch')
    if (!first && movement.swapGasMist !== undefined && checked.gas !== BigInt(movement.swapGasMist)) throw Error('swap_gas_mismatch')

    const transfer = normalizeSuiTxDigest(deposit?.reference)
    let gas = checked.gas
    if (transfer && transfer !== digest) {
        const dep = await effects(transfer, read)
        const amount = first ? positive(deposit?.knownMovements?.suiTransferredRaw ?? final.knownMovements?.suiTransferredRaw) : output
        let recipient = swap?.knownMovements?.depositAddress
        if (first) {
            const credits = dep.balanceChanges.filter(b => b.amount > 0n && canonicalCoinTypeMatches(b.coinType, sui)
                && normalizeSuiHexAddress(b.owner) !== wallet)
            if (credits.length !== 1) throw Error('ambiguous_sui_credit')
            recipient = credits[0].owner
        }
        if (!recipient) throw Error('missing_deposit_address')
        const result = verifyEffects({ ...intent, kind: 'transfer', recipient, coinIn: coinOut, amountRaw: amount, minOutRaw: amount }, dep)
        if (result.output !== amount) throw Error('deposit_amount_mismatch')
        gas += result.gas
        digests.push(transfer)
    }
    const paid = final.knownMovements?.gasPaidMist
    if (!first && paid !== undefined && gas !== BigInt(paid)) throw Error('total_gas_mismatch')
    return digests
}

export async function replayRebindCorridor(c: Corridor, options: Options = {}) {
    const { root = '.', ledgerDir = join(root, 'ledger'), rolloutDir = join(ledgerDir, 'rollout'), now = Date.now() } = options
    const corridor = c.id
    try {
        const fromRef = checkDiff(corridor, root, rolloutDir, options)
        const files = [join(ledgerDir, corridor + '-exec.jsonl'), loopPolicy(corridor, ledgerDir).ledger]
        const rows = files.flatMap(file => loadRecords(file)).filter(r => r.dryRun === false && (r.corridorId ?? 'kucoin-sui') === corridor)
        const settled = [...latestStates(rows).values()].filter(r => r.state === 'settled' && r.outcome !== 'reconciled')
            .sort((a, b) => b.at - a.at)
        const p1 = latestTrade(rows, settled, 1, now), p2 = latestTrade(rows, settled, 2, now)
        const owner = options.owner ?? corridorOwner(c)
        const read = options.readTx ?? (d => readTxReceipt(d, true))
        const digests = { path1: await replay(p1, owner, read), path2: await replay(p2, owner, read) }
        const sourceTradeIds: [string, string] = [p1.final.tradeId, p2.final.tradeId]
        rebindLoop(c, { ids: sourceTradeIds, rebound_by_replay: true, sourceTradeIds, digests, fromRef }, owner, rolloutDir)
        return { ok: true as const, corridor, adapterRevision: c.adapterRevision, sourceTradeIds, digests, fromRef }
    } catch (error) {
        return { ok: false as const, corridor, reason: error instanceof Error ? error.message : 'replay_failed' }
    }
}
