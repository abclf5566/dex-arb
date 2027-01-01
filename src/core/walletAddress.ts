import { readFileSync } from 'node:fs'
import type { Corridor } from './corridors.ts'

export interface SuiWalletConfig {
  chain: string
  walletId: string
  enabled: boolean
  publicAddress: string
  signingKey: {envVarName: string}
  strategies: string[]
  gasReserveSui?: number
  maxTestTradeUsdt: number
}

interface WalletConfigFile {
  mode?: string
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

export function loadWalletsConfig(filePath: string | URL = new URL("../../config/wallets.json", import.meta.url)): WalletConfigFile {
  try { return JSON.parse(readFileSync(filePath, "utf8")); }
  catch { throw new Error("invalid_wallet_config"); }
}

export function normalizeSuiHexAddress(addr: string) {
  if (typeof addr !== "string" || !/^0x[\da-f]{1,64}$/i.test(addr)) throw new Error("invalid_address");
  return "0x" + addr.slice(2).toLowerCase().padStart(64, "0");
}

export function registeredWallet(c: Pick<Corridor, 'wallet' | 'chain'>, registry = loadWalletsConfig()) {
    const walletId = c.wallet
    const wallet = registry.wallets?.find(w => w.walletId === walletId)
    if (!walletId || c.chain !== 'sui' || wallet?.enabled !== true || wallet.chain !== c.chain ||
        typeof wallet.publicAddress !== 'string' || !wallet.publicAddress.trim())
        throw Error('wallet_not_registered')
    return { ...wallet, publicAddress: normalizeSuiHexAddress(wallet.publicAddress) }
}

export function corridorOwner(c: Pick<Corridor, 'wallet' | 'chain'>, registry = loadWalletsConfig()) {
    return registeredWallet(c, registry).publicAddress
}
