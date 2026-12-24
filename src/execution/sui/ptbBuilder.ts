import { Transaction } from '@mysten/sui/transactions'
import { normalizeSuiHexAddress } from './walletKey.ts'
import { resolveVerifiedSuiToken } from './tokenRegistry.ts'

type Coin = ReturnType<Transaction['moveCall']>
export interface SuiPtbBuildInput {
  sender: string
  baseCoinType: string
  coinTypes: string[]
  amountBase: number
  fundingMode?: 'address_balance'
  routeSummary?: { strategyId: string; leg1Venue?: string; leg2Venue?: string; expectedNetProfitBase?: number }
  appendArbitrageLegs?: (ctx: { tx: Transaction; workingCoin: Coin; baseCoinType: string; amountRaw: bigint; sender: string }) => Coin | void
}

export interface SuiBuiltPtb {
  tx: Transaction
  metadata: Pick<SuiPtbBuildInput, 'sender' | 'baseCoinType' | 'coinTypes' | 'amountBase'> & {
    fundingMode: 'address_balance'
    usesGasSplit: false
    amountRaw: bigint
    strategyId?: string
  }
}

function verified(type: string) {
  const token = resolveVerifiedSuiToken(type)
  if (!token) throw new Error('unknown_coin_type')
  return token
}

export function buildSuiAddressBalancePtb(input: SuiPtbBuildInput): SuiBuiltPtb {
  const { fundingMode, amountBase } = input
  if (fundingMode !== undefined && fundingMode !== 'address_balance') throw new Error('address_balance_required')
  const sender = normalizeSuiHexAddress(input.sender)
  const base = verified(input.baseCoinType)
  const baseCoinType = base.coinType
  if (!Array.isArray(input.coinTypes) || !input.coinTypes.length) throw new Error('missing_coin_types')
  const coinTypes = Array.from(input.coinTypes, type => verified(type).coinType)
  if (!coinTypes.includes(baseCoinType)) throw new Error('missing_base_coin_type')
  const raw = Math.round(amountBase * 10 ** base.decimals)
  if (!Number.isFinite(amountBase) || !Number.isFinite(raw) || raw <= 0) throw new Error('invalid_amount')
  const amountRaw = BigInt(raw)
  const tx = new Transaction()
  tx.setSender(sender)
  const typeArguments = [baseCoinType]
  const withdrawal = tx.withdrawal({ amount: amountRaw, type: baseCoinType })
  const redeemed = tx.moveCall({ target: '0x2::balance::redeem_funds', typeArguments, arguments: [withdrawal] })
  const workingCoin = tx.moveCall({ target: '0x2::coin::from_balance', typeArguments, arguments: [redeemed] })
  const coin = input.appendArbitrageLegs?.({ tx, workingCoin, baseCoinType, amountRaw, sender }) ?? workingCoin
  if (input.appendArbitrageLegs && tx.getData().commands.some(command => command.SplitCoins?.coin.$kind === 'GasCoin'))
    throw new Error('address_balance_required')
  const balance = tx.moveCall({ target: '0x2::coin::into_balance', typeArguments, arguments: [coin] })
  tx.moveCall({ target: '0x2::balance::send_funds', typeArguments, arguments: [balance, tx.pure.address(sender)] })
  return { tx, metadata: { fundingMode: 'address_balance', usesGasSplit: false, sender, baseCoinType,
    coinTypes, amountBase, amountRaw, strategyId: input.routeSummary?.strategyId } }
}

export type StrategyPtbInput = Omit<SuiPtbBuildInput, 'baseCoinType'> & { baseCoinType?: string }
export function strategyBuilder(strategyId: string, type: string, fundingMode: string) {
  return (input: StrategyPtbInput) => {
    const baseCoinType = verified(type).coinType
    if (input.baseCoinType !== undefined && verified(input.baseCoinType).coinType !== baseCoinType)
      throw new Error('base_coin_type_mismatch')
    if (fundingMode !== 'address_balance') throw new Error('address_balance_required')
    return buildSuiAddressBalancePtb({ ...input, baseCoinType, routeSummary: { ...input.routeSummary, strategyId } })
  }
}
