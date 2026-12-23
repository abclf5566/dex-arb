import * as fs from 'node:fs'
import { dirname } from 'node:path'
export function acquire(file:string){
    fs.mkdirSync(dirname(file),{recursive:true})
    const create=()=>fs.writeFileSync(file,JSON.stringify({pid:process.pid,startedAt:Date.now()}),{flag:'wx'})
    const busy=()=>Error('watch_daemon_already_running')
    try { create() } catch(error){
        if((error as NodeJS.ErrnoException).code!=='EEXIST') throw error
        const old=fs.statSync(file)
        let pid:number|undefined
        try { pid=JSON.parse(fs.readFileSync(file,'utf8')).pid } catch { /* incomplete lock */ }
        if(pid && Number.isSafeInteger(pid)&&pid>0){
            try { process.kill(pid,0) } catch(e){
                if((e as NodeJS.ErrnoException).code!=='ESRCH') throw busy()
                pid=undefined
            }
            if(pid) throw busy()
        } else if(Date.now()-old.mtimeMs<60000) throw busy()
        if(fs.statSync(file).ino!==old.ino) throw busy()
        fs.unlinkSync(file)
        create()
    }
    const inode=fs.statSync(file).ino
    const owned=()=>fs.statSync(file,{throwIfNoEntry:false})?.ino===inode
    function pulse(){
        if(!owned()) throw Error('lock_lost')
        const time=new Date()
        fs.utimesSync(file,time,time)
    }
    return {pulse,release(){if(owned()) fs.unlinkSync(file)}}
}
export function signals(stop:()=>void){
    process.on('SIGINT',stop).on('SIGTERM',stop)
    return ()=>{process.off('SIGINT',stop).off('SIGTERM',stop)}
}
