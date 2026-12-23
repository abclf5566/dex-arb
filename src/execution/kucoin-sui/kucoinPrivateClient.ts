import { createHmac } from 'node:crypto';
import { createKucoinHttpsTransport, type Transport } from './socks5Https.ts';
import { DEFAULT_KUCOIN_SUI_EXEC_CONFIG as defaults } from './riskGuard.ts';
import { normalizeSuiHexAddress } from '../sui/walletKey.ts';
import type { Order, AccountType, Deposit } from './types.ts';
import { isKucoinRateLimitError, rateLimitBackoffMs, retryAfterMs, defaultSleep, RATE_LIMIT_RETRIES }
    from './kucoinRateLimit.ts';
export { isKucoinRateLimitError } from './kucoinRateLimit.ts';

export interface Credentials {
    apiKey: string;
    apiSecret: string;
    passphrase: string;
}

export function redactCredentials(text: string, sensitiveValues: readonly string[]) {
    return [...sensitiveValues].filter(Boolean).sort((a, b) => b.length - a.length).reduce((s, v) => s.replaceAll(v, '[redacted]'), text)
        .replace(/(KC-API-[A-Z-]+|KUCOIN_API_[A-Z_]+|apiSecret|apiKey|secret|passphrase|signature|privateKey)["\s:=]+[^",\s}]+/gi,"[redacted]")
        .replace(/sui(?:priv)key1[a-z0-9]+/gi,"[redacted]");
}

export function signKucoinV2Request(c: Credentials, timestamp: string, method: string, path: string, body = '') {
    const mac = (s: string) => createHmac('sha256', c.apiSecret).update(s).digest('base64');
    return {
        'KC-API-KEY': c.apiKey, 'KC-API-SIGN': mac(timestamp + method.toUpperCase() + path + body),
             'KC-API-TIMESTAMP': timestamp, 'KC-API-PASSPHRASE': mac(c.passphrase), 'KC-API-KEY-VERSION': '2'
    };
}
function query(params: Record<string, string | number | undefined>) {
    const q = new URLSearchParams();
    for (const [k, v] of Object.entries(params))
        if (v !== undefined)
            q.set(k, String(v));
    return q.size ? '?' + q : '';
}

// Classify the response before truncation/redaction. Never retain the raw payload on an error.
class OrderNotFoundError extends Error {}

function missingOrder(status: number, code: unknown, msg: unknown) {
    if (status === 404) return true;
    if ((status !== 200 && status !== 400) || code !== '400100' || typeof msg !== 'string') return false;
    const message = msg.trim();
    return /^(?:the\s+)?order\s+(?:does\s+)?not\s+exist\.?$/i.test(message) ||
        /^(?:order_not_exist|(?:validation\.queryOrder\.)?orderNotExist)$/i.test(message);
}

export function isKucoinOrderNotFoundError(error: unknown): boolean {
    return error instanceof OrderNotFoundError;
}

