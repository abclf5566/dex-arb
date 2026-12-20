import { Transaction } from '@mysten/sui/transactions'
import { SuiGraphQLClient } from '@mysten/sui/graphql'
import { SUI, AFSUI } from '../../scanners/sui-lst/tokens.ts'

export const SUI_TEST_01_PUBLIC_ADDRESS = '0x2bb8a7650efca55edd0af4ed7ffe8b120438c78da912a4315e7c1ad3e6dbdd07'
export const CETUS_CLMM_V16_PACKAGE_ID = '0x276cc3060ce52f746c711627dcc72fb859d75f0f31f6a0ed4cfe0ff32c7fdacd'
export const CETUS_GLOBAL_CONFIG_ID = '0xdaa46292632c3c4d8f31f23ea0f9b36a28ff3677e9684980e4438403a67a3d8f'
export const CETUS_AFSUI_SUI_POOL_ID = '0xa528b26eae41bcfca488a9feaa3dca614b2a1d9b9b5c78c256918ced051d4c50'
export const SUI_CLOCK_OBJECT_ID = '0x0000000000000000000000000000000000000000000000000000000000000006'
export const AFTERMATH_STAKED_SUI_VAULT_PACKAGE_V2_ID = '0x1575034d2729907aefca1ac757d6ccfcd3fc7e9e77927523c06007d8353ad836'
export const AFTERMATH_STAKED_SUI_VAULT_ID = AFSUI.stakingObjects.vaultObjectId
export const AFTERMATH_AFSUI_SAFE_ID = AFSUI.stakingObjects.safeObjectId
export const AFTERMATH_MIN_UNSTAKE_SUI_MIST = 1_000_000_000n
export const CETUS_MAX_SQRT_PRICE_X64 = 79226673515401279992447579055n

export function normalizeSuiId(id: string): string {
  if (typeof id !== 'string' || !/^0x[0-9a-fA-F]{1,64}$/.test(id)) throw Error('invalid_sui_id')
  return '0x' + id.slice(2).toLowerCase().padStart(64, '0')
}

export function normalizeCoinType(coinType: string): string {
  const match = typeof coinType === 'string' && /^(0x[0-9a-fA-F]{1,64})((?:::[A-Za-z_][A-Za-z0-9_]*){2})$/.exec(coinType)
  if (!match) throw Error('invalid_coin_type')
  return normalizeSuiId(match[1]) + match[2]
}

const objects = {
  cetusPackageId: CETUS_CLMM_V16_PACKAGE_ID,
  cetusGlobalConfigId: CETUS_GLOBAL_CONFIG_ID,
  cetusPoolId: CETUS_AFSUI_SUI_POOL_ID,
  aftermathPackageId: AFTERMATH_STAKED_SUI_VAULT_PACKAGE_V2_ID,
  aftermathVaultId: AFTERMATH_STAKED_SUI_VAULT_ID,
  aftermathSafeId: AFTERMATH_AFSUI_SAFE_ID,
  clockObjectId: SUI_CLOCK_OBJECT_ID,
}
const scope = { simulationScope: 'full_atomic_swap_and_unstake', fundingMode: 'address_balance' } as const
type Amounts = { sender: string; amountSuiRaw: bigint; minAfsuiOutRaw: bigint }
export type AfsuiAtomicPtbInput = Amounts & Partial<Record<keyof typeof objects, string>> & {
  fundingMode?: 'address_balance'
  baseCoinType?: string
  lstCoinType?: string
}
export type AfsuiBuiltPtb = {
  tx: Transaction
  metadata: Amounts & typeof scope & {
    usesGasSplit: false; baseCoinType: string; lstCoinType: string; swapVenue: 'Cetus'
    poolId: string; vaultId: string; safeId: string
  }
}

