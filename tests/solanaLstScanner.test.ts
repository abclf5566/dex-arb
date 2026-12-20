import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { BSOL,JITOSOL,MSOL,SPL_TOKEN_PROGRAM_ID,USDC } from '../src/scanners/solana-lst/tokens.ts'
import { decodeSplStakePool,decodeMarinadeState } from '../src/scanners/solana-lst/onChainRates.ts'
import { fetchJupiterQuote } from '../src/scanners/solana-lst/quotes.ts'
import { appendSolanaLstScan } from '../src/scanners/solana-lst/scanner.ts'
import { validateStrategyModule } from '../src/strategies/contract.ts'
import * as plugin from '../src/strategies/solana-lst-discount/index.ts'

function key(s:string) {
  let n = 0n
  for (const c of s) n = n*58n+BigInt('123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz'.indexOf(c))
  return Buffer.from(n.toString(16).padStart(64,'0'),'hex')
}

function pool(mint=String(JITOSOL.mint),some=false) {
  const b = Buffer.alloc(some?595:419)
  b[0]=1
  key(mint).copy(b,162)
  b.writeBigUInt64LE(1200n,258)
  b.writeBigUInt64LE(1000n,266)
  b.writeBigUInt64LE(45n,274)
  if (some) for (const i of [346,363,396,461,479,529,578]) b[i]=1
  for (const [offset,n] of [[some?445:365,3],[some?562:402,7]]) {
    b.writeBigUInt64LE(10000n,offset)
    b.writeBigUInt64LE(BigInt(n),offset+8)
  }
  return b
}

function state() {
  const b = Buffer.alloc(618)
  b.write('d8926b5e684bb6b1','hex')
  key(MSOL.mint).copy(b,8)
  b.writeBigUInt64LE(1250n,376)
  b.writeBigUInt64LE(1000n,504)
  b.writeBigUInt64LE(5n<<30n,512)
  b.writeUInt32LE(125,609)
  return b
}

test('SPL pools with absent and present options',()=>{
  for (const t of [JITOSOL,BSOL]) {
    const b = pool(t.mint,t===BSOL)
    const r = decodeSplStakePool(b,t.ownerProgram,t.mint)
    assert.equal(r.exchangeRate,1.2)
    assert.equal(r.lastUpdateEpoch,45n)
    assert.equal(r.delayedUnstakeFeeBps,3)
    assert.equal(r.solWithdrawalFeeBps,7)
    assert.throws(()=>decodeSplStakePool(b.subarray(0,-1),t.ownerProgram,t.mint))
  }
})

test('SPL rejects bad identity, supply, fee and option',()=>{
  const decode = (b:Buffer)=>decodeSplStakePool(b,JITOSOL.ownerProgram,JITOSOL.mint)
  assert.throws(()=>decodeSplStakePool(pool(),'wrong',JITOSOL.mint))
  assert.throws(()=>decode(pool(BSOL.mint)))
  for (const [i,v] of [[0,2],[346,2],[373,10001],[266,0],[258,0]]) {
    const b = pool()
    b.writeUInt32LE(v,i)
    assert.throws(()=>decode(b))
  }
})

test('Marinade verifies identity, balances, fee and pause flag',()=>{
  const decode = (b:Buffer)=>decodeMarinadeState(b,MSOL.ownerProgram,MSOL.mint)
  const r = decode(state())
  assert.equal(r.exchangeRate,1.25)
  assert.equal(r.virtualRate,1.25)
  assert.equal(r.delayedUnstakeFeeBps,1.25)
  assert.throws(()=>decodeMarinadeState(state(),'wrong',MSOL.mint))
  assert.throws(()=>decode(state().subarray(0,617)))
  for (const [i,v] of [[0,0],[8,0],[504,0],[512,0],[376,1300],[608,2],[609,1000001]]) {
    const b = state()
    b.writeBigUInt64LE(BigInt(v),i)
    assert.throws(()=>decode(b))
  }
})

const input = {amountSolIn:1,lstOut:1,exchangeRate:1.01,delayedUnstakeFeeBps:10,remainingEpochHours:4,bestSellQuoteSol:.999}
function close(a:number,b:number) { assert.ok(Math.abs(a-b)<1e-8) }

