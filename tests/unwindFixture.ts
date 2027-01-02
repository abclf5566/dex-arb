import type { TestContext } from 'node:test'
import type { Swap } from '../src/execution/corridor/index.ts'
import { fixture, sui } from './closedLoopFixture.ts'

export const entryOut = 3_056_950_444n
export const planAmount = 1_998_000_000n
export const drift = (bps: number) => entryOut * BigInt(10000 - bps) / 10000n
export const route = (out: bigint) => ({ coinOut: { amount: out + 'n' }, tag: 'fresh-' + out })

export function makeUnwind(t: TestContext, { driftBps = 0, onQuote, onSwap }: {
    driftBps?: number
    onQuote?: (attempt: number) => void
    onSwap?: (intent: Swap, attempt: number) => void
} = {}) {
    const f = fixture(t, entryOut, '3.05695044', 0.7)
    const api = f.deps.publicClients
    const quote = api.fetchAftermathQuote
    let freshCalls = 0
    api.fetchAftermathQuote = (async (...args: [string, string, bigint]) => {
        if (args[1] !== sui || !f.events.includes('withdraw')) return (quote as (...a: unknown[]) => ReturnType<typeof quote>)(...args)
        freshCalls++
        onQuote?.(freshCalls)
        const out = drift(driftBps) * args[2] / planAmount
        return { coinOutRaw: out, protocols: ['Cetus'], completeRoute: route(out) }
    }) as unknown as typeof api.fetchAftermathQuote
    const build = f.adapter.build
    const intents: Swap[] = []
    let swaps = 0
    f.adapter.build = async i => {
        intents.push(i)
        if (i.kind === 'swap') {
            swaps++
            onSwap?.(i, swaps)
        }
        return build(i)
    }
    const driftOutput = (e: Awaited<ReturnType<typeof f.adapter.simulateTransaction>>) => {
        const i = intents.at(-1)!
        const rt = i.completeRoute as { tag?: string } | undefined
        if (i.kind !== 'swap' || !rt?.tag) return e
        const out = BigInt(rt.tag.slice(6))
        return { ...e, balanceChanges: e.balanceChanges.map(c => c.coinType === sui && c.owner === i.recipient && c.amount > 0n ? { ...c, amount: out } : c) }
    }
    const simulate = f.adapter.simulateTransaction
    f.adapter.simulateTransaction = async b => driftOutput(await simulate(b))
    const sign = f.adapter.signAndExecute
    f.adapter.signAndExecute = async b => driftOutput(await sign(b))
    return { ...f, intents, freshCalls: () => freshCalls, swaps: () => swaps }
}
