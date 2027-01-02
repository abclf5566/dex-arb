import { bitgetApi } from '../src/cex/bitgetApi.ts'
import { bitget } from '../src/cex/bitget.ts'
import { corridorFor } from '../src/adapters/index.ts'
import type { Transport } from '../src/cex/ccxtFactory.ts'

export const ok = (data: unknown) => ({ status: 200, headers: {}, body: JSON.stringify({ code: '00000', msg: 'success', data }) })
export function makeBitgetDefaults() {
    const fake = { apiKey: 'bitget-test-key', apiSecret: 'bitget-test-secret', passphrase: 'bitget-test-pass' }
    const settings = { accountMode: 'unified', assetMode: 'multi_assets', holdMode: 'hedge_mode', accountLevel: 'basic' }
    return { fake, settings, owner: '0x' + '2b'.repeat(32), depositAddr: '0x' + '3c'.repeat(32) }
}

export function makeBitget(coin: string, send: Transport, baseCoin = 'DEEP') {
    const { fake, settings, owner } = makeBitgetDefaults()
    const instrument = {
        symbol: baseCoin + 'USDT', category: 'SPOT', baseCoin, quoteCoin: 'USDT', status: 'online',
        pricePrecision: baseCoin === 'SUI' ? '4' : '5', quantityPrecision: '2', quotePrecision: '4', minOrderAmount: '1',
    }
    const transport: Transport = async (method, path, headers, body) => {
        if (path.includes('/api/v3/account/settings')) return ok(settings)
        if (path.includes('/api/v2/spot/public/symbols') || path.includes('/api/v3/market/instruments')) return ok([instrument])
        if (path.includes('/margin/currencies')) return ok([])
        if (path.includes('/api/v2/spot/public/coins')) return ok([{ coin, chains: [] }, { coin: 'USDT', chains: [] }])
        return send(method, path, headers, body)
    }
    const pub = async () => Response.json({ code: '00000', data: [instrument] })
    const sleep = async () => {}
    const invoke = bitgetApi(true, pub, { sleep, random: () => 0, credentials: fake, transport })
    return bitget(corridorFor('bitget'), { owner, proxyUrl: 'direct', live: true, sleep }, invoke)
}
