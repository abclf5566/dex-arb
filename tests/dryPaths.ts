import {mkdtempSync,readFileSync,writeFileSync} from 'node:fs'
import {tmpdir} from 'node:os'
export function dryPaths(){
    const dir=mkdtempSync(tmpdir()+'/dry-')
    function copy(file:string){
        const dest=dir+'/'+file.split('/').at(-1)
        const data=JSON.parse(readFileSync(file,'utf8'))
        writeFileSync(dest,JSON.stringify({...data,mode:'dry_run',liveTradingEnabled:false}))
        return dest
    }
    return {wallets:copy('config/wallets.json'),executor:copy('src/bots/executor/bot.config.json'),rules:copy('config/rules.json')}
}
