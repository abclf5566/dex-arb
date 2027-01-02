import { dirname } from 'node:path'
import { startAssetWatchdog } from '../src/ops/assetWatchdog.ts'
import { parseArgs } from 'node:util'
import { createPriorityLimiter } from '../src/core/priorityLimiter.ts'
import { coordinatorWait, streamCoordinator } from '../src/execution/corridor/streamCoordinator.ts'
import { observeGraphql } from '../src/core/latencyLog.ts'
import { setTimeout as sleep } from 'node:timers/promises'
import { realpathSync } from 'node:fs'
import { pathToFileURL } from 'node:url'
import { corridors, ledgerFor, supervise, type Corridor } from '../src/core/corridors.ts'
import { primary } from '../src/adapters/index.ts'
import { policyFor } from '../src/cex/registry.ts'
import { hasCredentials } from '../src/cex/ccxtFactory.ts'
import { parseExecQuoteTimeout, runCli, streamLimits } from './exec-kucoin-sui.ts'
import { redactErrorMessage } from '../src/cex/errors.ts'

// Carry forward the original systemd flags without ever sharing a ledger across corridors.
export function watchArgs(argv: string[], profiles: readonly Corridor[] = [primary]) {
    const args = ['--watch']
    let ledger = false
    for (let i = 0; i < argv.length; i++) {
        const arg = argv[i]
        if (arg === '--watch') continue
        if (arg === '--ledger' || arg.startsWith('--ledger=')) {
            const file = arg === '--ledger' ? argv[++i] : arg.slice('--ledger='.length)
            if (ledger || profiles.length !== 1 || file !== ledgerFor(profiles[0])) throw Error('watch_ledger_override_forbidden')
            ledger = true
            continue
        }
        if (/^--(?:watch|simulate-.*|trade-id)(=|$)/.test(arg)) throw Error('invalid_watch_option')
        args.push(arg)
    }
    return args
}

export function selectWatchCorridors(selector: string | undefined, env: Record<string, string | undefined> = process.env,
    all: readonly Corridor[] = corridors, mode: 'live' | 'dry-run' | 'implicit' = 'live') {
    if (selector === '--venue=all') {
        const active: Corridor[] = [], skipped: { corridor: string; reason: string }[] = []
        for (const c of all) {
            if (c.enabled === false) {
                skipped.push({ corridor: c.id, reason: 'corridor_disabled' })
                continue
            }
            const implicit = mode === 'implicit'
            if (policyFor(c.exchange).requiresCredentials && (implicit || !hasCredentials(c.exchange, env))) {
                const reason = implicit ? 'explicit_dry_run_required' : c.exchange + '_credentials_missing'
                skipped.push({ corridor: c.id, reason })
                continue
            }
            active.push(c)
        }
        return { profiles: active, skipped }
    }
    const profiles = selector ? all.filter(c => c.exchange === selector.slice(8)) : [primary]
    if (mode === 'live' && profiles.some(c => c.enabled === false)) throw Error('corridor_disabled')
    return { profiles, skipped: [] as { corridor: string; reason: string }[] }
}

export function startupDelayMs(index: number) {
    return index * 3000
}

async function main() {
    const argv = process.argv.slice(2)
    parseExecQuoteTimeout(argv)
    observeGraphql()
    const selector = argv.find(arg => arg.startsWith('--venue='))
    const preview = !argv.includes('--live')
    const mode = !preview ? 'live' : argv.includes('--dry-run') ? 'dry-run' : 'implicit'
    const { profiles, skipped } = selectWatchCorridors(selector, process.env, corridors, mode)
    for (const s of skipped) console.log(JSON.stringify({ event: 'corridor_skipped', ...s }))
    if (!profiles.length) throw Error('unknown_venue')
    const args = watchArgs(argv.filter(arg => arg !== selector), profiles)
    if (mode === 'implicit' && profiles.some(c => policyFor(c.exchange).requiresCredentials))
        throw Error('explicit_dry_run_required')
    if (mode === 'dry-run') {
        for (const { exchange } of profiles) {
            const { preview } = policyFor(exchange)
            const account = hasCredentials(exchange)
            console.log(JSON.stringify({ event: 'fee_sources', exchange, trade: account ? 'account' : preview.trade,
                withdrawal: account && preview.withdrawal !== 'public' ? 'account' : preview.withdrawal }))
        }
    }
    const { values } = parseArgs({ args, strict: false, allowPositionals: true, options: {
        'stream-dispatch': { type: 'boolean' }, 'coordinator-wait-ms': { type: 'string' },
        'aftermath-concurrency': { type: 'string' }, 'scan-quote-timeout-ms': { type: 'string' }
    } })
    const wait = values['coordinator-wait-ms']
    const coordinatorWaitMs = coordinatorWait(wait === undefined ? undefined : Number(wait))
    const { aftermathConcurrency } = streamLimits(values)
    const limiter = createPriorityLimiter({ serviceLimits: { aftermath: aftermathConcurrency } })
    const streamRouter = streamCoordinator(profiles.length, { waitMs: coordinatorWaitMs, limiter })
    const stop = mode === 'live' && !args.includes('--preflight')
        ? startAssetWatchdog(dirname(ledgerFor(profiles[0]))) : undefined
    const results = await supervise(profiles, async corridor => {
        try {
            const delay = startupDelayMs(profiles.indexOf(corridor))
            if (delay) await sleep(delay)
            const result = await runCli(args, { corridor, streamRouter, limiter, returnSuiToCex: true })
            if (result.state === 'stopped') return true
            if (result.state === 'preflight_ok') {
                console.log(JSON.stringify({ event: 'watch_preflight', corridor: corridor.id, ...result }))
                return true
            }
            const reason = 'reason' in result && result.reason && /^[a-z_]+$/.test(result.reason) ? result.reason : result.state
            console.error(JSON.stringify({ event: 'corridor_paused', corridor: corridor.id, reason }))
        } catch (error) {
            const message = redactErrorMessage(error)
            const reason = /^[a-z_]+$/.test(message) ? message : 'invalid_arguments_or_preflight_failed'
            console.error(JSON.stringify({ event: 'corridor_paused', corridor: corridor.id, reason }))
        }
        return false
    }).finally(stop)
    streamRouter.stop()
    const passed = results.filter(result => result.status === 'fulfilled' && result.value).length
    if (!passed || (args.includes('--preflight') && passed < results.length)) process.exitCode = 2
}
if (process.argv[1] && import.meta.url === pathToFileURL(realpathSync(process.argv[1])).href) {
    for (const event of ['unhandledRejection', 'uncaughtException'] as const)
        process.on(event, (error: unknown) => {
            console.error(JSON.stringify({ event, reason: redactErrorMessage(error) }))
            process.exit(1)
        })
    try { await main() }
    catch (error) {
        console.error(JSON.stringify({ event: 'watch_rejected', reason: redactErrorMessage(error) }))
        process.exitCode = 1
    }
}
