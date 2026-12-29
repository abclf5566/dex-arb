import type { Credentials } from './ccxtFactory.ts'
import type { FeeSource } from './feeManager.ts'
import type { OrderRequest } from '../core/ports.ts'

export const DIRECT = 'direct'
export const LOCAL_SOCKS = 'socks5h://127.0.0.1:10808'
export type RawResponse = { code?: unknown; msg?: unknown; label?: unknown; retCode?: unknown; retMsg?: unknown }
type Policy = {
    proxy: string
    passphrase: boolean
    options: object
    separator: string
    orderParams: ((order: OrderRequest) => object) | null
    success: (status: number, data?: RawResponse) => boolean
    code: (data?: RawResponse) => unknown
    msg: (data?: RawResponse) => unknown
    failure: (code: string, reason: string) => string
    missCodes: readonly string[]
    numericCode?: boolean
    emptyLookup?: string
    missMessage?: (msg: unknown) => boolean
    addressProof: 'created' | 'addressVerified'
    requiresCredentials: boolean
    atomicDeposit: boolean
    preview: { trade: 'public' | 'category'; withdrawal: 'public' | 'missing_or_estimated' }
    feeReader: ((credentials: Credentials) => Promise<FeeSource>) | null
}

const spot = { uta: false, unifiedAccount: false }
const publicFees = { trade: 'public', withdrawal: 'missing_or_estimated' } as const
// Lazy imports keep the dashboard and CLI independent of exchange clients.
export const venues = Object.freeze({
    kucoin: {
        proxy: LOCAL_SOCKS, passphrase: true, options: spot, separator: '-',
        orderParams: o => ({ clientOrderId: o.clientOid, hf: true }),
        success: (s, d) => s === 200 && d?.code === '200000',
        code: d => d?.code, msg: d => d?.msg,
        failure: (_, reason) => 'KuCoin request failed (' + reason + ')',
        missCodes: ['400100'], emptyLookup: '200000',
        missMessage: msg => typeof msg === 'string' && (/^(?:the\s+)?order\s+(?:does\s+)?not\s+exist\.?$/i.test(msg.trim()) ||
            /^(?:order_not_exist|(?:validation\.queryOrder\.)?orderNotExist)$/i.test(msg.trim())),
        addressProof: 'created', requiresCredentials: false, atomicDeposit: false,
        preview: { trade: 'category', withdrawal: 'public' },
        feeReader: async (credentials): Promise<FeeSource> => ({ trade: (await import('./kucoinMarkets.ts')).kucoinFees({ credentials }) }),
    },
    gate: {
        proxy: DIRECT, passphrase: false, options: spot, separator: '_',
        orderParams: o => {
            if (!/^t-[a-f0-9]{28}$/.test(o.clientOid)) throw Error('invalid_spot_order')
            return { clientOrderId: o.clientOid.slice(2), account: 'spot', timeInForce: 'IOC' }
        },
        success: (s, d) => s >= 200 && s < 300 && d != null && d.label === undefined,
        code: d => d?.label, msg: d => d?.msg, failure: code => 'gate_' + code,
        missCodes: ['ORDER_NOT_FOUND', 'CLIENT_ID_NOT_FOUND'],
        addressProof: 'addressVerified', requiresCredentials: false, atomicDeposit: true,
        preview: publicFees,
        feeReader: async (credentials): Promise<FeeSource> => (await import('./gateApi.ts')).gateFeeSource({ credentials }),
    },
    bybit: {
        proxy: DIRECT, passphrase: false, options: { defaultType: 'spot' as const }, separator: '', orderParams: null,
        success: (s, d) => s === 200 && d?.retCode === 0,
        code: d => d?.retCode, msg: d => d?.retMsg,
        failure: (code, reason) => 'bybit_' + code + ' (' + reason + ')',
        missCodes: ['110001'], numericCode: true, emptyLookup: '0',
        addressProof: 'addressVerified', requiresCredentials: true, atomicDeposit: true,
        preview: publicFees,
        feeReader: async (credentials): Promise<FeeSource> => (await import('./bybitApi.ts')).bybitFeeSource({ credentials }),
    },
    bitget: {
        proxy: DIRECT, passphrase: true, options: { defaultType: 'spot' as const }, separator: '', orderParams: null,
        success: (s, d) => s === 200 && d?.code === '00000',
        code: d => d?.code, msg: d => d?.msg,
        failure: (code, reason) => 'bitget_' + code + ' (' + reason + ')',
        missCodes: ['43001'], emptyLookup: '00000',
        addressProof: 'addressVerified', requiresCredentials: true, atomicDeposit: true,
        preview: publicFees,
        feeReader: async (credentials): Promise<FeeSource> => (await import('./bitgetApi.ts')).bitgetFeeSource({ credentials }),
    },
} satisfies Record<string, Policy>)
export type Venue = keyof typeof venues
export const venueIds = Object.freeze(Object.keys(venues) as Venue[])
export const credentialNames = venueIds.flatMap(id => ['API', 'FEE'].flatMap(kind =>
    ['KEY', 'SECRET', 'PASSPHRASE'].map(field => [id.toUpperCase(), kind, field].join('_'))))
export const supportedVenue = (id: string): id is Venue => Object.hasOwn(venues, id)
export function policyFor(id: string): Policy {
    if (!supportedVenue(id)) throw Error('unsupported_adapter')
    return venues[id]
}

// A successful empty lookup is evidence only after the adapter checked the actual response payload.
export function missCode(policy: Policy, status: number, code: unknown) {
    return [200, 400, 404].includes(status) && (typeof code === 'string' || (policy.numericCode === true && typeof code === 'number')) &&
        policy.missCodes.includes(String(code))
}
export function verifiedMiss(policy: Policy, miss?: { status: number; code: string }) {
    return !!miss && typeof miss.code === 'string' &&
        (missCode(policy, miss.status, miss.code) || (miss.status === 200 && miss.code === policy.emptyLookup))
}
