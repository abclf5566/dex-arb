import { readFileSync } from "node:fs";
import { decodeSuiPrivateKey } from "@mysten/sui/cryptography";
import { Ed25519Keypair } from "@mysten/sui/keypairs/ed25519";
import { Secp256k1Keypair } from "@mysten/sui/keypairs/secp256k1";
import { Secp256r1Keypair } from "@mysten/sui/keypairs/secp256r1";

export interface SuiWalletConfig {
  chain: string
  walletId: string
  enabled: boolean
  publicAddress: string
  signingKey: {envVarName: string}
  strategies: string[]
  gasReserveSui: number
  maxTestTradeUsdt: number
}

export interface WalletConfigFile {
  liveTradingEnabled: boolean
  wallets: SuiWalletConfig[]
  strategies: {
    chain: string
    strategyId: string
    status?: string
    baseCoinType: string
    baseAsset: string
    requiresUsdtPerBase?: boolean
    maxTradeUsdt: number
  }[]
  verifiedContracts: {chain:string; address:string}[]
  approvedExternalAddresses: {chain:string; address:string}[]
}
export type Env = Record<string, string | undefined>;

export function loadWalletsConfig(filePath: string | URL = new URL("../../../config/wallets.json", import.meta.url)): WalletConfigFile {
  try { return JSON.parse(readFileSync(filePath, "utf8")); }
  catch { throw new Error("invalid_wallet_config"); }
}

export function normalizeSuiHexAddress(addr: string) {
  if (typeof addr !== "string" || !/^0x[\da-f]{1,64}$/i.test(addr)) throw new Error("invalid_address");
  return "0x" + addr.slice(2).toLowerCase().padStart(64, "0");
}

export function loadSuiKeypairFromEnv(wallet: SuiWalletConfig, env: Env = process.env) {
  try {
    const {scheme, secretKey} = decodeSuiPrivateKey(env[wallet.signingKey.envVarName] ?? "");
    switch (scheme) {
      case "ED25519": return Ed25519Keypair.fromSecretKey(secretKey);
      case "Secp256k1": return Secp256k1Keypair.fromSecretKey(secretKey);
      case "Secp256r1": return Secp256r1Keypair.fromSecretKey(secretKey);
    }
  } catch { /* Never propagate decoder diagnostics. */ }
  throw new Error("invalid_signing_key");
}

export function verifyWalletAddressMatch(wallet: SuiWalletConfig, env: Env = process.env) {
  const {walletId, signingKey:{envVarName}} = wallet;
  let expectedAddress = "", derivedAddress: string | null = null;
  const reasons: string[] = [];
  try {
    expectedAddress = normalizeSuiHexAddress(wallet.publicAddress);
    if (!env[envVarName]) reasons.push("missing_env_var");
    else {
      derivedAddress = normalizeSuiHexAddress(loadSuiKeypairFromEnv(wallet, env).toSuiAddress());
      if (derivedAddress !== expectedAddress) reasons.push("derived_address_mismatch");
    }
  } catch { reasons.push(expectedAddress ? "invalid_signing_key" : "invalid_address"); }
  const ok = !reasons.length;
  return {ok, walletId, envVarName, expectedAddress, derivedAddressMatches: ok, derivedAddress, reasons};
}
