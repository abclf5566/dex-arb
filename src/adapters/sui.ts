import type { Connection } from './index.ts'
import type { Corridor } from '../core/corridors.ts'
import { createSuiAdapter } from '../execution/kucoin-sui/suiSwapAdapter.ts'
import type { DexPort } from '../core/ports.ts'
import type { SuiAdapter } from '../execution/kucoin-sui/types.ts'
import { readBalance } from '../execution/kucoin-sui/suiChecks.ts'
import { normalizeSuiCoinType } from '../strategies/kucoin-sui-arb/tokens.ts'
import { fetchAftermathQuote } from '../strategies/kucoin-sui-arb/clients.ts'

export function sui(profile: Corridor, options: Connection, mock?: SuiAdapter, balance = readBalance, quote = fetchAftermathQuote) {
    if (profile.wallet !== 'sui-test-01') throw Error('unsupported_wallet')
    const backend = mock ?? createSuiAdapter(options.live)
    const canonical = (id: string) => {
        const result = normalizeSuiCoinType(id)
        if (!result) throw Error('identity')
        return result
    }
    const chain = {
        balance, quote, canonical,
        buildAtomic: intent => {
            canonical(intent.coinIn)
            canonical(intent.coinOut)
            return backend.build({ ...intent, funding: 'addressBalance' })
        }
    } satisfies DexPort
    return { ...chain, backend }
}
