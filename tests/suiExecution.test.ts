import test from "node:test";
import assert from "node:assert/strict";
import { Ed25519Keypair } from "@mysten/sui/keypairs/ed25519";
import { SUI, USDC } from "../src/execution/sui/tokenRegistry.ts";
import { type SuiWalletConfig, normalizeSuiHexAddress, verifyWalletAddressMatch as verify } from "../src/execution/sui/walletKey.ts";
const sui = SUI.coinType

test("address verification and sanitized failures",()=>{
  const key = Ed25519Keypair.generate();
  const secret = key.getSecretKey(), name = "TEST_SIGNER", env = {[name]:secret};
  const wallet: SuiWalletConfig = {chain:"sui",walletId:"sui-test-01",enabled:true,publicAddress:key.toSuiAddress(),gasReserveSui:0.5,
    signingKey:{envVarName:name},strategies:[]};
  assert.equal(normalizeSuiHexAddress("0x2"),sui.split("::")[0]);
  assert.throws(()=>normalizeSuiHexAddress("0xz"));
  assert.ok(verify(wallet,env).ok);
  assert.ok(!verify(wallet,{}).ok);
  const malformed = verify(wallet,{[name]:secret+"!"});
  assert.ok(!malformed.ok && !JSON.stringify(malformed).includes(secret));
  wallet.publicAddress="0x1";
  assert.deepEqual(verify(wallet,env).reasons,["derived_address_mismatch"]);
});

test("verified identities and decimals stay pinned across scanners and execution",()=>{
  const expected = [
    ["SUI", 9, "0x0000000000000000000000000000000000000000000000000000000000000002::sui::SUI"],
    ["USDC", 6, "0xdba34672e30cb065b1f93e3ab55318768fd6fef66c15942c9f7cb846e2f900e7::usdc::USDC"],
  ] as const
  const tokens = [SUI,USDC]
  for (const [i, [symbol, decimals, coinType]] of expected.entries()) {
    assert.deepEqual(tokens[i], {symbol, decimals, coinType})
    assert.ok(Object.isFrozen(tokens[i]))
  }
});
