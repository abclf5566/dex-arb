import test, {type TestContext} from 'node:test'
import assert from 'node:assert/strict'
import {execFileSync, spawnSync} from 'node:child_process'
import {
    closeSync, openSync, lstatSync, chmodSync, renameSync, existsSync, mkdirSync, readlinkSync, realpathSync,
    symlinkSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync
} from 'node:fs'
import {dirname, join, resolve} from 'node:path'
import {tmpdir} from 'node:os'
import {remoteDeploy, systemIo, type Io} from '../src/ops/deployRemote.ts'

test('executor rejects invalid flags through current and direct paths',t=>{
    const cwd=mkdtempSync(join(tmpdir(),'executor-'))
    t.after(()=>rmSync(cwd,{recursive:true,force:true}))
    const current=join(cwd,'current')
    symlinkSync(resolve('.'),current,'dir')
    for(const root of [current,resolve('.')]){
        const script=join(root,'scripts/exec-kucoin-sui.ts')
        // Keep stdout readable even in sandboxes where Node cannot identify a child process pipe.
        const output=join(cwd,'stdout')
        const fd=openSync(output,'w')
        try {
            const result=spawnSync(process.execPath,[script,'--bogus-flag'],{
                cwd,stdio:['ignore',fd,'pipe'],encoding:'utf8',env:{PATH:process.env.PATH,HOME:cwd}
            })
            assert.ifError(result.error)
            assert.equal(result.status,1,script+' '+result.stderr)
            assert.match(readFileSync(output,'utf8'),/"state":"aborted"/,result.stderr)
        } finally {
            closeSync(fd)
        }
    }
})

function repo(t:TestContext) {
    const cwd=realpathSync(mkdtempSync(join(tmpdir(),'deploy-')))
    t.after(()=>rmSync(cwd,{recursive:true,force:true}))
    const options={cwd,stdio:['ignore','pipe','pipe'] as ['ignore','pipe','pipe'],encoding:'utf8' as const,
        env:{PATH:cwd+':'+dirname(process.execPath)+':/usr/bin:/bin',HOME:cwd,GIT_CONFIG_NOSYSTEM:'1',IDLE_TIMEOUT_SEC:'0',VERIFY_TIMEOUT_SEC:'0'}}
    const git=(...args:string[])=>execFileSync('/usr/bin/git',args,options).trim()
    const put=(file:string,body:string)=>{mkdirSync(dirname(join(cwd,file)),{recursive:true});writeFileSync(join(cwd,file),body,{mode:0o755})}
    const log=(file:string)=>existsSync(join(cwd,file))?readFileSync(join(cwd,file),'utf8'):''
    git('init','-q','-b','master')
    git('config','user.email','test@example.invalid')
    git('config','user.name','test')
    git('remote','add','origin',cwd)
    put('tracked','v1')
    git('add','tracked')
    git('commit','-qm','first')
    git('update-ref','refs/remotes/origin/master','HEAD')
    put('git','#!/bin/sh\n[ "$1" != archive ] || echo archive >> calls\nexec /usr/bin/git "$@"')
    put('ssh','#!/bin/sh\nprintf "%s\\n" "$@" >> calls\n/bin/sh -n -c "$2"')
    put('npm','#!/bin/sh\necho "$*" >> "$HOME/checks"\n[ ! -e "$HOME/fail" ] || exit 1\n[ "$2" != rollout ] || echo {} > "$6"')
    const run=(...args:string[])=>spawnSync(resolve('scripts/deploy-vps.sh'),args,options)
    return {git,put,log,run,cwd,options}
}

test('tracked changes and failed checks stop before archive or SSH',t=>{
    const {git,put,run,log}=repo(t)
    put('tracked','dirty')
    assert.equal(run().status,1)
    git('add','tracked')
    assert.equal(run().status,1)
    assert.equal(log('checks'),'')
    git('reset','--hard','HEAD')
    put('fail','')
    assert.equal(run().status,1)
    assert.match(log('checks'),/^run rollout -- local-checks --proof /)
    assert.equal(log('calls'),'')
})