export function createKucoinPrivateClient(options: {
    onLookupMiss?: (status: number, code?: string) => void
    credentials?: Credentials;
    transport?: Transport;
    proxyUrl?: string;
    whitelistedSuiAddress?: string;
    sleep?: (ms: number) => Promise<unknown>;
    random?: () => number;
} = {}) {
    const sleep = options.sleep ?? defaultSleep, random = options.random ?? Math.random;
    const transport = options.transport ?? createKucoinHttpsTransport(options.proxyUrl ?? defaults.kucoinProxyUrl);
    async function call<T>(path: string, input?: object, lookup = false): Promise<T> {
        const c = options.credentials ?? {
                apiKey: process.env.KUCOIN_API_KEY!, apiSecret: process.env.KUCOIN_API_SECRET!, passphrase: process.env.KUCOIN_API_PASSPHRASE!
            };
        const values = Object.values(c);
        const method = input ? 'POST' : 'GET', body = input ? JSON.stringify(input) : '';
        // Only idempotent reads are retried; writes (orders, withdrawals, transfers) fail closed on 429.
        for (let attempt = 0; ; attempt++) {
            const retry = method === 'GET' && attempt < RATE_LIMIT_RETRIES;
            let response, result;
            try {
                if (!c.apiKey || !c.apiSecret || !c.passphrase)
                    throw Error();
                response = await transport(method, path,
                    { 'Content-Type': 'application/json', ...signKucoinV2Request(c, String(Date.now()), method, path, body) }, body);
                if (lookup && response.status === 404 && !options.onLookupMiss) return null as T
                const parsed = JSON.parse(response.body);
                result = parsed && typeof parsed === 'object' ? parsed : {};
            } catch (err) {
                if (response?.status === 404) throw new OrderNotFoundError('KuCoin request failed (status=404)');
                if (retry && isKucoinRateLimitError(err, response?.status)) {
                    await sleep(rateLimitBackoffMs(attempt, retryAfterMs(response?.headers), random));
                    continue;
                }
                throw Error(`KuCoin request failed (${redactErrorMessage(err, values).slice(0, 80)})`);
            }
            if (lookup && response.status === 404 && !missingOrder(400, result.code, result.msg)) {
                const code = /^\d{4,9}$/.test(String(result.code)) ? result.code : 'unknown'
                throw Error('unverified_order_miss status=404 code=' + code)
            }
            const missing = missingOrder(response.status, result.code, result.msg);
            if (lookup && missing) {
                options.onLookupMiss?.(response.status, String(result.code))
                return null as T
            }
            const code = String(result.code ?? ''), msg = redactErrorMessage(String(result.msg ?? ''), values);
            if (response.status !== 200 || result.code !== '200000' || result.data == null && !lookup) {
                if (retry && isKucoinRateLimitError(msg, response.status, code)) {
                    await sleep(rateLimitBackoffMs(attempt, retryAfterMs(response.headers), random));
                    continue;
                }
                const summary = `KuCoin request failed (status=${response.status}${code ? `, code=${code}` : ''}` +
                    `${msg ? `, msg=${msg.slice(0, 80)}` : ''})`;
                const Failure = missing ? OrderNotFoundError : Error;
                throw new Failure(redactErrorMessage(summary, values));
            }
            if (lookup && result.data == null && options.onLookupMiss) throw Error('unverified_order_miss status=200 code=200000')
            return result.data ?? null;
        }
    }
    return {
        getAccounts: (currency?: string, type?: AccountType) => call<{
            currency: string;
            type: AccountType;
            available: string;
            balance?: string;
        }[]>('/api/v1/accounts' + query({ currency, type })),
        innerTransfer: (x: {
            clientOid: string;
            currency: string;
            from: AccountType;
            to: AccountType;
            amount: string;
        }) => call<{
            orderId: string;
        }>('/api/v2/accounts/inner-transfer', x),
        placeOrder: (x: {
            clientOid: string;
            side: 'buy' | 'sell';
            symbol: string;
            type: 'limit' | 'market';
            funds?: string;
            size?: string;
            price?: string;
            timeInForce?: string;
        }) => call<{
            orderId: string;
        }>('/api/v1/orders', x),
        getOrder: (id: string) => call<Order>('/api/v1/orders/' + encodeURIComponent(id)),
        getOrderByClientOid: (id: string) => call<Order | null>('/api/v1/order/client-order/' + encodeURIComponent(id), undefined, true),
        submitWithdrawal: (x: {
            currency: string;
            address: string;
            amount: string;
            chain: string;
            remark?: string;
        }) => {
            if (x.chain.toLowerCase() !== 'sui' ||
                normalizeSuiHexAddress(x.address) !== normalizeSuiHexAddress(options.whitelistedSuiAddress ?? defaults.whitelistedSuiAddress))
                throw Error('invalid destination');
            return call<{
                withdrawalId: string;
            }>('/api/v3/withdrawals', {
                currency: x.currency, toAddress: x.address, amount: x.amount,
                withdrawType: 'ADDRESS', chain: 'sui', isInner: false, feeDeductType: 'INTERNAL',
                ...(x.remark ? { remark: x.remark } : {})
            });
        },
        listWithdrawals: (currency?: string, startAt?: number) => call<{
            items: {
                id: string; address?: string; currency?: string; createdAt?: number; clientOid?: string; remark?: string;
                chain?: string;
                status: string;
                amount: string;
            }[];
        }>('/api/v1/withdrawals' + query({ currency, startAt })),
        createDepositAddress: (currency: string, chain: string) => call<{
            address: string; chain?: string; chainId?: string; currency?: string; memo?: string | null; to?: string;
        }>('/api/v3/deposit-address/create', { currency, chain, to: 'main' }),
        getDepositAddress: (currency: string, chain: string) => call<{
            address: string;
            to?: string;
            chain?: string; chainId?: string;
            currency?: string;
            memo?: string | null;
        }[]>('/api/v3/deposit-addresses' + query({ currency, chain })),
        listDeposits: (currency?: string, startAt?: number) => call<{
            items: Deposit[];
        }>('/api/v1/deposits' + query({ currency, startAt }))
    };
}
type Client = ReturnType<typeof createKucoinPrivateClient>;
export type KucoinPrivateClient = Omit<Client, 'createDepositAddress'> & Partial<Pick<Client, 'createDepositAddress'>>;

export function redactErrorMessage(err: unknown, sensitiveValues: readonly string[] = []): string {
    const names = ['GATE_API_KEY','GATE_API_SECRET','KUCOIN_API_KEY', 'KUCOIN_API_SECRET', 'KUCOIN_API_PASSPHRASE', 'SUI_ARB_TEST_01_PRIVATE_KEY'];
    const message = err instanceof Error ? err.message : typeof err === 'string' ? err : 'unknown_error';
    return redactCredentials(message, [...sensitiveValues, ...names.map(name => process.env[name] ?? '')]);
}

export function withRedactedErrors<A extends unknown[], R>(operation: (...args: A) => Promise<R>) {
    return async (...args: A): Promise<R> => {
        try {
            return await operation(...args);
        } catch (err) {
            throw Error(redactErrorMessage(err));
        }
    };
}
