import type { SolanaToken } from './types.ts';
export const SOL: SolanaToken = {
  "symbol": "SOL", "canonicalId": "So11111111111111111111111111111111111111112", "decimals": 9
};
export const USDC: SolanaToken = {
  "symbol": "USDC", "canonicalId": "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v", "decimals": 6
};
export const USDT: SolanaToken = {
  "symbol": "USDT", "canonicalId": "Es9vMFrzaCERmJfrF4H2FYD4KCoNkY11McCe8BenwNYB", "decimals": 6
};
export const JUP: SolanaToken = {
  "symbol": "JUP", "canonicalId": "JUPyiwrYJFskUPiHa7hkeR8VUtAeFoSYbKedZNsDvCN", "decimals": 6
};
export const RAY: SolanaToken = {
  "symbol": "RAY", "canonicalId": "4k3Dyjzvzp8eMZWUXbBCjEvwSkkk59S5iCNLY3QrkX6R", "decimals": 6
};
export const ORCA: SolanaToken = {
  "symbol": "ORCA", "canonicalId": "orcaEKTdK7LKz57vaAYr9QeNsVEPfiu6QeMU1kektZE", "decimals": 6
};
export const BONK: SolanaToken = {
  "symbol": "BONK", "canonicalId": "DezXAZ8z7PnrnRJjz3wXBoRgixCa6xjnB7YaB1pPB263", "decimals": 5
};
export const WIF: SolanaToken = {
  "symbol": "WIF", "canonicalId": "EKpQGSJtjMFqKZ9KQanSqYXRcF8fBopzLHYxdM65zcjm", "decimals": 6
};
export const JTO: SolanaToken = {
  "symbol": "JTO", "canonicalId": "jtojtomepa8beP8AuQc6eXt5FriJwfFMwQx2v2f9mCL", "decimals": 9
};
export const PYTH: SolanaToken = {
  "symbol": "PYTH", "canonicalId": "HZ1JovNiVvGrGNiiYvEozEVgZ58xaU3RKwX8eACQBCt3", "decimals": 6
};
export const JITOSOL: SolanaToken = {
  "symbol": "JitoSOL", "canonicalId": "J1toso1uCk3RLmjorhTtrVwY9HJ7X8V9yYac6Y7kGCPn", "decimals": 9
};
export const MSOL: SolanaToken = {
  "symbol": "mSOL", "canonicalId": "mSoLzYCxHdYgdzU16g5QSh3i5K3z3KZK7ytfqcJm7So", "decimals": 9
};
export const SOLANA_USDC_PAIRS = [SOL, JUP, RAY, ORCA, BONK, WIF, JTO, PYTH, JITOSOL, MSOL, USDT].map(target => ({ baseAsset: USDC, target }));
