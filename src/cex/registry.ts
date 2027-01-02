import type { OrderRequest } from '../core/ports.ts'

export const DIRECT = 'direct'
export const LOCAL_SOCKS = 'socks5h://127.0.0.1:10808'
export type RawResponse = { code?: unknown; msg?: unknown; label?: unknown; retCode?: unknown; retMsg?: unknown }
type Policy = {
    ipv4Only?: boolean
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
    returnSuiToCex: boolean
    preview: { trade: 'public' | 'category'; withdrawal: 'public' | 'missing_or_estimated' }
    useFetchSpotMarkets?: boolean
    marketSharing?: 'loadMarkets' | 'fetchSpotMarkets'
    spotMarketsOnly?: boolean
    classicUnsupportedCode?: string
}

const spot = { uta: false, unifiedAccount: false, fetchMarkets: { types: ['spot'] } }
const publicFees = { trade: 'public', withdrawal: 'missing_or_estimated' } as const
// Lazy imports keep the dashboard and CLI independent of exchange clients.
export const venues = Object.freeze({
    kucoin: {
        ipv4Only: true,
        proxy: LOCAL_SOCKS, passphrase: true, options: spot, separator: '-',
        orderParams: o => ({ clientOrderId: o.clientOid, hf: true }),
        success: (s, d) => s === 200 && d?.code === '200000',
        code: d => d?.code, msg: d => d?.msg,
        failure: (_, reason) => 'KuCoin request failed (' + reason + ')',
        missCodes: ['400100'], emptyLookup: '200000',
        missMessage: msg => typeof msg === 'string' && (/^(?:the\s+)?order\s+(?:does\s+)?not\s+exist\.?$/i.test(msg.trim()) ||
            /^(?:order_not_exist|(?:validation\.queryOrder\.)?orderNotExist)$/i.test(msg.trim())),
        addressProof: 'created', requiresCredentials: false, returnSuiToCex: false,
        preview: { trade: 'category', withdrawal: 'public' },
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
        addressProof: 'addressVerified', requiresCredentials: false, returnSuiToCex: true,
        preview: publicFees,
    },
    bybit: {
        proxy: DIRECT, passphrase: false, options: { defaultType: 'spot' as const, fetchMarkets: { types: ['spot'] } }, separator: '', orderParams: null,
        success: (s, d) => s === 200 && d?.retCode === 0,
        code: d => d?.retCode, msg: d => d?.retMsg,
        failure: (code, reason) => 'bybit_' + code + ' (' + reason + ')',
        missCodes: ['110001'], numericCode: true, emptyLookup: '0',
        addressProof: 'addressVerified', requiresCredentials: true, returnSuiToCex: true,
        preview: publicFees,
    },
    mexc: {
        proxy: DIRECT, passphrase: false, options: { defaultType: 'spot' as const }, separator: '', orderParams: null,
        success: (s, d) => s >= 200 && s < 300 && d != null && (d.code === undefined || d.code === 0 || d.code === 200),
        code: d => d?.code, msg: d => d?.msg,
        failure: (code, reason) => 'mexc_' + code + ' (' + reason + ')',
        missCodes: ['-2013'], numericCode: true, // Stage 2 confirmed HTTP 400 for both orderId and origClientOrderId.
        useFetchSpotMarkets: true, marketSharing: 'fetchSpotMarkets', // Currency configuration is account-specific.
        addressProof: 'addressVerified', requiresCredentials: true, returnSuiToCex: true,
        preview: publicFees,
    },
    bitget: {
        proxy: DIRECT, passphrase: true, options: { defaultType: 'spot' as const, fetchMarkets: { types: ['spot'] } }, separator: '', orderParams: null,
        success: (s, d) => s === 200 && d?.code === '00000',
        code: d => d?.code, msg: d => d?.msg,
        failure: (code, reason) => 'bitget_' + code + ' (' + reason + ')',
        missCodes: ['25204'], emptyLookup: '00000', classicUnsupportedCode: '40085',
        spotMarketsOnly: true, marketSharing: 'loadMarkets',
        addressProof: 'addressVerified', requiresCredentials: true, returnSuiToCex: true,
        preview: publicFees,
    },
} satisfies Record<string, Policy>)
export type Venue = keyof typeof venues
export const venueIds = Object.freeze(Object.keys(venues) as Venue[])
export const supportedVenue = (id: string): id is Venue => Object.hasOwn(venues, id)
// The only place credential variable names are spelled out. Passphrase names exist only where the venue needs one.
export function credentialEnv(id: string) {
    const base = id.toUpperCase() + '_API_'
    const names: { key: string; secret: string; passphrase?: string } = { key: base + 'KEY', secret: base + 'SECRET' }
    if (!supportedVenue(id) || venues[id].passphrase) names.passphrase = base + 'PASSPHRASE'
    return names
}
export const credentialNames = venueIds.flatMap(id => Object.values(credentialEnv(id)))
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
