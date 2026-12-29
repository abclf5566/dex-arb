import { realpathSync } from 'node:fs'
import { pathToFileURL } from 'node:url'
import { corridors, ledgerFor, supervise, type Corridor } from '../src/core/corridors.ts'
import { primary } from '../src/adapters/index.ts'
import { policyFor } from '../src/cex/registry.ts'
import { hasCredentials } from '../src/cex/ccxtFactory.ts'
import { coordinator } from '../src/execution/kucoin-sui/coordinator.ts'
import { runCli } from './exec-kucoin-sui.ts'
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
    const preview = mode !== 'live'
    if (selector === '--venue=all') {
        const active: Corridor[] = [], skipped: { corridor: string; reason: string }[] = []
        for (const c of all) {
            const implicit = mode === 'implicit'
            if (policyFor(c.exchange).requiresCredentials && (implicit || !hasCredentials(c.exchange, env, preview ? 'FEE' : 'API'))) {
                const reason = implicit ? 'explicit_dry_run_required' : c.exchange + (preview ? '_fee_credentials_missing' : '_credentials_missing')
                skipped.push({ corridor: c.id, reason })
                continue
            }
            active.push(c)
        }
        return { profiles: active, skipped }
    }
    const profiles = selector ? all.filter(c => c.exchange === selector.slice(8)) : [primary]
    return { profiles, skipped: [] as { corridor: string; reason: string }[] }
}

async function main() {
    const argv = process.argv.slice(2)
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
        const {startFeeReader,feeReaderEnabled}=await import('../src/cex/feeReader.ts')
        const proxy=args.find(a=>a.startsWith('--proxy='))?.slice(8)??(args.includes('--proxy')?args[args.indexOf('--proxy')+1]:undefined)
        startFeeReader(profiles.map(p=>p.exchange),proxy)
        for(const {exchange} of profiles) {
            const { preview, requiresCredentials } = policyFor(exchange)
            const account = feeReaderEnabled(exchange)
            if (requiresCredentials && !account) throw Error(exchange + '_fee_credentials_missing')
            console.log(JSON.stringify({event:'fee_sources',exchange,trade:account?'account':preview.trade,
                withdrawal:account && preview.withdrawal!=='public'?'account':preview.withdrawal}))
        }
    }
    const router=profiles.length>1 ? coordinator(profiles.length) : undefined
    if ((router || profiles.some(c=>policyFor(c.exchange).atomicDeposit)) && !args.includes('--atomic-deposit-ptb'))
        args.push('--atomic-deposit-ptb')
    const results = await supervise(profiles, async corridor => {
        try {
            const result = await runCli(args, { corridor, router })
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
    })
    const passed = results.filter(result => result.status === 'fulfilled' && result.value).length
    if (!passed || (args.includes('--preflight') && passed < results.length)) process.exitCode = 2
}
if (process.argv[1] && import.meta.url === pathToFileURL(realpathSync(process.argv[1])).href) {
    try { await main() }
    catch (error) {
        console.error(JSON.stringify({ event: 'watch_rejected', reason: redactErrorMessage(error) }))
        process.exitCode = 1
    }
}