test('alert-only strategy and net returns',()=>{
  assert.deepEqual(validateStrategyModule(plugin,plugin.id),{ok:true,errors:[]})
  assert.equal(plugin.buildPlan(input).executionSupported,false)
  const e = plugin.evaluate(input)
  close(e.discountBps,100/1.01)
  const a = e.nativeDelayedUnstake
  close(a.protocolFeeSol,.00101)
  close(a.estimatedGasSol,.00015)
  close(a.netProfitSol,.00884)
  close(a.netProfitBps,88.4)
  close(a.annualizedAprPctConservative48h,.884*8760/48)
  close(a.annualizedAprPctRemainingEpoch,.884*8760/4)
  close(e.secondaryReversion.netProfitBps,94.96)
  close(e.instantRoundTrip!.netProfitBps,-11)
  const loss = plugin.evaluate({...input,exchangeRate:.99,remainingEpochHours:0,bestSellQuoteSol:undefined})
  assert.ok(loss.discountBps<0)
  close(loss.nativeDelayedUnstake.annualizedAprPctRemainingEpoch,-.01114*876000)
  close(loss.secondaryReversion.netProfitBps,-104.96)
  assert.equal(loss.instantRoundTrip,undefined)
})

test('invalid evaluation parameters',()=>{
  for (const bad of [{amountSolIn:0},{lstOut:NaN},{exchangeRate:.5},{exchangeRate:5},{buyGasSol:-1},
    {bestSellQuoteSol:0},{remainingEpochHours:-1},{conservativeLockupHours:0},{delayedUnstakeFeeBps:10000},
    {sellGasSol:Infinity},{exitFeeBps:9999},{reversionBufferBps:-1}])
    assert.throws(()=>plugin.evaluate({...input,...bad}))
})

test('sanitized JSONL',async t=>{
  const dir = await mkdtemp(join(tmpdir(),'sol-lst-'))
  t.after(()=>rm(dir,{recursive:true,force:true}))
  const path = join(dir,'scan.jsonl')
  await appendSolanaLstScan(path,{apiKey:'sensitive',amount:1n})
  const raw = await readFile(path,'utf8')
  assert.ok(raw.endsWith('\n') && !raw.includes('sensitive'))
  assert.equal(JSON.parse(raw).amount,'1')
})

test('quote rejects mismatched and malformed responses',async t=>{
  const args = {inputMint:'a',outputMint:'b',amountRaw:1n}
  for (const bad of [{inputMint:'x'},{outputMint:'x'},{inAmount:'2'},{outAmount:'0'},{outAmount:'1.1'},{outAmount:2}]) {
    t.mock.method(globalThis,'fetch',async()=>Response.json({inputMint:'a',outputMint:'b',inAmount:'1',outAmount:'2',...bad}))
    await assert.rejects(fetchJupiterQuote(args),/Invalid Jupiter/)
    t.mock.restoreAll()
  }
})

test('offline scan validates mints and quotes exact buy outputs',async t=>{
  let decimals = 9
  t.mock.method(globalThis,'fetch',async (url:URL|string,init?:RequestInit)=>{
    if (init?.method === 'POST') {
      const {method,params} = JSON.parse(String(init.body))
      if (method==='getEpochInfo') return Response.json({result:{epoch:45,slotIndex:9000,slotsInEpoch:18000}})
      const value = params[1].encoding==='base64'
        ? [pool(),state(),pool(BSOL.mint,true)].map((b,i)=>({owner:plugin.pairs[i].target.ownerProgram,data:[b.toString('base64'),'base64']}))
        : params[0].map(()=>({owner:SPL_TOKEN_PROGRAM_ID,data:{parsed:{type:'mint',info:{decimals}}}}))
      return Response.json({result:{value}})
    }
    const {inputMint,outputMint,amount} = Object.fromEntries(new URL(url).searchParams)
    return Response.json({inputMint,outputMint,inAmount:amount,outAmount:outputMint===USDC.mint?'100000000':'80000000'})
  })
  const result = await plugin.scanOnce({sizes:[10],out:null})
  assert.equal(result.rows.length,3)
  assert.equal(result.epochInfo.remainingEpochHours,1)
  for (const row of result.rows) {
    assert.equal(row.buy.inAmount,'100000000')
    assert.equal(row.buy.outAmount,row.sell.inAmount)
  }
  decimals = 6
  await assert.rejects(plugin.scanOnce({out:null}),/Unverified mint/)
})
