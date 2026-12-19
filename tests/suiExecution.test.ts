import { Transaction } from "@mysten/sui/transactions";
import test from "node:test";
import assert from "node:assert/strict";
import { Ed25519Keypair } from "@mysten/sui/keypairs/ed25519";
import { Ledger } from "../src/ledger/accounting.ts";
import { executeLive, executeWhitelistedSuiToUsdcSwap as replenish, verifyWalletAddressMatch as verify } from "../src/bots/executor/index.ts";
import { loadWalletsConfig, normalizeSuiHexAddress } from "../src/execution/sui/walletKey.ts";
import { SUI_COIN_TYPE as sui, NATIVE_USDC_COIN_TYPE as usdc } from "../src/execution/sui/swapSuiToUsdc.ts";
import type { LiveDeps } from "../src/execution/sui/executor.ts";

function fixture() {
  const walletsConfig = loadWalletsConfig();
  const wallet = walletsConfig.wallets[0];
  const key = Ed25519Keypair.generate();
  const secret = key.getSecretKey();
  const name = wallet.signingKey.envVarName;
  wallet.publicAddress = key.toSuiAddress();
  wallet.enabled = walletsConfig.liveTradingEnabled = true;
  const reads:string[] = [];
  let signed = false;
  const deps:LiveDeps = {
    walletsConfig, rulesConfig:{liveTradingEnabled:true}, executorConfig:{liveTradingEnabled:true},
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
    amountUsdt:4,plannedSuiSpend:0,estimatedGasSui:0.01,contractAddresses:[walletsConfig.verifiedContracts[0].address]};
  const swap = {...request,inputCoinType:sui,outputCoinType:usdc,amountSui:2,minAmountOutUsdc:3.9,slippageBps:20,maxSlippageBps:50};
  return {wallet,secret,name,deps,request,swap,reads};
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
  const {wallet,deps,request:r} = fixture();
  let touched=false;
  deps.env=new Proxy({}, {get(){touched=true;}});
  for (const c of [deps.rulesConfig!,deps.executorConfig!,deps.walletsConfig!]) {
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
  const {deps,swap} = fixture();
  for (const change of [{outputCoinType:"0x1::usdc::USDC"},{contractAddresses:["0x1"]},{amountSui:19.5},
    {amountUsdt:21},{minAmountOutUsdc:0},{slippageBps:51}])
    assert.ok((await replenish({...swap,...change},deps)).refused);
});

for (const mode of ["arb","swap","confirmed swap"]) test(mode+" signs and records once",async()=>{
  const {deps,request,swap,reads,secret}=fixture();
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