export function buildAfsuiBuyAndUnstakePtb(input: AfsuiAtomicPtbInput): AfsuiBuiltPtb {
  const { amountSuiRaw, minAfsuiOutRaw, fundingMode, baseCoinType = SUI.coinType, lstCoinType = AFSUI.coinType } = input
  const sender = normalizeSuiId(input.sender)
  if (fundingMode !== undefined && fundingMode !== scope.fundingMode) throw Error('address_balance_required')
  if (typeof amountSuiRaw !== 'bigint' || amountSuiRaw <= 0n) throw Error('invalid_amount')
  if (amountSuiRaw < AFTERMATH_MIN_UNSTAKE_SUI_MIST) throw Error('below_min_unstake_threshold')
  if (typeof minAfsuiOutRaw !== 'bigint' || minAfsuiOutRaw <= 0n) throw Error('invalid_min_out')
  if (normalizeCoinType(baseCoinType) !== normalizeCoinType(SUI.coinType) ||
      normalizeCoinType(lstCoinType) !== normalizeCoinType(AFSUI.coinType)) throw Error('invalid_coin_type')
  for (const key of Object.keys(objects) as (keyof typeof objects)[]) {
    const value = input[key]
    if (value === undefined) continue
    try {
      if (normalizeSuiId(value) === normalizeSuiId(objects[key])) continue
    } catch { /* Reject malformed overrides alongside unknown IDs. */ }
    throw Error('unverified_object_id')
  }

  const tx = new Transaction()
  tx.setSender(sender)
  const sui = [SUI.coinType]
  const af = [AFSUI.coinType]
  const pair = [...af, ...sui]
  const pool = CETUS_CLMM_V16_PACKAGE_ID + '::pool::'
  const withdrawal = tx.withdrawal({ amount: amountSuiRaw, type: SUI.coinType })
  const balance = tx.moveCall({ target: '0x2::balance::redeem_funds', typeArguments: sui, arguments: [withdrawal] })
  const config = tx.object(CETUS_GLOBAL_CONFIG_ID)
  const poolObject = tx.object(CETUS_AFSUI_SUI_POOL_ID)
  const [out, zero, receipt] = tx.moveCall({
    target: pool + 'flash_swap', typeArguments: pair,
    arguments: [config, poolObject, tx.pure.bool(false), tx.pure.bool(true),
      tx.pure.u64(amountSuiRaw), tx.pure.u128(CETUS_MAX_SQRT_PRICE_X64), tx.object(SUI_CLOCK_OBJECT_ID)],
  })
  tx.moveCall({ target: '0x2::balance::destroy_zero', typeArguments: sui, arguments: [zero] })
  const amount = tx.moveCall({ target: pool + 'swap_pay_amount', typeArguments: pair, arguments: [receipt] })
  const pay = tx.moveCall({ target: '0x2::balance::split', typeArguments: sui, arguments: [balance, amount] })
  const empty = tx.moveCall({ target: '0x2::balance::zero', typeArguments: af, arguments: [] })
  tx.moveCall({ target: pool + 'repay_flash_swap', typeArguments: pair, arguments: [config, poolObject, empty, pay, receipt] })
  tx.moveCall({ target: '0x2::balance::send_funds', typeArguments: sui, arguments: [balance, tx.pure.address(sender)] })

  // Splitting aborts on insufficient output. Rejoin before unstaking the full balance.
  const checked = tx.moveCall({ target: '0x2::balance::split', typeArguments: af, arguments: [out, tx.pure.u64(minAfsuiOutRaw)] })
  tx.moveCall({ target: '0x2::balance::join', typeArguments: af, arguments: [out, checked] })
  const coin = tx.moveCall({ target: '0x2::coin::from_balance', typeArguments: af, arguments: [out] })
  tx.moveCall({
    target: AFTERMATH_STAKED_SUI_VAULT_PACKAGE_V2_ID + '::staked_sui_vault::request_unstake',
    arguments: [tx.object(AFTERMATH_STAKED_SUI_VAULT_ID), tx.object(AFTERMATH_AFSUI_SAFE_ID), coin],
  })
  const built: AfsuiBuiltPtb = { tx, metadata: {
    ...scope, usesGasSplit: false, sender, amountSuiRaw, minAfsuiOutRaw,
    baseCoinType: SUI.coinType, lstCoinType: AFSUI.coinType, swapVenue: 'Cetus',
    poolId: CETUS_AFSUI_SUI_POOL_ID, vaultId: AFTERMATH_STAKED_SUI_VAULT_ID, safeId: AFTERMATH_AFSUI_SAFE_ID,
  } }
  assertAfsuiAtomicPtb(built)
  return built
}

