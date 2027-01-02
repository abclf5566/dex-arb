import { setTimeout as delay } from 'node:timers/promises'
import { assertValidLiveDepositAddress } from '../execution/corridor/riskGuard.ts'
import { corridorOwner, normalizeSuiHexAddress } from '../core/walletAddress.ts'
import type { Connection } from './index.ts'
import type { Corridor } from '../core/corridors.ts'
import { createSuiAdapter } from '../execution/corridor/suiSwapAdapter.ts'
import type { DexPort, ExchangePort } from '../core/ports.ts'
import type { SuiAdapter } from '../execution/corridor/suiChecks.ts'
import { readBalance } from '../execution/corridor/suiChecks.ts'
import { normalizeSuiCoinType } from '../strategies/kucoin-sui-arb/tokens.ts'
import { fetchAftermathQuote } from '../strategies/kucoin-sui-arb/clients.ts'

export type AddressOptions = Connection & { sleep?: (ms: number) => Promise<void>; depositRetryMs?: number }
// Only an explicit pending result may cause a reread. Never repeat a creation or a withdrawal.
export function suiTransfers(options: AddressOptions, attempts: number, address: (currency: string) => Promise<string | undefined>,
    withdraw: (input: Parameters<ExchangePort['submitWithdrawal']>[0]) => Promise<{ id?: string }>) {
    return {
        async depositAddress(currency: string, owner: string) {
            for (let n = 0; n < attempts; n++) {
                if (n) await (options.sleep ?? delay)(options.depositRetryMs ?? 1500)
                const result = await address(currency)
                if (result !== undefined) return assertValidLiveDepositAddress(result, owner)
            }
            throw Error('deposit_address_missing')
        },
        async submitWithdrawal(x) {
            if (x.chain !== 'sui' || normalizeSuiHexAddress(x.address) !== normalizeSuiHexAddress(options.owner) || !x.remark)
                throw Error('invalid_destination')
            const { id } = await withdraw(x)
            if (!id) throw Error('withdrawal_mismatch')
            return { withdrawalId: id }
        }
    } satisfies Pick<ExchangePort, 'depositAddress' | 'submitWithdrawal'>
}

export function sui(profile: Corridor, options: Connection, mock?: SuiAdapter, balance = readBalance, quote = fetchAftermathQuote) {
    let registeredOwner: string | undefined
    const assertOwner = (owner: string) => {
        registeredOwner ??= corridorOwner(profile)
        if (registeredOwner !== normalizeSuiHexAddress(owner)) throw Error('wallet_mismatch')
    }
    if (options.live) assertOwner(options.owner)
    const backend = mock ?? createSuiAdapter(options.live, { walletId: profile.wallet })
    const canonical = (id: string) => {
        const result = normalizeSuiCoinType(id)
        if (!result) throw Error('identity')
        return result
    }
    const chain = {
        quote, canonical,
        balance(owner, asset) {
            assertOwner(owner)
            return balance(owner, asset)
        },
        buildAtomic: (intent, fallbackQuote?: typeof fetchAftermathQuote) => {
            assertOwner(intent.owner)
            canonical(intent.coinIn)
            canonical(intent.coinOut)
            return backend.build({ ...intent, funding: 'addressBalance' }, fallbackQuote)
        }
    } satisfies DexPort
    return { ...chain, backend }
}
