import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,readFile,readdir,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {SOL,USDC} from '../src/scanners/solana/tokens.ts';
import {evaluateSolanaRoundTripArbitrage} from '../src/scanners/solana/netProfit.ts';
import {verifySolanaCandidate,verifySolanaCandidates} from '../src/scanners/solana/sameSlotVerifier.ts';
import {runSolanaWatchLoop} from '../src/scanners/solana/watchLoop.ts';

const candidate = evaluateSolanaRoundTripArbitrage({
  leg1:{venue:'Raydium',tokenIn:USDC,tokenOut:SOL,amountIn:100,amountOut:1,feeBps:30},
  leg2:{venue:'Orca',tokenIn:SOL,tokenOut:USDC,amountIn:1,amountOut:102,feeBps:30},
  solPriceInUsdc:100,txFeeSol:0.000055
});
const report = {
  timestamp:'',durationMs:1,minTvlUsd:10000,solPriceInUsdc:100,poolsFetched:2,pathsEvaluated:1,
  positiveCount:1,bestSpreadBps:200,bestNetProfitBps:190,venueStatus:[],skippedPools:[],errors:[],evaluations:[candidate]
};
function mock(...patches: Record<string,unknown>[]) {
  const calls: URLSearchParams[] = [];
  const fetchFn: typeof fetch = async url => {
    const p = new URL(String(url)).searchParams;
    const i = calls.push(p)-1;
    const sell = p.get("inputMint") === SOL.canonicalId;
    return Response.json({
      contextSlot:100,inputMint:p.get('inputMint'),outputMint:p.get('outputMint'),inAmount:p.get('amount'),
      outAmount:sell ? '102000000':'1000000000',
      routePlan:[{swapInfo:{label:sell?'Whirlpool':'Raydium CP',ammKey:'pool'}}],...patches[i]
    });
  };
  return {fetchFn,calls,solPriceInUsdc:100};
}

test('parallel pinned quotes and conservative exact confirmation deduct gas once',async()=>{
  const opts = mock({outAmount:'1010000000'},{},{outAmount:'102500000'});
  const [v] = await verifySolanaCandidates({...report,evaluations:[candidate,candidate]},opts);
  assert.equal(opts.calls.length,3);
  assert.deepEqual(opts.calls.map(p=>p.get('amount')),['100000000','1000000000','1010000000']);
  assert.equal(opts.calls[0].get('dexes'),'Raydium,Raydium CLMM,Raydium CP');
  assert.equal(opts.calls[1].get('onlyDirectRoutes'),'true');
  assert.equal(v.verified,true);
  assert.equal(v.verifiedOutBase,102.5);
  assert.equal(v.verifiedNetProfitBase,2.5-0.000055*100);
  assert.equal(v.verifiedNetProfitBps,(2.5-0.000055*100)/100*10000);
  const lag = await verifySolanaCandidate(candidate,mock({outAmount:'1010000000'},{},{contextSlot:103}));
  assert.deepEqual(lag.rejectReasons,['slot_lag_exceeded']);
});

test('rejects malformed quotes and unverified decimals',async()=>{
  for (const [patch,reason] of [
    ...[undefined,0,NaN,1.2].map(contextSlot=>[{contextSlot},'invalid_context_slot'] as const),
    [{contextSlot:97},'slot_lag_exceeded'],
    [{inputMint:USDC.canonicalId},'mint_mismatch'],
    [{inAmount:'1'},'invalid_quote_amount'],
    [{outAmount:'0'},'invalid_quote_amount'],
    [{routePlan:[{swapInfo:{label:'Whirlpool'}},{swapInfo:{label:'Raydium'}}]},'venue_label_mismatch']
  ] as const) {
    const v = await verifySolanaCandidate(candidate,mock({},patch));
    assert.equal(v.verified,false);
    assert.deepEqual(v.rejectReasons,[reason]);
  }
  const opts = mock();
  assert.equal((await verifySolanaCandidate({...candidate,target:{...SOL,decimals:8}},opts)).verified,false);
  assert.equal(opts.calls.length,0);
});

test('watch recovers, persists negative bps, counts lag and honors disabled verification',async t=>{
  const dir = await mkdtemp(join(tmpdir(),'solana-'));
  t.after(()=>rm(dir,{recursive:true,force:true}));
  let scans = 0;
  const paths = {outPath:join(dir,'cycles'),summaryPath:join(dir,'summary')};
  const s = await runSolanaWatchLoop({...paths,maxCycles:3,intervalMs:1,
    ...mock({},{outAmount:'99000000'},{},{contextSlot:105}),
    scanFn:async()=>{
      if (++scans===1) throw Error('transient');
      return report;
    }
  });
  assert.equal(s.totalCycleFailures,1);
  assert.equal(s.consecutiveErrors,0);
  assert.equal(s.restPositiveCount,2);
  assert.equal(s.falsePositiveFilteredCount,1);
  assert.equal(s.slotLagRejectCount,1);
  assert.equal(s.verifiedPositiveCount,0);
  assert.equal(s.bestVerifiedNetProfitBpsEver,(-1-0.000055*100)/100*10000);
  assert.deepEqual(JSON.parse(await readFile(paths.summaryPath,'utf8')),s);
  assert.equal((await readFile(paths.outPath,'utf8')).trim().split('\n').length,3);
  assert.deepEqual((await readdir(dir)).sort(),['cycles','summary']);
  const opts = mock();
  const disabled = await runSolanaWatchLoop({...paths,...opts,once:true,verifySameSlot:false,scanFn:async()=>report});
  assert.equal(disabled.verifiedPositiveCount,0);
  assert.equal(opts.calls.length,0);
});

test('HTTP 400 rejects the candidate without failing the cycle',async t=>{
  const dir = await mkdtemp(join(tmpdir(),'solana-'));
  t.after(()=>rm(dir,{recursive:true,force:true}));
  const fetchFn = async()=>new Response(null,{status:400});
  const v = await verifySolanaCandidate(candidate,{...mock(),fetchFn});
  assert.deepEqual(v.rejectReasons,['no_route']);
  const cycles: unknown[] = [];
  const s = await runSolanaWatchLoop({once:true,fetchFn,scanFn:async()=>report,
    outPath:join(dir,'cycles'),summaryPath:join(dir,'summary'),onCycle:c=>cycles.push(c)});
  assert.equal(s.totalCycleFailures,0);
  assert.equal(cycles.length,1);
  assert.match(JSON.stringify(cycles[0]),/"failed":false/);
});

test('0.05% drift uses exact leg two output even above the scaled estimate',async()=>{
  const opts = mock({outAmount:'1000500000'},{},{outAmount:'102100000'});
  const v = await verifySolanaCandidate(candidate,opts);
  assert.equal(opts.calls.length,3);
  assert.equal(opts.calls[2].get('amount'),'1000500000');
  assert.equal(v.verified,true);
  assert.equal(v.verifiedOutBase,102.1);
});
