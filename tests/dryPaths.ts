import {mkdtempSync,writeFileSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {DEFAULT_KUCOIN_SUI_EXEC_CONFIG as defaults} from '../src/execution/kucoin-sui/riskGuard.ts'

export function dryPaths(){
    const dir=mkdtempSync(tmpdir()+'/dry-')
    function fixture(name:string, fields = {}){
        const dest=dir+'/'+name+'.json'
        writeFileSync(dest,JSON.stringify({mode:'dry_run',liveTradingEnabled:false,maxAutoExecuteUsdt:20,...fields}))
        return dest
    }
    const wallet={walletId:'sui-test-01',publicAddress:defaults.whitelistedSuiAddress,enabled:true,chain:'sui'}
    return {wallets:fixture('wallets',{wallets:[wallet],approvedExternalAddresses:[]}),executor:fixture('executor'),rules:fixture('rules')}
}
