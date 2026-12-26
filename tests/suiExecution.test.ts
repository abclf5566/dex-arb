import {dryPaths} from './dryPaths.ts'
import { mkdtempSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { executeSuiPtbLiveWithPaths, executeReplenishmentWithPaths } from "../src/execution/sui/executor.ts";
import { SUI, USDC, WAL, USDSUI, DEEP, CETUS, resolveVerifiedSuiToken } from "../src/execution/sui/tokenRegistry.ts";
const dir = mkdtempSync(join(tmpdir(),"execution-"));
test.after(()=>rmSync(dir,{recursive:true,force:true}));
import { Transaction } from "@mysten/sui/transactions";
import test from "node:test";
import assert from "node:assert/strict";
import { Ed25519Keypair } from "@mysten/sui/keypairs/ed25519";
import { Ledger } from "../src/ledger/accounting.ts";
import { verifyWalletAddressMatch as verify } from "../src/bots/executor/index.ts";
import { type WalletConfigFile, normalizeSuiHexAddress } from "../src/execution/sui/walletKey.ts";
const sui = SUI.coinType, usdc = USDC.coinType
import type { LiveDeps } from "../src/execution/sui/executor.ts";

function fixture() {
  const walletsConfig: WalletConfigFile = {
    liveTradingEnabled: true, approvedExternalAddresses: [], verifiedContracts: [{chain:"sui",address:"0x123"}],
    wallets: [{chain:"sui",walletId:"sui-test-01",enabled:true,publicAddress:"",gasReserveSui:0.5,
      signingKey:{envVarName:"TEST_SIGNER"},strategies:["usdc","sui"],maxTestTradeUsdt:10}],
    strategies: [usdc,sui].map((baseCoinType,i)=>({chain:"sui",strategyId:i?"sui":"usdc",
      baseCoinType,baseAsset:i?"SUI":"USDC",maxTradeUsdt:10,status:"active_small_test"}))
  };
  const wallet = walletsConfig.wallets[0];
  const key = Ed25519Keypair.generate();
  const secret = key.getSecretKey();
  const name = wallet.signingKey.envVarName;
  wallet.publicAddress = key.toSuiAddress();
  wallet.enabled = walletsConfig.liveTradingEnabled = true;
  const reads:string[] = [];
  let signed = false;
  walletsConfig.strategies[0].status="active_small_test";
  const configs = {
    walletsConfig, rulesConfig:{liveTradingEnabled:true}, executorConfig:{liveTradingEnabled:true},
  };
  const paths = () => {
    const files = {wallets:join(dir,"wallets.json"),rules:join(dir,"rules.json"),executor:join(dir,"executor.json")};
    writeFileSync(files.wallets,JSON.stringify(walletsConfig));
    writeFileSync(files.rules,JSON.stringify(configs.rulesConfig));
    writeFileSync(files.executor,JSON.stringify(configs.executorConfig));
    return files;
  };
  const executeLive = (r:Parameters<typeof executeSuiPtbLiveWithPaths>[0],d:LiveDeps)=>executeSuiPtbLiveWithPaths(r,d,paths());
  const replenish = (r:Parameters<typeof executeReplenishmentWithPaths>[0],d:LiveDeps)=>executeReplenishmentWithPaths(r,d,paths());
  const deps:LiveDeps = {
    env:{[name]:secret}, ledger:new Ledger(), usdtPerBase:{SUI:2},
    buildTransaction:(_,sender)=>{
      const tx = new Transaction();
      tx.setSender(sender);
      tx.setGasBudget(1000000);
      tx.setGasPrice(1000);
      tx.setGasPayment([{objectId:sender,version:"1",digest:"1".repeat(32)}]);
      const [coin] = tx.splitCoins(tx.gas,[1]);
      tx.transferObjects([coin],sender);
      return tx;
    },
    transport:{
      async getCoinBalance(_,coin) {
        reads.push(coin);
        return coin===sui ? (signed ? 18n : 20n)*1000000000n : signed ? 12000000n : 10000000n;
      },
      async executeSignedTransaction(bytes,signature) {
        signed = await key.getPublicKey().verifyTransaction(Buffer.from(bytes,"base64"),signature);
        if (!signed) throw new Error("invalid signature");
        return {txHash:"mock",status:"confirmed"};
      }
    }
  };
  const request = {walletId:wallet.walletId,strategyId:wallet.strategies[0],baseCoinType:usdc,
    coinTypes:[sui,usdc],amountUsdt:4,plannedSuiSpend:0,estimatedGasSui:0.01,contractAddresses:[walletsConfig.verifiedContracts[0].address]};
  const swap = {...request,inputCoinType:sui,outputCoinType:usdc,amountSui:2,minAmountOutUsdc:3.9,slippageBps:20,maxSlippageBps:50};
  return {configs,executeLive,replenish,wallet,secret,name,deps,request,swap,reads};
}

test("address verification and sanitized failures",()=>{
  const {wallet,secret,name,deps} = fixture();
  assert.equal(normalizeSuiHexAddress("0x2"),sui.split("::")[0]);
  assert.throws(()=>normalizeSuiHexAddress("0xz"));
  assert.ok(verify(wallet,deps.env).ok);
  assert.ok(!verify(wallet,{}).ok);
  const malformed = verify(wallet,{[name]:secret+"!"});
  assert.ok(!malformed.ok && !JSON.stringify(malformed).includes(secret));
  wallet.publicAddress="0x1";
  assert.deepEqual(verify(wallet,deps.env).reasons,["derived_address_mismatch"]);
});

test("preflight gates precede key access",async()=>{
  const {configs,executeLive,wallet,deps,request:r} = fixture();
  let touched=false;
  deps.env=new Proxy({}, {get(){touched=true;}});
  for (const c of Object.values(configs)) {
    c.liveTradingEnabled=false;
    assert.equal((await executeLive(r,deps)).reason,"live_trading_disabled");
    c.liveTradingEnabled=true;
  }
  wallet.enabled=false;
  assert.equal((await executeLive(r,deps)).reason,"wallet_disabled");
  wallet.enabled=true;
  for (const change of [{contractAddresses:["0x1"]},{coinTypes:["0x1::usdc::USDC"]},{amountUsdt:11},{plannedSuiSpend:19.5},
    {strategyId:wallet.strategies[1],baseCoinType:sui}]) {
    assert.ok((await executeLive({...r,...change},{...deps,usdtPerBase:{}})).refused);
  }
  deps.ledger.record({...r,chain:"sui",baseAsset:"USDC",balanceBefore:100,balanceAfter:0,dryRun:false,txHash:"loss"});
  assert.equal((await executeLive(r,deps)).reason,"circuit_breaker_tripped");
  assert.ok(!touched);
});

test("swap restrictions",async()=>{
  const {replenish,deps,swap} = fixture();
  for (const change of [{outputCoinType:"0x1::usdc::USDC"},{contractAddresses:["0x1"]},{amountSui:19.5},
    {amountUsdt:21},{minAmountOutUsdc:0},{slippageBps:51}])
    assert.ok((await replenish({...swap,...change},deps)).refused);
});

for (const mode of ["arb","swap","confirmed swap"]) test(mode+" signs and records once",async()=>{
  const {configs,wallet,executeLive,replenish,deps,request,swap,reads,secret}=fixture();
  if (mode==="confirmed swap") {
    wallet.maxTestTradeUsdt=configs.walletsConfig.strategies[0].maxTradeUsdt=25;
    swap.amountSui=10.5;
    assert.equal((await replenish({...swap,amountUsdt:21},deps)).reason,"awaiting_user_confirmation_over_20_usdt");
  }
  const run=()=>mode==="arb" ? executeLive(request,deps) : replenish(mode==="swap" ? swap :
    {...swap,amountUsdt:21,userConfirmed:true},deps);
  const result=await run();
  assert.ok(result.executed);
  assert.equal(result.netDelta,2);
  assert.deepEqual(reads,mode==="arb"?[sui,usdc,usdc]:[sui,usdc,usdc,sui]);
  const retry=await run();
  assert.ok(retry.executed && retry.record.duplicate);
  assert.equal(deps.ledger.entries.size,1);
  assert.equal(retry.record.entry.netProfit,2);
  assert.ok(!JSON.stringify([result,retry,[...deps.ledger.entries]]).includes(secret));
});

test("public execution ignores injected switches",async()=>{
  const {configs,deps,request,swap}=fixture();
  const injected={...deps,...configs};
  assert.equal((await executeSuiPtbLiveWithPaths(request,injected,dryPaths())).reason,"live_trading_disabled");
  assert.equal((await executeReplenishmentWithPaths(swap,injected,dryPaths())).reason,"live_trading_disabled");
});

test("inactive and missing status",async()=>{
  const {configs,executeLive,request,deps}=fixture();
  for (const status of ["paused_awaiting_usdc_or_trigger","paused","disabled","alert_only",undefined]) {
    Object.assign(configs.walletsConfig.strategies[0],{status});
    assert.equal((await executeLive(request,deps)).reason,"strategy_not_active");
  }
});

test("registry identity, coverage and gas",async()=>{
  const {configs,executeLive,request,deps,replenish,swap}=fixture();
  const fake="0x1::sui::SUI";
  assert.equal(resolveVerifiedSuiToken("0x2::sui::SUI")?.coinType,sui);
  assert.equal(resolveVerifiedSuiToken("0x2::Sui::SUI"),null);
  const run=(change:Partial<typeof request>)=>executeLive({...request,...change},deps);
  for (const coinTypes of [undefined,[]])
    assert.equal((await run({coinTypes})).reason,"missing_coin_types");
  for (const change of [{baseCoinType:fake},{coinTypes:[usdc,fake]}])
    assert.equal((await run(change)).reason,"unknown_token_decimals");
  const wal="0x356a26eb9e012a68958082340d4c4116e7f55615cf27affcff209cf0ae544f59::wal::WAL";
  for (const coinTypes of [[sui],[usdc,wal]])
    assert.equal((await run({coinTypes})).reason,"unverified_coin_type");
  for (const coinTypes of [[usdc],[sui]])
    assert.equal((await replenish({...swap,coinTypes},deps)).reason,"unverified_coin_type");
  assert.equal((await run({plannedSuiSpend:19.5})).reason,"insufficient_gas_reserve");
  const strategy=configs.walletsConfig.strategies[0];
  strategy.baseCoinType=fake;
  assert.equal((await run({})).reason,"unknown_token_decimals");
  Object.assign(strategy,{baseCoinType:wal,baseAsset:"WAL"});
  deps.usdtPerBase={WAL:1};
  const result=await run({baseCoinType:wal,coinTypes:[wal]});
  assert.ok(result.executed);
  assert.equal(result.netDelta,0.002);
});

test("swap pricing and caps",async()=>{
  const {replenish,deps,swap}=fixture();
  for (const SUI of [0,NaN,Infinity,-1,undefined])
    assert.equal((await replenish(swap,{...deps,usdtPerBase:SUI===undefined?{}:{SUI}})).reason,"missing_usdt_per_base");
  for (const amountUsdt of [1,5])
    assert.equal((await replenish({...swap,amountUsdt},deps)).reason,"inconsistent_swap_amount_usdt");
  for (const amountUsdt of [0,NaN,Infinity])
    assert.equal((await replenish({...swap,amountUsdt},deps)).reason,"invalid_amount");
  for (const [amountSui,amountUsdt] of [[6,12],[5.01,10],[5,10.02]])
    assert.equal((await replenish({...swap,amountSui,amountUsdt,userConfirmed:true},deps)).reason,"trade_size_exceeded");
});

test("verified identities and decimals stay pinned across scanners and execution",()=>{
  const expected = [
    ["SUI", 9, "0x0000000000000000000000000000000000000000000000000000000000000002::sui::SUI"],
    ["USDC", 6, "0xdba34672e30cb065b1f93e3ab55318768fd6fef66c15942c9f7cb846e2f900e7::usdc::USDC"],
    ["USDSUI", 6, "0x44f838219cf67b058f3b37907b655f226153c18e33dfcd0da559a844fea9b1c1::usdsui::USDSUI"],
    ["WAL", 9, "0x356a26eb9e012a68958082340d4c4116e7f55615cf27affcff209cf0ae544f59::wal::WAL"],
    ["DEEP", 6, "0xdeeb7a4662eec9f2f3def03fb937a663dddaa2e215b8078a284d026b7946c270::deep::DEEP"],
    ["CETUS", 9, "0x06864a6f921804860930db6ddbe2e16acdf8504495ea7481637a1c8b9a8fe54b::cetus::CETUS"],
  ] as const
  const tokens = [SUI,USDC,USDSUI,WAL,DEEP,CETUS]
  for (const [i, [symbol, decimals, coinType]] of expected.entries()) {
    assert.deepEqual(tokens[i], {symbol, decimals, coinType})
    assert.ok(Object.isFrozen(tokens[i]))
    const resolved = resolveVerifiedSuiToken(coinType)!
    assert.deepEqual(resolved, tokens[i])
    assert.notStrictEqual(resolved, tokens[i])
    assert.notStrictEqual(resolveVerifiedSuiToken(coinType), resolved)
  }
});
