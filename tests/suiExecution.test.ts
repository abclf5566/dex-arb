import test from "node:test";
import assert from "node:assert/strict";
import { Ed25519Keypair } from "@mysten/sui/keypairs/ed25519";
import { SUI } from "../src/execution/sui/tokenRegistry.ts";
import { type SuiWalletConfig, normalizeSuiHexAddress } from "../src/core/walletAddress.ts";
import { verifyWalletAddressMatch as verify } from "../src/execution/sui/walletKey.ts";
const sui = SUI.coinType

test("address verification and sanitized failures",()=>{
  const key = Ed25519Keypair.generate();
  const secret = key.getSecretKey(), name = "TEST_SIGNER", env = {[name]:secret};
  const wallet: SuiWalletConfig = {chain:"sui",walletId:"sui-test-01",enabled:true,publicAddress:key.toSuiAddress(),gasReserveSui:0.5,
    signingKey:{envVarName:name}};
  assert.equal(normalizeSuiHexAddress("0x2"),sui.split("::")[0]);
  assert.throws(()=>normalizeSuiHexAddress("0xz"));
  assert.ok(verify(wallet,env).ok);
  assert.ok(!verify(wallet,{}).ok);
  const malformed = verify(wallet,{[name]:secret+"!"});
  assert.ok(!malformed.ok && !JSON.stringify(malformed).includes(secret));
  wallet.publicAddress="0x1";
  assert.deepEqual(verify(wallet,env).reasons,["derived_address_mismatch"]);
});

test("SUI identity and decimals stay pinned across scanners and execution",()=>{
  assert.deepEqual(SUI, {
    symbol: "SUI",
    decimals: 9,
    coinType: "0x0000000000000000000000000000000000000000000000000000000000000002::sui::SUI"
  })
  assert.ok(Object.isFrozen(SUI))
});
