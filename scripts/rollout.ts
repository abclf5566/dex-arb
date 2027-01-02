import { cliInvoked } from '../src/cli/cliInvoked.ts'
import './rolloutEnv.ts'
import { execFileSync, spawnSync } from 'node:child_process'
import { readFileSync, realpathSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { randomUUID } from 'node:crypto'
import { parseArgs } from 'node:util'
import { bind, validateAdapters, corridorFor, primary } from '../src/adapters/index.ts'
import { acceptChecks, advance, assertStage, checkProof, releaseSha } from '../src/core/rollout.ts'
import { replayRebindCorridor } from '../src/core/receiptReplay.ts'
import { corridors, type Corridor } from '../src/core/corridors.ts'
import { validate } from '../src/execution/corridor/discovery.ts'
import { redactErrorMessage } from '../src/cex/errors.ts'
import { policyFor } from '../src/cex/registry.ts'
import { hasCredentials, proxyFor } from '../src/cex/ccxtFactory.ts'
import { createKucoinPrivateClient } from '../src/cex/kucoinPrivateClient.ts'
import { assertValidLiveDepositAddress, loadPolicy } from '../src/execution/corridor/riskGuard.ts'
import { baseLot, raw } from '../src/core/amounts.ts'
import { canonicalCoinTypeMatches, SUI_TOKEN } from '../src/strategies/kucoin-sui-arb/tokens.ts'

export async function verifyDeposit(chain:string,symbol:string,coinType:string,owner:string,address:string,
    read=createKucoinPrivateClient({live:false}).getDepositAddress) {
    const entries=await read(symbol,chain)
    for(const e of entries) {
        if((e.chainId ?? e.chain)?.toLowerCase()!==chain.toLowerCase() || e.currency!==symbol ||
            (e.to ?? 'main').toLowerCase()!=='main' || (e.memo!=null && e.memo!=='') ||
            !('contractAddress' in e) || typeof e.contractAddress!=='string' || !canonicalCoinTypeMatches(e.contractAddress,coinType))continue
        try { if(assertValidLiveDepositAddress(e.address,owner)===address)return } catch { continue }
    }
    throw Error('deposit_readback_mismatch')
}

async function probe(c:Corridor,symbol:string) {
    assertStage(c,'checks')
    validate([symbol])
    const {owner}=loadPolicy(undefined, c)
    let miss:{status:number;code:string}|undefined
    const {exchange,chain}=bind(c,{
        owner,live:true,proxyUrl:proxyFor(c.exchange),
        onLookupMiss(status,code){miss={status,code}}
    })
    const targets=await validateAdapters(c).discover({symbols:[symbol],includeSuspended:false,live:true})
    if(targets.length!==1)throw Error('target_unavailable')
    const [token]=targets
    const [order,accounts,native,info,status,sui]=await Promise.all([
        exchange.getOrderByClientOid(randomUUID().replaceAll('-',''),token.kucoinSymbol),exchange.getAccounts('USDT'),
        chain.balance(owner,SUI_TOKEN.coinType),exchange.market(token.kucoinSymbol),exchange.network(symbol),exchange.network('SUI')
    ])
    if(order!==null || !miss)throw Error('unverified_order_miss')
    if(!accounts.length || native<0n || accounts.some(a=>a.currency!=='USDT' || raw(a.available,18)<0n))throw Error('unverified_balances')
    if(!info.enableTrading || !status?.isDepositEnabled || !status.isWithdrawEnabled || chain.canonical(status.contractAddress)!==token.coinType ||
        !sui?.isDepositEnabled || !sui.isWithdrawEnabled)throw Error('transfer_contract_unverified')
    baseLot(info.baseIncrement,token.decimals)
    baseLot(info.priceIncrement,10)
    baseLot(info.quoteIncrement,18)
    const address=await exchange.depositAddress(symbol,owner)
    const {addressProof}=policyFor(c.exchange)
    if(addressProof==='depositVerified')await verifyDeposit(c.chain,symbol,token.coinType,owner,address)
    else if(await exchange.depositAddress(symbol,owner)!==address)throw Error('deposit_readback_mismatch')
    const evidence={symbol,miss,lot:info.baseIncrement,tick:info.priceIncrement,balances:true,[addressProof]:true}
    advance(c,'contract',evidence,owner)
    console.log(JSON.stringify(evidence))
}

const root = realpathSync(fileURLToPath(new URL('..', import.meta.url)))
// Local or CI only. Writes a proof bound to a clean HEAD and never touches receipts.
function localChecks(out: string) {
    const git = (...args: string[]) => execFileSync('git', ['-C', root, ...args], { encoding: 'utf8' }).trim()
    const clean = () => {
        if (realpathSync(git('rev-parse', '--show-toplevel')) !== root) throw Error('local_checkout_required')
        if (git('status', '--porcelain', '--untracked-files=no')) throw Error('dirty_checkout')
        return git('rev-parse', 'HEAD')
    }
    const sha = clean(), cli = process.env.npm_execpath
    if (!cli || spawnSync(process.execPath, [cli, 'run', 'check'], { cwd: root, stdio: 'inherit' }).status !== 0) throw Error('checks_failed')
    if (clean() !== sha) throw Error('checkout_changed')
    writeFileSync(out, JSON.stringify(checkProof(sha, corridors)) + '\n')
    console.log(JSON.stringify({ event: 'checks_proven', sha, out }))
}
function remoteChecks(c: Corridor, file?: string) {
    if (realpathSync('.') !== root) throw Error('run_from_release_root')
    const sha = releaseSha(root)
    acceptChecks(c, JSON.parse(readFileSync(file ?? join(root, 'CHECK_PROOF.json'), 'utf8')), sha, {
        config: () => { validateAdapters(c); const p = loadPolicy(undefined, c); return !!p.owner },
        credentials: () => hasCredentials(c.exchange),
    })
    console.log(JSON.stringify({ event: 'checks_accepted', corridor: c.id, sha }))
}

async function replay(venue: string, fromRef?: string) {
    const targets = venue === 'all' ? corridors.filter(c => c.enabled !== false) : [corridorFor(venue)]
    for (const c of targets) {
        const result = await replayRebindCorridor(c, { root, fromRef })
        console.log(JSON.stringify(result))
        if (!result.ok) process.exitCode = 1
    }
}

if (import.meta.main) try {
    cliInvoked('rollout')
    const { positionals, values } = parseArgs({ allowPositionals: true, options: {
        venue: { type:'string' }, symbol: { type: 'string' }, 'create-address': { type: 'boolean' }, proof: { type: 'string' },
        from: { type: 'string' }
    } })
    const [stage] = positionals
    if (positionals.length !== 1) throw Error('invalid_stage')
    if (stage === 'replay' && values.venue) await replay(values.venue, values.from)
    else {
        const corridor = corridorFor(values.venue ?? primary.exchange)
        if (stage === 'local-checks' && values.proof) localChecks(values.proof)
        else if (stage === 'checks') remoteChecks(corridor, values.proof)
        else if (stage === 'contract' && values.symbol && values['create-address']) await probe(corridor, values.symbol)
        else throw Error('invalid_stage_or_missing_consent')
    }
} catch (error) {
    console.error(JSON.stringify({ event: 'rollout_blocked', reason: redactErrorMessage(error) }))
    process.exitCode = 1
}
