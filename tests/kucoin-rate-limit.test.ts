import test from 'node:test'
import assert from 'node:assert/strict'
import { createKucoinPrivateClient } from '../src/cex/kucoinPrivateClient.ts'
import { isRateLimitError, rateLimitBackoffMs } from '../src/cex/rateLimiter.ts'
import type { Transport } from '../src/cex/ccxtFactory.ts'

const credentials = { apiKey: 'fake-key', apiSecret: 'fake-value', passphrase: 'fake-pass' }
const limited = { status: 429, headers: {}, body: JSON.stringify({ code: '429001', msg: 'Too many requests. System-level rate limit exceeded' }) }
const bodyLimited = { status: 200, headers: {}, body: JSON.stringify({ code: '429000', msg: 'Too many requests' }) }
const ok = (data: unknown) => ({ status: 200, headers: {}, body: JSON.stringify({ code: '200000', data }) })

function client(responses: { status: number; headers: Record<string, unknown>; body: string }[]) {
    const calls: string[] = [], sleeps: number[] = []
    const transport: Transport = async (method, path) => {
        calls.push(method + ' ' + path)
        return responses[Math.min(calls.length - 1, responses.length - 1)]
    }
    const k = createKucoinPrivateClient({ credentials, transport, sleep: async ms => { sleeps.push(ms) }, random: () => 0 })
    return { k, calls, sleeps }
}

const reads: [string, (k: ReturnType<typeof createKucoinPrivateClient>) => Promise<unknown>, unknown][] = [
    ['listDeposits', k => k.listDeposits('SUI'), { items: [] }],
    ['getOrder', k => k.getOrder('id', 'NAVX-USDT'), { id: 'id',active:false,isActive:false }],
    ['getOrderByClientOid', k => k.getOrderByClientOid('oid', 'NAVX-USDT'), { id: 'id',active:false,isActive:false }],
    ['listWithdrawals', k => k.listWithdrawals('IKA'), { items: [] }],
    ['getAccounts', k => k.getAccounts('USDT'), []],
    ['getDepositAddress', k => k.getDepositAddress('SUI', 'sui'), []]
]

test('rate-limit detector matches status, codes and summarized messages', () => {
    assert.ok(isRateLimitError(undefined, 429))
    for (const caseValue of ['429001', 429000] as const) assert.ok(isRateLimitError(undefined, 200, caseValue), 'case: ' + String(caseValue))
    for (const caseValue of ['KuCoin request failed (status=429, code=429001, msg=Too many requests.)', 'HTTP 429'] as const) assert.ok(isRateLimitError(Error(caseValue)), 'case: ' + String(caseValue))
    assert.ok(isRateLimitError(Error('KuCoin request failed (code=429000)')))
    for (const caseValue of ['KuCoin request failed (status=400, code=400100, msg=orderNotExist)', 'HTTP 500'] as const) assert.ok(!isRateLimitError(Error(caseValue)), 'case: ' + String(caseValue))
    assert.deepEqual([0, 1, 2, 3, 9].map(n => rateLimitBackoffMs(n, undefined, () => 0)), [1000, 2000, 4000, 8000, 8000])
    assert.equal(rateLimitBackoffMs(0, 5000, () => 0), 5000)
})

for (const [name, read, data] of reads) {
    test(name + ' retries HTTP 429 and body 429000 with exponential backoff, then succeeds', async () => {
        const { k, calls, sleeps } = client([limited, bodyLimited, ok(data)])
        assert.deepEqual(await read(k), data)
        assert.equal(calls.length, 3)
        assert.ok(calls.every(c => c.startsWith('GET ')))
        assert.deepEqual(sleeps, [1000, 2000])
    })
}

const writes: [string, (k: ReturnType<typeof createKucoinPrivateClient>) => Promise<unknown>][] = [
    ['placeOrder', k => k.placeOrder({ clientOid: 'o', side: 'buy', symbol: 'IKA-USDT', type: 'limit', size: '1', price: '1', timeInForce:'IOC' },
        {baseIncrement:'0.01',priceIncrement:'0.0001',quoteIncrement:'0.000001'})],
    ['submitWithdrawal', k => k.submitWithdrawal({ currency: 'IKA', address: '0x2bb8a7650efca55edd0af4ed7ffe8b120438c78da912a4315e7c1ad3e6dbdd07', amount: '1', chain: 'sui' })],
    ['innerTransfer', k => k.innerTransfer({ clientOid: 't', currency: 'USDT', from: 'main', to: 'trade', amount: '1' })],
    ['createDepositAddress', k => k.createDepositAddress!('SUI', 'sui')]
]

for (const [name, write] of writes) {
    test(name + ' never retries on 429 / 429001', async () => {
        for (const failure of [limited, bodyLimited]) {
            const { k, calls, sleeps } = client([failure, ok({ orderId: 'x' })])
            await assert.rejects(write(k), /429/)
            assert.equal(calls.length, 1)
            assert.equal(calls[0].split(' ')[0], 'POST')
            assert.deepEqual(sleeps, [])
        }
    })
}
