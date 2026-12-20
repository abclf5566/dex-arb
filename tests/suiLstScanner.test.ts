import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { parseHaedalState, parseVoloState, parseAftermathState, decodeLittleEndianUint } from '../src/scanners/sui-lst/onchainRates.ts'
import { evaluateLstDiscountOpportunity as evaluate } from '../src/scanners/sui-lst/netProfit.ts'
import { lstTokens, validateLstTokenIdentity } from '../src/scanners/sui-lst/tokens.ts'
import { appendScan } from '../src/scanners/sui-lst/scanner.ts'
import { validateStrategyModule } from '../src/strategies/contract.ts'
import { getStrategyPluginById, getSuiStrategyPlugins } from '../src/strategies/registry.ts'
import * as plugin from '../src/strategies/sui-lst-discount/index.ts'

const ha = { pause_unstake: false, config: { service_fee: '1200' } }
const vo = { manage: { paused: false }, fee_config: { unstake_fee_bps: '5' } }
const af = { total_sui_amount: '110', protocol_config: { atomic_unstake_protocol_fee: { min_fee: '200000000000000' } } }
const safe = { obj: { total_supply: { value: '100' } } }

test('Move returns and protocol fee scales', () => {
  assert.equal(decodeLittleEndianUint(Uint8Array.of(1,2,0,0,0,0,0,0)),513n)
  const wide = new Uint8Array(16)
  wide[15] = 1
  assert.equal(decodeLittleEndianUint(wide),1n<<120n)
  assert.throws(()=>decodeLittleEndianUint(new Uint8Array(7)))
  const rate = { exchangeRate: 1.1, epochUnstakeFeeBps: 0, instantUnstakeFeeBps: 12 }
  assert.deepEqual(parseHaedalState(ha,1.1), rate)
  assert.deepEqual(parseAftermathState(af,safe,1.1), {...rate,instantUnstakeFeeBps:2})
  assert.deepEqual(parseVoloState(vo,1.1), {...rate,epochUnstakeFeeBps:5,instantUnstakeFeeBps:5})
})

test('invalid states and exchange rates fail closed', () => {
  for(const n of [0,.99,2.01,NaN,Infinity]){
    assert.throws(()=>parseHaedalState(ha,n))
    assert.throws(()=>parseAftermathState(af,safe,n))
    assert.throws(()=>parseVoloState(vo,n))
  }
  for(const state of [{},{...ha,pause_unstake:true},{...ha,config:{service_fee:NaN}}])
    assert.throws(()=>parseHaedalState(state,1))
  for(const state of [{},{...vo,manage:{paused:true}},{...vo,fee_config:{unstake_fee_bps:10000}}])
    assert.throws(()=>parseVoloState(state,1))
  for(const value of [0,NaN,undefined]){
    assert.throws(()=>parseAftermathState({...af,total_sui_amount:value},safe,1.1))
    assert.throws(()=>parseAftermathState(af,{obj:{total_supply:{value}}},1.1))
  }
  assert.doesNotThrow(()=>parseAftermathState(af,safe,1.1055))
  assert.throws(()=>parseAftermathState(af,safe,1.106))
})

test('exit paths use separate fees, gas and 24 hour APR', () => {
  const input = { amountSuiIn:10,lstOut:10,exchangeRate:1.1,epochUnstakeFeeBps:10,exitFeeBps:8 }
  const e = evaluate({...input,bestSellQuoteSui:9.99})
  function close(a:number,b:number){assert.ok(Math.abs(a-b)<1e-9)}
  close(e.effectiveBuyPriceSui,1)
  close(e.discountBps,10000/11)
  close(e.protocolEpochUnstake.protocolFeeSui,.011)
  close(e.protocolEpochUnstake.netProfitSui,.976)
  close(e.protocolEpochUnstake.netProfitBps,976)
  close(e.protocolEpochUnstake.annualizedAprPct,.0976*365*100)
  close(e.secondaryReversion.expectedExitSui,10.989)
  close(e.secondaryReversion.netProfitBps,979)
  close(e.immediateRoundTrip!.netProfitBps,-20)
  assert.equal(evaluate(input).immediateRoundTrip,undefined)
  for(const bad of [{lstOut:0},{amountSuiIn:Infinity},{exitFeeBps:9999},{epochUnstakeFeeBps:10000},
    {epochDurationHours:0},{buyGasSui:-1},{bestSellQuoteSui:NaN}])
    assert.throws(()=>evaluate({...input,...bad}))
})

test('canonical LSTs and alert-only registration stay isolated from spot', () => {
  for(const t of lstTokens){
    assert.ok(validateLstTokenIdentity(t,t.coinType,9))
    assert.ok(!validateLstTokenIdentity(t,t.coinType,6))
    assert.ok(!validateLstTokenIdentity(t,t.coinType.replace(/^0x./,'0x0'),9))
    assert.ok(!validateLstTokenIdentity(t,t.symbol,9))
  }
  assert.ok(validateStrategyModule(plugin,'sui-lst-discount').ok)
  assert.equal(plugin.status,'alert_only')
  assert.equal(plugin.ptbFundingSource,'address_balance')
  assert.equal(getStrategyPluginById(plugin.id),plugin)
  assert.ok(!getSuiStrategyPlugins().some(p=>String(p.id)===plugin.id))
})

test('ledger appends one sanitized line per scan',async t=>{
  const dir=await mkdtemp(join(tmpdir(),'lst-'))
  t.after(()=>rm(dir,{recursive:true,force:true}))
  const path=join(dir,'test.jsonl')
  await appendScan(path,{nested:[{privateKey:'hidden',apiKey:'hidden',secret:'hidden'}],msg:'one\ntwo'})
  await appendScan(path,{ok:true})
  const data=await readFile(path,'utf8')
  assert.ok(!data.includes('hidden'))
  const lines=data.trim().split('\n')
  assert.equal(lines.length,2)
  assert.equal(JSON.parse(lines[0]).msg,'one\ntwo')
  assert.equal(JSON.parse(lines[1]).ok,true)
})
