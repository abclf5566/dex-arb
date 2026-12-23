import { corridors, supervise } from '../src/core/corridors.ts'
import { runCli } from './exec-kucoin-sui.ts'
import { redactErrorMessage } from '../src/execution/kucoin-sui/kucoinPrivateClient.ts'

const args = process.argv.slice(2)
if (args.some(arg => /^--(?:watch|ledger|simulate-.*|trade-id)(=|$)/.test(arg))) throw Error('invalid_watch_option')
const results = await supervise(corridors, async corridor => {
    try {
        const result = await runCli(['--watch', ...args], { corridor })
        if (result.state === 'stopped') return true
        console.error(JSON.stringify({ event: 'corridor_paused', corridor: corridor.id, state: result.state }))
    } catch (error) {
        console.error(JSON.stringify({ event: 'corridor_paused', corridor: corridor.id, reason: redactErrorMessage(error) }))
    }
    return false
})
if (!results.some(result => result.status === 'fulfilled' && result.value)) process.exitCode = 2
