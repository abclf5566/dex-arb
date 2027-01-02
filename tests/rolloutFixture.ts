import type { TestContext } from 'node:test'
import { tmpdir } from 'node:os'
import { relative, isAbsolute, sep } from 'node:path'
import { primary } from '../src/adapters/index.ts'
import { advance } from '../src/core/rollout.ts'
import { DEFAULT_KUCOIN_SUI_EXEC_CONFIG as defaults } from '../src/execution/corridor/riskGuard.ts'

// Valid only inside an isolated test directory. Never create an acceptance file in a checkout.
export function isolatedRollout(t:TestContext, profile=primary) {
    const dir=relative(tmpdir(),process.cwd())
    if (isAbsolute(dir) || !/^(?:watch|upgrade)-[a-zA-Z0-9]+$/.test(dir) || dir.includes(sep)) throw Error('test_directory_required')
    const key=profile.exchange.toUpperCase()+'_API_KEY'
    const old=process.env[key]
    process.env[key]='fixture-only'
    t.after(()=>{
        if (old===undefined) delete process.env[key]
        else process.env[key]=old
    })
    const owner=defaults.whitelistedSuiAddress
    advance(profile,'checks',{passed:true})
    const gate=profile.exchange==='gate'
    advance(profile,'contract',{[profile.capabilities.addressProof]:true,balances:true,lot:'0.01',tick:'0.01',
        miss:{status:400,code:gate?'ORDER_NOT_FOUND':'400100'}},owner)
    advance(profile,'loop',{ids:['test-a','test-b']},owner)
}