export function assertAfsuiAtomicPtb({ tx }: AfsuiBuiltPtb): void {
  const { inputs, commands } = tx.getData()
  if (!inputs.some(i => i.FundsWithdrawal) || commands.some(c => c.SplitCoins?.coin.$kind === 'GasCoin'))
    throw Error('address_balance_required')
  const has = (pkg: string, module: string, fn: string, type?: string) => commands.some(({ MoveCall: call }) =>
    call?.package === normalizeSuiId(pkg) && call.module === module && call.function === fn &&
    (!type || normalizeCoinType(call.typeArguments[0]) === normalizeCoinType(type)))
  if (!has(objects.cetusPackageId, 'pool', 'flash_swap') || !has(objects.cetusPackageId, 'pool', 'repay_flash_swap') ||
      !has('0x2', 'balance', 'split', AFSUI.coinType) || !has(objects.aftermathPackageId, 'staked_sui_vault', 'request_unstake'))
    throw Error('incomplete_atomic_ptb')
}

type Context = Amounts & { exchangeRate?: number; epochUnstakeFeeBps?: number; epochDurationHours?: number }
type ResponseTx = {
  status?: { success?: boolean; error?: { message?: string } | null }
  effects?: { gasUsed?: { computationCost: string; storageCost: string; storageRebate: string } }
  events?: { eventType: string; json?: Record<string, unknown> | null }[]
}
type Response = { $kind: string; Transaction?: ResponseTx; FailedTransaction?: ResponseTx }

function parseGas(gas: NonNullable<ResponseTx['effects']>['gasUsed']) {
  if (!gas) return
  const costs = [gas.computationCost, gas.storageCost, gas.storageRebate]
  if (!costs.every(v => /^\d+$/.test(v))) return
  const [computationCostMist, storageCostMist, storageRebateMist] = costs.map(BigInt)
  const rawNet = computationCostMist + storageCostMist - storageRebateMist
  const netGasMist = rawNet < 0n ? 0n : rawNet
  return { computationCostMist, storageCostMist, storageRebateMist, netGasMist, netGasSui: Number(netGasMist) / 1e9 }
}

function parseEvent(events: ResponseTx['events']) {
  const expected = normalizeCoinType(AFSUI.stakingObjects.packageId + '::events::UnstakeRequestedEvent')
  const data = events?.find(({ eventType }) => {
    try { return normalizeCoinType(eventType) === expected }
    catch { return false }
  })?.json
  if (!data) return
  const afsuiId = data.afsui_id ?? data.afsuiId
  const amount = data.provided_afsui_amount ?? data.providedAfsuiAmount
  const epoch = Number(data.epoch)
  if (typeof afsuiId !== 'string' || typeof data.requester !== 'string' || !Number.isSafeInteger(epoch)) return
  const providedAfsuiAmount = /^\d+$/.test(String(amount)) ? BigInt(String(amount)) : 0n
  return { afsuiId, providedAfsuiAmount, requester: data.requester, epoch }
}

type Parsed = {
  ok: boolean
  statusError?: string
  gasUsed?: ReturnType<typeof parseGas>
  unstakeRequestedEvent?: ReturnType<typeof parseEvent>
  effectiveBuyPriceSui?: number
  grossRedeemedSui?: number
  netRedeemedSui?: number
  actualNetProfitSui?: number
  actualNetProfitBps?: number
  actualAnnualizedAprPct?: number
}

