// MEXC calls are GET only. The script also sends a read-only POST to the public Sui GraphQL endpoint.
import { isIP } from 'node:net'
import { privateApi, type Transport } from '../src/cex/ccxtFactory.ts'
import { credentialEnv } from '../src/cex/registry.ts'
import { redactErrorMessage } from '../src/cex/errors.ts'
import { mexcMarkets, mexcSpotPairs, MEXC_SUI_NETWORK, type MexcInvoke } from '../src/cex/mexcApi.ts'
import { quantize } from '../src/cex/precision.ts'
import { valid } from '../src/execution/corridor/discovery.ts'
import { normalizeSuiCoinType, SUI_TOKEN } from '../src/strategies/kucoin-sui-arb/tokens.ts'

type Row = Record<string, unknown>
type Network = {
    netWork?: string; network?: string; contract?: string; depositEnable?: boolean; withdrawEnable?: boolean
    withdrawFee?: string; withdrawMin?: string
}
type Coin = { coin: string; networkList?: Network[] }
type Account = {
    accountType?: string; canTrade?: boolean; canWithdraw?: boolean; canDeposit?: boolean
    permissions?: string[]; balances: { asset: string; free: string; locked: string; available?: string }[]
}
const sensitive = /key|secret|uid|signature|passphrase|token|password/i
const fields = (row: Row = {}) => Object.keys(row).filter(k => !sensitive.test(k))
function safeField(name: string, value: unknown) {
    if (sensitive.test(name)) return undefined
    return typeof value === 'string' ? redactErrorMessage(value) : value
}
function print(section: string, data: unknown) {
    console.log(JSON.stringify({ section, data }, safeField, 2))
}
async function probe<T>(section: string, run: () => Promise<T>) {
    try {
        const result = await run()
        print(section, result)
        return result
    } catch (error) {
        print(section, { error: redactErrorMessage(error) })
        process.exitCode = 1
    }
}

async function get(url: URL, headers?: Record<string, string>) {
    return fetch(url, { method: 'GET', headers, signal: AbortSignal.timeout(12_000), redirect: 'error' })
}
async function decimalsOf(coinType: string) {
    const res = await fetch('https://graphql.mainnet.sui.io/graphql', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
            query: 'query($type:String!){coinMetadata(coinType:$type){decimals}}',
            variables: { type: coinType },
        }),
    })
    if (!res.ok) throw Error('graphql_http_' + res.status)
    const body = await res.json()
    const d = body.data?.coinMetadata?.decimals
    if (body.errors?.length || !Number.isInteger(d) || d < 0 || d > 18) throw Error('coinMetadata_unverified')
    return d as number
}

async function partA(coins: Coin[], pairs: Set<string>) {
    const table = []
    for (const { coin: symbol, networkList } of coins) for (const row of networkList ?? []) {
        const { network, netWork, depositEnable, withdrawEnable, withdrawFee, withdrawMin } = row
        const matched = (netWork ?? network)?.toUpperCase() === MEXC_SUI_NETWORK
        const contract = row.contract || (symbol === 'SUI' && matched ? SUI_TOKEN.coinType : '')
        const coinType = normalizeSuiCoinType(contract)
        if (!matched && !coinType && !/sui/i.test([network, netWork, symbol].join(' '))) continue
        let decimals: number | null = null
        let failure = ''
        if (coinType) {
            try { decimals = await decimalsOf(coinType) }
            catch (error) {
                failure = redactErrorMessage(error)
                process.exitCode = 1
            }
        }
        const usdtActive = pairs.has(symbol + '-USDT')
        const excludeReason = !matched ? 'network_unconfirmed' : !coinType ? 'invalid_coin_type' : failure ||
            (!valid(symbol) ? 'reserved_or_invalid_symbol' : !usdtActive ? 'inactive_usdt' :
                depositEnable !== true || withdrawEnable !== true ? 'suspended' : '')
        table.push({
            symbol, network: network ?? null, netWork: netWork ?? null, contract, coinType, decimals,
            depositEnable: depositEnable ?? null, withdrawEnable: withdrawEnable ?? null,
            withdrawFee: withdrawFee ?? null, withdrawMin: withdrawMin ?? null, usdtActive, scannable: !excludeReason, excludeReason,
        })
    }
    return table
}

function summarize(rows: Row[]) {
    return { count: rows.length, statuses: [...new Set(rows.map(r => r.status))], sampleFields: fields(rows[0]) }
}

