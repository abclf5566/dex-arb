import type { SolanaLstToken } from './types.ts'

export const SPL_TOKEN_PROGRAM_ID = 'TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA'
export const SPL_STAKE_POOL_PROGRAM_ID = 'SPoo1Ku8WFXoNDMHPsrGSTSG1Y47rzgn41SLUNakuHy'
export const MARINADE_PROGRAM_ID = 'MarBmsSgKXdrN1egZf5sqe1TMai9K1rChYNDJgjq7aD'
export const SOL = { symbol:'SOL', mint:'So11111111111111111111111111111111111111112', decimals:9 }
export const USDC = { symbol:'USDC', mint:'EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v', decimals:6 }
export const JITOSOL = {
  symbol:'JitoSOL', decimals:9, protocol:'spl_stake_pool', ownerProgram:SPL_STAKE_POOL_PROGRAM_ID,
  mint:'J1toso1uCk3RLmjorhTtrVwY9HJ7X8V9yYac6Y7kGCPn',
  poolAccount:'Jito4APyf642JPZPx3hGc6WWJ8zPKtRbRs4P815Awbb'
} as const
export const MSOL = {
  symbol:'mSOL', decimals:9, protocol:'marinade', ownerProgram:MARINADE_PROGRAM_ID,
  mint:'mSoLzYCxHdYgdzU16g5QSh3i5K3z3KZK7ytfqcJm7So',
  poolAccount:'8szGkuLTAux9XMgZ2vtY39jVSowEcpBfFfD8hXSEqdGC'
} as const
export const BSOL = {
  symbol:'bSOL', decimals:9, protocol:'spl_stake_pool', ownerProgram:SPL_STAKE_POOL_PROGRAM_ID,
  mint:'bSo13r4TkiE4KumL71LsHTPpL2euBYLFx6h9HP3piy1',
  poolAccount:'stk9ApL5HeVAwPLr3TLhDXdZS8ptVu7zp6ov8HFDuMi'
} as const
export const SOLANA_LST_TOKENS = [JITOSOL, MSOL, BSOL] satisfies SolanaLstToken[]

export function encodeBase58(bytes: Uint8Array): string {
  const alphabet = '123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz'
  let n = 0n, zeros = 0, result = ''
  for (const byte of bytes) {
    n = n * 256n + BigInt(byte)
    if (!n) zeros++
  }
  while (n) {
    result = alphabet[Number(n % 58n)] + result
    n /= 58n
  }
  return '1'.repeat(zeros) + result
}