export function parseAfsuiSimulationResponse(result: Response, context: Context): Parsed {
  const tx = result.Transaction ?? result.FailedTransaction
  const gasUsed = parseGas(tx?.effects?.gasUsed)
  const unstakeRequestedEvent = parseEvent(tx?.events)
  const fail = (statusError: string) => ({ ok: false, statusError, gasUsed, unstakeRequestedEvent })
  if (result.$kind !== 'Transaction' || tx?.status?.success !== true)
    return fail(tx?.status?.error?.message ?? 'simulation_failed')
  if (!gasUsed) return fail('missing_gas_used')
  if (!unstakeRequestedEvent) return fail('missing_unstake_requested_event')
  const { providedAfsuiAmount, requester } = unstakeRequestedEvent
  if (providedAfsuiAmount <= 0n) return fail('invalid_unstake_amount')
  if (providedAfsuiAmount < context.minAfsuiOutRaw) return fail('min_out_not_met')
  try {
    if (normalizeSuiId(requester) !== normalizeSuiId(context.sender)) return fail('requester_mismatch')
  } catch { return fail('requester_mismatch') }

  const success = { ok: true, gasUsed, unstakeRequestedEvent }
  const { exchangeRate, epochUnstakeFeeBps, epochDurationHours = 24 } = context
  if (exchangeRate === undefined || !Number.isFinite(exchangeRate) || exchangeRate < 1 || exchangeRate > 2) return success
  if (epochUnstakeFeeBps === undefined || !Number.isFinite(epochUnstakeFeeBps) || epochUnstakeFeeBps < 0 || epochUnstakeFeeBps >= 10000 ||
      !Number.isFinite(epochDurationHours) || epochDurationHours <= 0)
    return fail('invalid_profit_context')
  const amountSui = Number(context.amountSuiRaw) / 1e9
  const afsuiOut = Number(providedAfsuiAmount) / 1e9
  const grossRedeemedSui = afsuiOut * exchangeRate
  const netRedeemedSui = grossRedeemedSui * (1 - epochUnstakeFeeBps / 10000)
  const actualNetProfitSui = netRedeemedSui - gasUsed.netGasSui - amountSui
  const profitRatio = actualNetProfitSui / amountSui
  return {
    ...success, effectiveBuyPriceSui: amountSui / afsuiOut, grossRedeemedSui, netRedeemedSui,
    actualNetProfitSui, actualNetProfitBps: profitRatio * 10000,
    actualAnnualizedAprPct: profitRatio * (8760 / epochDurationHours) * 100,
  }
}

const include = { effects: true, events: true, balanceChanges: true } as const
type Options = Context & {
  client?: { simulateTransaction(request: { transaction: Transaction; include: typeof include }): Promise<Response> }
  endpoint?: string
  checkSlippageAbort?: boolean
}
export type AfsuiSimulationResult = Parsed & typeof scope & {
  metadata: AfsuiBuiltPtb['metadata']
  slippageGuardCheck?: { testedMinAfsuiOutRaw: bigint; abortedAsExpected: boolean; statusError?: string }
}

export async function simulateAfsuiBuyAndUnstake(input: AfsuiAtomicPtbInput & Options): Promise<AfsuiSimulationResult> {
  const built = buildAfsuiBuyAndUnstakePtb(input)
  const client = input.client ?? new SuiGraphQLClient({
    url: input.endpoint ?? 'https://graphql.mainnet.sui.io/graphql', network: 'mainnet',
  })
  const simulate = async (transaction: Transaction, context: Context) =>
    parseAfsuiSimulationResponse(await client.simulateTransaction({ transaction, include }), context)
  const parsed = await simulate(built.tx, input)
  const result: AfsuiSimulationResult = { ...parsed, ...scope, metadata: built.metadata }
  if (input.checkSlippageAbort === true && parsed.ok && parsed.unstakeRequestedEvent) {
    const testedMinAfsuiOutRaw = parsed.unstakeRequestedEvent.providedAfsuiAmount * 105n / 100n + 1n
    const probe = { ...input, minAfsuiOutRaw: testedMinAfsuiOutRaw }
    const abort = await simulate(buildAfsuiBuyAndUnstakePtb(probe).tx, probe)
    result.slippageGuardCheck = {
      testedMinAfsuiOutRaw, statusError: abort.statusError,
      abortedAsExpected: !abort.ok && /balance::split/i.test(abort.statusError ?? '') && /abort code:\s*2\b/i.test(abort.statusError ?? ''),
    }
  }
  return result
}