async function main() {
    const names = credentialEnv('mexc')
    const apiKey = process.env[names.key], apiSecret = process.env[names.secret]
    if (!apiKey?.trim() || !apiSecret?.trim()) throw Error('mexc_credentials_missing')
    await probe('outboundPublicIp', async () => {
        const res = await get(new URL('https://api.ipify.org'))
        if (!res.ok) throw Error('ip_echo_http_' + res.status)
        const ip = (await res.text()).trim()
        if (!isIP(ip)) throw Error('invalid_public_ip')
        return ip
    })
    let orderResponse: { status: number; code: unknown; msg: string } | undefined
    let apiKeyInfoCode: unknown
    const transport: Transport = async (method, path, headers) => {
        if (method !== 'GET' || !path.startsWith('/api/v3/')) throw Error('unexpected_request')
        const url = new URL(path, 'https://api.mexc.com')
        const res = await get(url, headers)
        const body = await res.text()
        if (url.pathname === '/api/v3/apiKeyInfo') apiKeyInfoCode = JSON.parse(body)?.code
        if (url.pathname === '/api/v3/order') {
            const { code, msg } = JSON.parse(body)
            orderResponse = { status: res.status, code: code ?? null, msg: redactErrorMessage(String(msg ?? '')) }
        }
        return { status: res.status, headers: Object.fromEntries(res.headers), body }
    }
    const api = await privateApi('mexc', 'direct', process.env, { credentials: { apiKey, apiSecret }, transport })
    const invoke: MexcInvoke = async (mode, send) => {
        if (mode === 'write') throw Error('unexpected_request')
        return send(api)
    }
    // Balance parsing uses raw asset names and needs no implicit market or currency probes.
    api.setMarkets([])
    const account = await probe('account', async () => {
        const info = (await api.fetchBalance({ type: 'spot' })).info as Account
        const { accountType, canTrade, canWithdraw, canDeposit, permissions, balances } = info
        return {
            accountType, canTrade, canWithdraw, canDeposit, permissions, balanceFields: fields(balances[0]),
            balances: balances.filter(x => ['USDT', 'SUI'].includes(x.asset))
                .map(({ asset, free, locked, available }) => ({ asset, free, locked, available })),
        }
    })
    await probe('depositAddress', async () => {
        const rows = await api.spotPrivateGetCapitalDepositAddress({ coin: 'SUI' })
        return rows.map(({ network, netWork, address, memo }) => ({ network: network ?? null, netWork: netWork ?? null, address, memo: memo ?? null }))
    })
    for (const params of [{ orderId: '999000000000000000' }, { origClientOrderId: 'stage2missing999000000000' }]) {
        await probe('lookup ' + Object.keys(params)[0], async () => {
            orderResponse = undefined
            try { await api.spotPrivateGetOrder({ symbol: 'SUIUSDT', ...params }) }
            catch (error) { if (!orderResponse) throw error }
            if (!orderResponse) throw Error('missing_http_response')
            return orderResponse
        })
    }
    const deposits = await probe('depositHistory', async () => {
        const rows = await api.spotPrivateGetCapitalDepositHisrec()
        const spotCredit = rows.some(r => String(r.status) === '5' && String(r.accountType ?? r.account ?? r.toAccount).toUpperCase() === 'SPOT')
        return { ...summarize(rows), spotCredit }
    })
    await probe('withdrawalHistory', async () => summarize(await api.spotPrivateGetCapitalWithdrawHistory()))
    await probe('Part A', async () => {
        const coins = await api.spotPrivateGetCapitalConfigGetall()
        const pairs = new Set(await mexcSpotPairs(invoke))
        return partA(coins, pairs)
    })
    await probe('apiKeyInfo', async () => {
        try {
            const info = await api.spotPrivateGetApiKeyInfo()
            if (String(info.code) !== '730002') return info
        } catch (error) {
            if (String(apiKeyInfoCode) !== '730002') throw error
        }
        return { warning: '730002 Parameter error' }
    })
    await probe('selfSymbols', async () => api.spotPrivateGetSelfSymbols())
    await probe('precision', async () => {
        const symbol = 'SUI-USDT'
        const rules = await mexcMarkets(invoke, true).market(symbol)
        const input = { symbol, type: 'market', side: 'sell', size: '1.239', clientOid: 'precision' } as const
        const size = quantize(input, rules).size
        const example = quantize(input, { ...rules, baseIncrement: '0.01' }).size
        if (example !== '1.23') throw Error('floor_mismatch')
        return { symbol, input: input.size, baseIncrement: rules.baseIncrement, size, exampleAtCentStep: example }
    })
    print('depositDefault', {
        accountType: account?.accountType, permissions: account?.permissions, confirmedSpotCredit: deposits?.spotCredit ?? false,
        evidence: deposits?.spotCredit ? 'successful SPOT deposit' : 'No explicit SPOT credit in history. Check the default account on the web.',
    })
}

try { await main() }
catch (error) {
    console.error(redactErrorMessage(error))
    process.exitCode = 1
}