test('dry run checks origin/master, prints the plan and never contacts the VPS',t=>{
    const {git,put,run,log}=repo(t)
    const sha=git('rev-parse','HEAD')
    const r=run(sha,'--dry-run')
    assert.equal(r.status,0,r.stderr)
    for(const step of ['git archive --format=tar.gz '+sha,'lightsail-kucoin-tokyo','/opt/dex-arb/releases/',
        '/opt/dex-arb/shared/config/{wallets.json,rules.json,bot.config.json}','/opt/dex-arb/current','npm ci --omit=dev','watch_tick','rollback',
        'scan_deferred_active_trade','devDependencies'])
        assert.ok(r.stdout.includes(step),step)
    assert.equal(log('calls'),'')
    put('tracked','changed')
    git('commit','-qam','second')
    assert.match(run(sha,'--dry-run').stderr,/Check out the target/)
    git('checkout','-q',sha)
    assert.match(run('--dry-run').stderr,/not origin\/master/)
})

for(const mode of ['status','rollback']) test(mode+' uses the Tokyo host through the mock',t=>{
    const {run,log}=repo(t)
    const result=run('--'+mode)
    assert.equal(result.status,0,result.stderr)
    const calls=log('calls')
    assert.match(calls,/^lightsail-kucoin-tokyo\n/)
    assert.match(calls,mode==='status'?/systemctl status --no-pager/:/deploy-remote\.ts rollback - /)
    if(mode==='status') assert.ok(calls.includes('watch_tick -n 1 || true'))
    assert.equal(log('checks'),'')
})

test('physical hook and Tokyo watch service',()=>{
    const hook='.githooks/pre-commit'
    assert.ok(statSync(hook).mode & 0o111)
    assert.match(readFileSync(hook,'utf8'),/^npm run check$/m)
    const unit=readFileSync('deploy/dex-arb-watch.service','utf8')
    for(const field of ['Restart=always','RestartSec=5','/opt/dex-arb/current','/opt/dex-arb/shared/.env',
        'KUCOIN_PROXY=direct','User=ubuntu','Group=ubuntu','StartLimitIntervalSec=300','StartLimitBurst=5',
        'ExecStart=/usr/bin/node /opt/dex-arb/current/scripts/watch.ts $WATCH_ARGS']) assert.ok(unit.includes(field))
    assert.match(unit,/^Environment="WATCH_ARGS=.* --dry-run"$/m)
    assert.ok(unit.indexOf('EnvironmentFile=-/opt/dex-arb/shared/watch.env') >
        unit.indexOf('EnvironmentFile=/opt/dex-arb/shared/.env'))
    assert.doesNotMatch(readFileSync('scripts/deploy-vps.sh','utf8'),/watch\.env|\.service\.d|rm -rf .*?app\/config/)
    assert.doesNotMatch(unit,/socks5h:|--ledger/)
})

test('invalid hosts fail before SSH',t=>{
    const {options,run,log}=repo(t)
    for(const host of ['-oProxyCommand=touch pwned','-proxy','bad;host','a b']){
        Object.assign(options.env,{VPS_SSH_HOST:host})
        const result=run('--status')
        assert.equal(result.status,1)
        assert.match(result.stderr,/VPS_SSH_HOST/)
    }
    assert.equal(log('calls'),'')
})

const wallet=join('config','wallets.json')
const rules=join('config','rules.json')
const bot=join('config','bot.config.json')
const executor=join('src/bots/executor','bot.config.json')

function remote(t:TestContext){
    const fixture=repo(t)
    const {cwd,options,put}=fixture
    const root=join(cwd,'app')
    Object.assign(options.env,{VPS_APP_ROOT:root})
    put('ssh','#!/bin/bash\nexec /bin/bash -c "$2"')
    const shared=join(root,'shared')
    for(const dir of ['config','ledger']) mkdirSync(join(shared,dir),{recursive:true})
    for(const file of [wallet,rules,bot,'.env']) writeFileSync(join(shared,file),'fixture',{mode:0o600})
    const old=join(root,'releases/aaaaaaa'), current=join(root,'current')
    put('app/releases/aaaaaaa/config/corridors/x-sui.json','{}')
    symlinkSync(old,current)
    return {...fixture,root,shared,old,current}
}

