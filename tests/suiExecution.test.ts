import test from "node:test";
import assert from "node:assert/strict";
import { Ed25519Keypair } from "@mysten/sui/keypairs/ed25519";
import { SUI, USDC, WAL, USDSUI, DEEP, CETUS, resolveVerifiedSuiToken } from "../src/execution/sui/tokenRegistry.ts";
import { type SuiWalletConfig, normalizeSuiHexAddress, verifyWalletAddressMatch as verify } from "../src/execution/sui/walletKey.ts";
const sui = SUI.coinType

test("address verification and sanitized failures",()=>{
  const key = Ed25519Keypair.generate();
  const secret = key.getSecretKey(), name = "TEST_SIGNER", env = {[name]:secret};
  const wallet: SuiWalletConfig = {chain:"sui",walletId:"sui-test-01",enabled:true,publicAddress:key.toSuiAddress(),gasReserveSui:0.5,
    signingKey:{envVarName:name},strategies:[],maxTestTradeUsdt:10};
  assert.equal(normalizeSuiHexAddress("0x2"),sui.split("::")[0]);
  assert.throws(()=>normalizeSuiHexAddress("0xz"));
  assert.ok(verify(wallet,env).ok);
  assert.ok(!verify(wallet,{}).ok);
  const malformed = verify(wallet,{[name]:secret+"!"});
  assert.ok(!malformed.ok && !JSON.stringify(malformed).includes(secret));
  wallet.publicAddress="0x1";
  assert.deepEqual(verify(wallet,env).reasons,["derived_address_mismatch"]);
});

test("registry identity",()=>{
  assert.equal(resolveVerifiedSuiToken("0x2::sui::SUI")?.coinType,sui);
  assert.equal(resolveVerifiedSuiToken("0x2::Sui::SUI"),null);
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
