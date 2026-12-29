import { spawnSync } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { parseArgs } from 'node:util'
import { bind, validateAdapters, corridorFor, primary } from '../src/adapters/index.ts'
import { advance, assertStage } from '../src/core/rollout.ts'
import type { Corridor } from '../src/core/corridors.ts'
import { validate } from '../src/execution/kucoin-sui/discovery.ts'
import { redactErrorMessage } from '../src/cex/errors.ts'
import { policyFor } from '../src/cex/registry.ts'
import { proxyFor } from '../src/cex/ccxtFactory.ts'
import { loadPolicy } from '../src/execution/kucoin-sui/riskGuard.ts'
import { baseLot, raw } from '../src/core/amounts.ts'
import { SUI_TOKEN } from '../src/strategies/kucoin-sui-arb/tokens.ts'

async function probe(c:Corridor,symbol:string) {
    assertStage(c,'checks')
    validate([symbol])
    const {owner}=loadPolicy()
    let created=false,miss:{status:number;code:string}|undefined
    const {exchange,chain}=bind(c,{
        owner,live:true,proxyUrl:proxyFor(c.exchange),
        onLookupMiss(status,code){miss={status,code}},
        onAddressCreated(){created=true}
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
    if(policyFor(c.exchange).addressProof==='created' && !created)throw Error('need_unprovisioned_asset')
    if(await exchange.depositAddress(symbol,owner)!==address)throw Error('deposit_readback_mismatch')
    const evidence={symbol,miss,lot:info.baseIncrement,tick:info.priceIncrement,balances:true,created,addressVerified:true}
    advance(c,'contract',evidence,owner)
    console.log(JSON.stringify(evidence))
}

try {
    const { positionals, values } = parseArgs({ allowPositionals: true, options: {
        venue: { type:'string' }, symbol: { type: 'string' }, 'create-address': { type: 'boolean' }
    } })
    const corridor=corridorFor(values.venue??primary.exchange)
    const [stage] = positionals
    if (positionals.length !== 1) throw Error('invalid_stage')
    if (stage === 'checks') {
        const cli = process.env.npm_execpath
        if (!cli || spawnSync(process.execPath, [cli, 'run', 'check'], { stdio: 'inherit' }).status !== 0) throw Error('checks_failed')
        advance(corridor, 'checks', { passed: true })
    } else if (stage === 'contract' && values.symbol && values['create-address']) await probe(corridor,values.symbol)
    else throw Error('invalid_stage_or_missing_consent')
} catch (error) {
    console.error(JSON.stringify({ event: 'rollout_blocked', reason: redactErrorMessage(error) }))
    process.exitCode = 1
}