test('status tolerates missing shared files and empty journal',t=>{
    const {shared,put,run}=remote(t)
    rmSync(join(shared,'.env'))
    put('systemctl','#!/bin/sh\nexit 0')
    put('journalctl','#!/bin/sh\nexit 1')
    assert.equal(run('--status').status,0)
})

test('the shipped helper rolls back through the shell when no heartbeat arrives',t=>{
    const {root,put,log,run,old,current}=remote(t)
    put('app/releases/bbbbbbb/config/corridors/x-sui.json','{}')
    put('sudo','#!/bin/sh\n[ "$1" = systemctl ] || exit 1\nexec "$@"')
    put('systemctl','#!/bin/sh\ncase "$1" in\n restart) readlink "$HOME/app/current" >> "$HOME/restarts" ;;\n show) echo InvocationID=inv; echo MainPID=0 ;;\nesac')
    put('journalctl','#!/bin/sh\necho "$*" >> "$HOME/queries"')
    const r=run('--rollback','bbbbbbb')
    assert.equal(r.status,1,r.stderr)
    assert.match(r.stderr,/automatic rollback/)
    assert.equal(readlinkSync(current),old)
    assert.equal(log('restarts'),root+'/releases/bbbbbbb\n'+old+'\n')
    assert.match(log('queries'),/_SYSTEMD_INVOCATION_ID=inv/)
})

const sha='c'.repeat(40)
function host(t:TestContext){
    const f=remote(t)
    const {cwd,put,root,old,current}=f
    const bundle=join(cwd,'bundle')
    mkdirSync(bundle)
    for(const file of ['config/chains.json','config/roadmap.json','config/corridors/x-sui.json',executor,'package-lock.json']) put('src-tree/'+file,'{}')
    put('src-tree/package.json',JSON.stringify({description:'new',dependencies:{a:'1'}}))
    put('app/releases/aaaaaaa/package.json',JSON.stringify({description:'old',dependencies:{a:'1'}}))
    put('app/releases/aaaaaaa/package-lock.json','{}')
    mkdirSync(join(old,'node_modules'))
    const tree=join(cwd,'src-tree')
    execFileSync('tar',['-czf',join(bundle,'release.tgz'),'-C',tree,'.'])
    writeFileSync(join(bundle,'manifest.sha256'),execFileSync('sha256sum',['config/chains.json'],{cwd:tree}))
    writeFileSync(join(bundle,'sha'),sha+'\n')
    writeFileSync(join(bundle,'CHECK_PROOF.json'),'{}')
    const state={pid:100,running:old,now:1_000_000,calls:[] as string[],logs:[] as string[],recent:'',dashboard:'success',
        healthy:(_dir:string)=>true}
    const io:Io={
        run:(cmd,args,dir)=>{
            if(['tar','sha256sum','ln','mv'].includes(cmd)) return systemIo.run(cmd,args,dir)
            state.calls.push([cmd,...args].join(' '))
            if(args[1]==='restart'){state.pid++;state.running=readlinkSync(current)}
            if(cmd==='systemctl') return {status:0,out:'MainPID='+state.pid+'\nActiveState=active\nNRestarts=0\nInvocationID=i'+state.pid+'\nResult='+state.dashboard+'\n'}
            if(cmd==='journalctl'){
                if(args.includes('-u')) return {status:0,out:state.recent}
                const tick=JSON.stringify({event:'watch_tick',corridor:'x-sui',mode:'live',ready:state.healthy(state.running),scanned:5})
                return {status:0,out:[tick,tick,tick].join('\n')}
            }
            return {status:0,out:''}
        },
        cwdOf:()=>state.running, sleep:ms=>{state.now+=ms}, now:()=>state.now, log:l=>{state.logs.push(l)},
    }
    const deploy=(env:Record<string,string>={})=>remoteDeploy('deploy','ccccccc',bundle,{VPS_APP_ROOT:root,...env},io)
    return {...f,bundle,state,io,deploy,target:join(root,'releases/ccccccc')}
}

