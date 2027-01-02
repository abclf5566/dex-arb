import { corridorOwner, tradeWallet } from '../core/walletAddress.ts'
import { resolve } from 'node:path'
import { TransactionDataBuilder } from '@mysten/sui/transactions'
import { bindWithMocks, corridorFor, primary, validateAdapters, type Connection } from '../adapters/index.ts'
import { sui } from '../adapters/sui.ts'
import type { SpotExchange } from '../cex/baseExchange.ts'
import { loopPolicy } from '../core/closedLoopCaps.ts'
import { acquirePathLock } from '../core/concurrency.ts'
import { corridors, ledgerFor, type Corridor } from '../core/corridors.ts'
import { appendTransition, isTerminal, latestStates, loadRecords, type LedgerRecord } from '../core/ledger.ts'
import { acquire } from '../core/watchLock.ts'
import { execQuoteTimeout, executionQuote, simulateSwap } from '../execution/corridor/execTimeout.ts'
import { retryContext, withPreSignRetry } from '../execution/corridor/preSignRetry.ts'
import { assertValidLiveDepositAddress, loadPolicy, SUI_GAS_BUFFER_MIST } from '../execution/corridor/riskGuard.ts'
import { executeSui, readTxReceipt, type TxReceipt } from '../execution/corridor/suiSwapAdapter.ts'
import type { KucoinSuiExecConfig } from '../execution/corridor/watchTypes.ts'
import type { SuiAdapter } from '../execution/corridor/suiChecks.ts'
import { exitPath1Unwind } from '../execution/corridor/unwindExit.ts'
import { unwindSlippageBps } from '../execution/corridor/unwindSlippage.ts'
import type { WatchDeps } from '../execution/corridor/watchTypes.ts'
import * as clients from '../strategies/kucoin-sui-arb/clients.ts'
import { canonicalCoinTypeMatches, SUI_TOKEN } from '../strategies/kucoin-sui-arb/tokens.ts'
import { buyCost, sellAndSettle } from './exitPath1Helpers.ts'
import { checkPath1Deposit, type ListTransactions } from './exitPath1DepositCheck.ts'

const MIN_GAS_RESERVE_MIST = 500_000_000n
const allowed = new Set([
    'manual_reconcile_required', 'withdrawal_confirmed_onchain', 'sui_swap_confirmed', 'sui_deposit_submitted',
    'unreferenced_deposit_cleared', 'kucoin_deposit_credited', 'kucoin_sell_transfer_pending', 'kucoin_sell_submitted'
])

type ExitDeps = WatchDeps & {
    createExchange?: SpotExchange | ((corridor: Corridor, options: Connection) => SpotExchange)
    balance?: (owner: string, coinType: string) => Promise<bigint>
    readTx?: (digest: string) => Promise<TxReceipt | null>
    listTransactions?: ListTransactions
    intervalMs?: number
    timeoutMs?: number
    preSignRetryDelayMs?: number
    spotCredit?: { delayMs?: number; attempts?: number }
    testPolicy?: ReturnType<typeof loadPolicy>
}

function adapters(corridor: Corridor, options: Connection, deps: ExitDeps) {
    const api = { ...clients, ...deps.publicClients }
    if (!deps.testPolicy) return bindWithMocks(corridor, options, {}, api)
    // The shared binder only injects KuCoin doubles. Keep venue-specific mocks isolated from live clients.
    if (!deps.createExchange || !deps.balance || !deps.createSuiAdapter) throw Error('test_requires_mocks')
    return {
        exchange: typeof deps.createExchange === 'function' ? deps.createExchange(corridor, options) : deps.createExchange,
        chain: sui(corridor, options, deps.createSuiAdapter(false), deps.balance, api.fetchAftermathQuote)
    }
}

function positiveMovement(rows: LedgerRecord[], key: string) {
    for (let i = rows.length - 1; i >= 0; i--) {
        const value = BigInt(rows[i].knownMovements?.[key] ?? '0')
        if (value > 0n) return value
    }
}

