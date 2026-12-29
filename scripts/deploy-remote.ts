import { systemIo } from '../src/ops/deployHost.ts'
import { remoteDeploy } from '../src/ops/deployRemote.ts'

const [mode, ref, bundle] = process.argv.slice(2)
try { remoteDeploy(mode, ref === '-' ? '' : ref, bundle, process.env, systemIo) }
catch (error) {
    console.error(error instanceof Error ? error.message : String(error))
    process.exitCode = 1
}