test('deploy validates shared inputs, links six paths and switches atomically',t=>{
    const {shared,old,current,target,root,state,deploy}=host(t)
    for(const file of ['.env',wallet,rules,bot,'ledger']){
        const path=join(shared,file)
        renameSync(path,path+'.bak')
        assert.throws(()=>deploy(),(e:Error)=>e.message.includes(path))
        if(file===wallet||file==='.env'){
            symlinkSync(path+'.bak',path)
            assert.throws(()=>deploy(),/non-symlink/)
            rmSync(path)
            chmodSync(path+'.bak',0o644)
            renameSync(path+'.bak',path)
            assert.throws(()=>deploy(),/mode 600/)
            chmodSync(path,0o600)
        } else renameSync(path+'.bak',path)
    }
    assert.equal(readlinkSync(current),old)
    deploy()
    assert.equal(readlinkSync(current),target)
    assert.equal(readlinkSync(join(root,'previous')),old)
    assert.ok(lstatSync(join(target,'config/chains.json')).isFile())
    for(const file of [wallet,rules,executor,'ledger','.env'])
        assert.equal(readlinkSync(join(target,file)),join(shared,file===executor?bot:file))
    assert.equal(readlinkSync(join(target,'node_modules')),join(old,'node_modules'))
    assert.equal(readFileSync(join(target,'RELEASE_SHA'),'utf8').trim(),sha)
    assert.ok(existsSync(join(target,'CHECK_PROOF.json')))
    assert.ok(!state.calls.some(c=>c.startsWith('npm')||c.includes('enable')))
    assert.ok(state.calls.includes('sudo systemctl start dex-arb-dashboard.service'))
    assert.throws(()=>deploy(),/Release exists/)
})

test('changed lockfile reinstalls modules and a corrupt file aborts',t=>{
    const {old,bundle,state,deploy}=host(t)
    writeFileSync(join(old,'package-lock.json'),'{"v":2}')
    const good=readFileSync(join(bundle,'manifest.sha256'))
    writeFileSync(join(bundle,'manifest.sha256'),'0'.repeat(64)+'  config/chains.json\n')
    assert.throws(()=>deploy(),/sha256sum/)
    writeFileSync(join(bundle,'manifest.sha256'),good)
    deploy()
    assert.ok(state.calls.some(c=>c.startsWith('npm ci --omit=dev')))
})

test('an open trade holds the switch for five minutes, then aborts',t=>{
    const {shared,old,current,target,state,deploy}=host(t)
    writeFileSync(join(shared,'ledger/x-sui-exec.jsonl'),JSON.stringify({tradeId:'t1',state:'sui_swap_submitted',dryRun:false})+'\n')
    assert.throws(()=>deploy(),/Not idle.*t1/)
    assert.equal(state.now,1_300_000)
    assert.equal(readlinkSync(current),old)
    assert.ok(!existsSync(target))
    assert.ok(!state.calls.some(c=>c.includes('restart')))
})

test('failed verification rolls back, re-verifies and restores previous',t=>{
    const {root,old,current,target,state,deploy}=host(t)
    const older=join(root,'releases/9999999')
    mkdirSync(older)
    symlinkSync(older,join(root,'previous'))
    state.healthy=dir=>dir!==target
    assert.throws(()=>deploy(),/automatic rollback/)
    assert.equal(readlinkSync(current),old)
    assert.equal(state.running,old)
    assert.equal(readlinkSync(join(root,'previous')),older)
    assert.ok(state.logs.includes('Rollback verified'))
})

test('a failed dashboard run also rolls back',t=>{
    const {old,current,state,deploy}=host(t)
    state.dashboard='exit-code'
    assert.throws(()=>deploy(),/automatic rollback/)
    assert.equal(readlinkSync(current),old)
    assert.ok(state.logs.some(l=>l.includes('Rollback verification FAILED: dashboard_failed')))
})