export const exitPath1Production = (o: Parameters<typeof exit>[0]) => retryContext.run({}, exit, o)

async function exit(o: {
    id: string; venue?: string; confirm?: boolean; config: KucoinSuiExecConfig; deps: ExitDeps
}) {
    const { id, config, deps } = o
    const timeoutMs = execQuoteTimeout(deps.execQuoteTimeoutMs)
    const corridor = deps.corridor ?? (o.venue !== undefined ? corridorFor(o.venue) : primary)
    retryContext.getStore()!.trade = { tradeId:id, venue:corridor.exchange, corridor:corridor.id, path:1 }
    const { ledgerPath: file, proxyUrl } = config
    const locks: ReturnType<typeof acquire>[] = []
    let pathLock: ReturnType<typeof acquirePathLock> | undefined
    try {
        if (o.confirm === true) {
            for (const c of corridors) {
                const ledger = c.id === corridor.id ? file : ledgerFor(c)
                locks.push(acquire((c.id === corridor.id && deps.lockPath) || ledger + '.watch.lock'))
            }
            pathLock = acquirePathLock(file + '.path1.lock')
        }
        const rows = loadRecords(file).filter(r => r.tradeId === id && r.dryRun === false && (r.corridorId ?? corridor.id) === corridor.id)
        if (!rows.length) throw Error('trade_not_found')
        const last = latestStates(rows).get(id)!
        if (last.path !== 1) throw Error('exit_path1_only')
        if (isTerminal(last)) throw Error('already_closed')
        const identity = tradeWallet(rows, corridor)
        const owner = corridorOwner({ chain: corridor.chain, wallet: identity.walletId })
        if (!allowed.has(last.state) && !(last.state === 'deposit_transfer_pending' && !last.reference)) throw Error('exit_state_mismatch')
        const loop = loopPolicy(corridor.id)
        if (!(last.usd > 0 && last.usd <= Math.min(100, config.maxTradeUsd)) ||
            (resolve(file) === resolve(loop.ledger) && last.usd > loop.legUsd)) throw Error('exit_cap_exceeded')
        if (!last.assetId) throw Error('identity')

        const live = o.confirm === true && !deps.testPolicy
        const policy = deps.testPolicy ?? (deps.loadPolicy ?? loadPolicy)(undefined, corridor)
        if (live && (!policy.enabled || policy.owner !== owner)) throw Error('live_switches_disabled')
        const targets = deps.discoverTargets ? await deps.discoverTargets([last.symbol])
            : await validateAdapters(corridor).discover({ symbols: [last.symbol], live, proxyUrl, includeSuspended: true })
        const matches = targets.filter(t => t.symbol === last.symbol && canonicalCoinTypeMatches(t.coinType, last.assetId!))
        if (matches.length !== 1) throw Error('identity')
        const [token] = matches
        const { exchange, chain } = adapters(corridor, { owner, proxyUrl, live }, deps)
        const marketData = {
            ...clients, fetchKucoinOrderbook: exchange.orderbook,
            fetchKucoinSymbol: exchange.market, fetchKucoinCurrencySui: exchange.network, fetchKucoinMidPrice: exchange.mid,
            ...(deps.testPolicy && deps.publicClients), fetchAftermathQuote: executionQuote(chain.quote, timeoutMs)
        }
        // A read-only KuCoin client cannot create an address when lookup misses.
        const addresses = live && corridor === primary ? validateAdapters(corridor).create(corridor, { owner, proxyUrl, live: false }) : exchange
        let suiRecipient: string | null = null, addressError: unknown
        try {
            suiRecipient = assertValidLiveDepositAddress(await addresses.depositAddress('SUI', owner), owner)
        } catch (error) {
            addressError = error
        }
        const reserveMist = policy.reserve > MIN_GAS_RESERVE_MIST ? policy.reserve : MIN_GAS_RESERVE_MIST
        const assertLock = () => {
            if (!pathLock) throw Error('lock_lost')
            pathLock.assertLock()
            for (const lock of locks) lock.pulse()
        }
        const retry = { assertLock: pathLock && assertLock, baseDelayMs: deps.preSignRetryDelayMs }
        const check = await checkPath1Deposit({
            rows, owner, recipient: suiRecipient, addressError, exchange, retry,
            listTransactions: deps.listTransactions, test: !!deps.testPolicy, timeoutMs: deps.timeoutMs
        })
        const { unreferencedDeposit } = check
        const { blockers } = unreferencedDeposit
        if (o.confirm && blockers.length) throw Error(blockers.join(', '))
        const disabled = !o.confirm && addressError instanceof Error && addressError.message.endsWith('_private_disabled')
        if (!suiRecipient && !blockers.length && !disabled) throw addressError
        let swapRow = rows.find(r => r.state === 'sui_swap_confirmed' && r.reference)
        let depositRow = check.depositRow
        const creditRow = rows.find(r => r.state === 'kucoin_deposit_credited' && r.reference)
        if ((depositRow && !swapRow) || (creditRow && !depositRow)) throw Error('exit_state_mismatch')
        const spentUsdt = blockers.length ? undefined : await buyCost(exchange, rows, token.kucoinSymbol)
        const native = SUI_TOKEN.coinType
        const readSui = () => withPreSignRetry(() => chain.balance(owner, native), { ...retry, stage:'exit_sui_balance' })
        const readToken = () => chain.balance(owner, token.coinType)
        const walletSuiRaw = await readSui()
        let walletTokenRaw = 0n, inputRaw = 0n
        let quote: Awaited<ReturnType<typeof chain.quote>> | undefined
        if (!swapRow) {
            walletTokenRaw = await withPreSignRetry(readToken, { ...retry, stage:'exit_token_balance' })
            if (walletTokenRaw <= 0n) throw Error('no_wallet_inventory')
            const lot = positiveMovement(rows, 'receivedRaw') ?? positiveMovement(rows, 'boughtRaw') ?? walletTokenRaw
            inputRaw = lot < walletTokenRaw ? lot : walletTokenRaw
            quote = await withPreSignRetry(() => marketData.fetchAftermathQuote(token.coinType, native, inputRaw), { ...retry, stage:'exit_quote' })
        }
        if (o.confirm !== true) return {
            status: blockers.length ? 'blocked' as const : 'preview' as const, unreferencedDeposit,
            ...(blockers.length ? { blockers } : {}),
            tradeId: id, corridorId: corridor.id, path: 1, symbol: last.symbol, assetId: token.coinType,
            decimals: token.decimals, lastState: last.state,
            nextStage: !swapRow ? 'swap' : !depositRow ? 'transfer' : !creditRow ? 'credit' : 'sell_and_settle',
            stagesCompleted: { swap: !!swapRow, transfer: !!depositRow, credit: !!creditRow },
            walletTokenRaw: String(walletTokenRaw), inputRaw: String(inputRaw), estimatedSuiOutRaw: quote?.coinOutRaw.toString() ?? null,
            depositAddress: suiRecipient, walletSuiRaw: String(walletSuiRaw), gasReserveMist: String(reserveMist)
        }
        if (suiRecipient === null) throw Error('missing_deposit_address')

        function record(state: LedgerRecord['state'], extra?: Partial<LedgerRecord>) {
            assertLock()
            return appendTransition({
                assetId: token.coinType, path: 1, tradeId: id,
                symbol: last.symbol, usd: last.usd, dryRun: false, state, at: Date.now(), ...extra, ...identity
            }, file)
        }

        const { backend } = chain
        let signed = false, submitted: string | undefined, builtDigest: string | undefined
        let sendRaw = 0n, swapping = false
        const gasFloor = reserveMist + SUI_GAS_BUFFER_MIST
        const adapter: SuiAdapter = {
            build: async intent => {
                swapping = intent.kind === 'swap'
                const built = await chain.buildAtomic(intent, marketData.fetchAftermathQuote)
                builtDigest = built.digest || TransactionDataBuilder.getDigestFromBytes(built.bytes)
                return built
            },
            simulateTransaction: bytes => swapping ? simulateSwap(backend, bytes, timeoutMs) : backend.simulateTransaction(bytes),
            waitForTransaction: backend.waitForTransaction?.bind(backend),
            onSubmitted: digest => { submitted = digest },
            signAndExecute: async bytes => {
                if (await chain.balance(owner, native) < gasFloor + sendRaw) throw Error('insufficient_gas_reserve')
                // Preserve the possible submission across a crash, even before the backend returns a digest.
                record(sendRaw ? 'deposit_transfer_pending' : 'sui_swap_submitted', { reference: builtDigest })
                signed = true
                return backend.signAndExecute(bytes)
            }
        }
        if (!swapRow) {
            if (rows.some(r => r.state === 'sui_swap_submitted') && !last.knownMovements?.failedTxGasDeltaMist)
                throw Error('manual_reconcile_required')
            if (walletSuiRaw < gasFloor) throw Error('insufficient_gas_reserve')
            const result = await exitPath1Unwind({
                plan: { coinIn: token.coinType, coinOut: native, amount: inputRaw, minimumOutputRaw: 1n, quote: quote!,
                    dexSlippageBps: config.maxSlippageBps },
                input: inputRaw, unwindBps: unwindSlippageBps(config), owner, marketData, execute: intent => executeSui(intent, adapter, true),
                ensureGas: async () => {
                    signed = false
                    submitted = undefined
                    if (await chain.balance(owner, native) < gasFloor) throw Error('insufficient_gas_reserve')
                },
                assertLock, readToken, baseline: walletTokenRaw - inputRaw, readTx: deps.readTx ?? (live ? readTxReceipt : undefined),
                lastDigest: () => submitted, isSigned: () => signed, retryDelayMs: deps.preSignRetryDelayMs
            })
            swapRow = record('sui_swap_confirmed', { reference: result.digest, knownMovements: {
                soldRaw: String(result.soldRaw), suiReceivedRaw: String(result.output), swapGasMist: String(result.gas)
            } })
        }
        if (!depositRow) {
            const received = BigInt(swapRow.knownMovements?.suiReceivedRaw ?? positiveMovement(rows, 'suiReceivedRaw') ?? 0n)
            if (received <= 0n) throw Error('exit_state_mismatch')
            const maxSendable = await readSui() - gasFloor
            if (maxSendable <= 0n) throw Error('insufficient_gas_reserve')
            sendRaw = received <= maxSendable ? received : maxSendable
            if (check.appendClearance) record('unreferenced_deposit_cleared', { knownMovements: unreferencedDeposit.evidence })
            signed = false
            const transfer = await executeSui({
                kind: 'transfer', owner, recipient: suiRecipient, coinIn: native, coinOut: native,
                amountRaw: sendRaw, minOutRaw: sendRaw, protocols: [], funding: 'addressBalance'
            }, adapter, true)
            depositRow = record('sui_deposit_submitted', { reference: transfer.digest, knownMovements: {
                suiTransferredRaw: String(sendRaw), transferGasMist: String(transfer.gas), recipient: suiRecipient
            } })
        }
        const settled = await sellAndSettle({
            k: exchange, corridor, rows, deps, marketData, record, assertLock, depositRow, creditRow,
            suiRecipient, swapDigest: swapRow.reference!, spentUsdt: spentUsdt!
        })
        return { status: 'settled' as const, tradeId: id, record: settled }
    } finally {
        pathLock?.release()
        for (const lock of locks.reverse()) lock.release()
    }
}
