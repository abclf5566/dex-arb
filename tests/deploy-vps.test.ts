import { runLocal } from './runLocal.ts'
import { withTempDir } from './tempDir.ts'
import test, {type TestContext} from 'node:test'
import assert from 'node:assert/strict'
import {createRequire} from 'node:module'
import {execFileSync} from 'node:child_process'
import {
    lstatSync, chmodSync, renameSync, existsSync, mkdirSync, readlinkSync, realpathSync,
    symlinkSync, readFileSync, rmSync, statSync, writeFileSync
} from 'node:fs'
import {dirname, join, resolve} from 'node:path'
import {systemIo, type Io} from '../src/ops/deployHost.ts'
import {sharedModules} from '../src/ops/deployPlan.ts'
import {inspect} from '../src/ops/deployInspect.ts'
import {remoteDeploy} from '../src/ops/deployRemote.ts'

test('executor rejects invalid flags through current and direct paths',t=>{
    const cwd=withTempDir('executor-', t)
    const current=join(cwd,'current')
    symlinkSync(resolve('.'),current,'dir')
    for(const root of [current,resolve('.')]){
        const script=join(root,'scripts/exec-kucoin-sui.ts')
        const result=runLocal(process.execPath,[script,'--bogus-flag'],{cwd,env:{PATH:process.env.PATH,HOME:cwd}})
        assert.equal(result.status,1,script+' '+result.stderr)
        assert.match(result.stdout,/"state":"aborted"/,result.stderr)
    }
})

function repo(t:TestContext, initializeGit=true) {
    const cwd=realpathSync(withTempDir('deploy-', t))
    const options={cwd,stdio:['ignore','pipe','pipe'] as ['ignore','pipe','pipe'],encoding:'utf8' as const,
        env:{PATH:cwd+':'+dirname(process.execPath)+':/usr/bin:/bin',HOME:cwd,GIT_CONFIG_NOSYSTEM:'1',IDLE_TIMEOUT_SEC:'0',VERIFY_TIMEOUT_SEC:'0',EXPECTED_SCANNED:'x-sui=5'}}
    const git=(...args:string[])=>execFileSync('/usr/bin/git',args,options).trim()
    const put=(file:string,body:string)=>{mkdirSync(dirname(join(cwd,file)),{recursive:true});writeFileSync(join(cwd,file),body,{mode:0o755})}
    const log=(file:string)=>existsSync(join(cwd,file))?readFileSync(join(cwd,file),'utf8'):''
    if(initializeGit){
        git('init','-q','-b','master')
        for (const [case0, case1] of [['user.email', 'test@example.invalid'], ['user.name', 'test']] as const) git('config',case0,case1)
        git('remote','add','origin',cwd)
        put('tracked','v1')
        git('add','tracked')
        for (const [case0, case1, case2] of [['commit', '-qm', 'first'], ['update-ref', 'refs/remotes/origin/master', 'HEAD']] as const) git(case0,case1,case2)
    }
    put('git','#!/bin/sh\n[ "$1" != archive ] || echo archive >> calls\nexec /usr/bin/git "$@"')
    put('ssh','#!/bin/sh\nprintf "%s\\n" "$@" >> calls\ncat >/dev/null\n/bin/sh -n -c "$2"')
    put('npm','#!/bin/sh\necho "$*" >> "$HOME/checks"\n[ ! -e "$HOME/fail" ] || exit 1\n[ "$2" != rollout ] || echo {} > "$6"')
    const run=(...args:string[])=>runLocal(resolve('scripts/deploy-vps.sh'),args,options)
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

test('local dry run checks origin/master, prints the plan and never contacts the VPS',t=>{
    const {git,put,run,log}=repo(t)
    const sha=git('rev-parse','HEAD')
    const r=run(sha,'--dry-run-local')
    assert.equal(r.status,0,r.stderr)
    for(const step of ['git archive --format=tar.gz '+sha,'grok-arb-2gb','/opt/dex-arb/releases/',
        '/opt/dex-arb/shared/config/{wallets.json,rules.json,bot.config.json}','/opt/dex-arb/current','npm ci --omit=dev','watch_tick','rollback',
        'scan_deferred_active_trade','REPLAY_HISTORY.json'])
        assert.ok(r.stdout.includes(step),step)
    assert.equal(log('calls'),'')
    put('tracked','changed')
    git('commit','-qam','second')
    assert.match(run(sha,'--dry-run-local').stderr,/Check out the target/)
    git('checkout','-q',sha)
    assert.match(run('--dry-run-local').stderr,/not origin\/master/)
})

for(const mode of ['status','rollback']) test(mode+' uses the Tokyo host through the mock',t=>{
    const {run,log}=repo(t)
    const result=run('--'+mode)
    assert.equal(result.status,0,result.stderr)
    const calls=log('calls')
    assert.match(calls,/^grok-arb-2gb\n/)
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

function remote(t:TestContext, initializeGit=true){
    const fixture=repo(t,initializeGit)
    const {cwd,options,put}=fixture
    const root=join(cwd,'app')
    Object.assign(options.env,{VPS_APP_ROOT:root})
    put('ssh','#!/bin/bash\nexec /bin/bash -c "$2"')
    const shared=join(root,'shared')
    for(const dir of ['config','ledger','ledger/rollout']) mkdirSync(join(shared,dir),{recursive:true})
    // The fixture corridor stands for a corridor that finished the rollout.
    writeFileSync(join(shared,'ledger/rollout/x-sui.json'),JSON.stringify({stage:'loop'}))
    for(const file of [wallet,rules,bot,'.env']) writeFileSync(join(shared,file),'fixture',{mode:0o600})
    const old=join(root,'releases/aaaaaaa'), current=join(root,'current')
    put('app/releases/aaaaaaa/config/corridors/x-sui.json','{}')
    symlinkSync(old,current)
    return {...fixture,root,shared,old,current}
}

test('status tolerates missing shared files and empty journal',t=>{
    const {shared,put,run}=remote(t)
    rmSync(join(shared,'.env'))
    for (const [case0, case1] of [['systemctl', '#!/bin/sh\nexit 0'], ['journalctl', '#!/bin/sh\nexit 1']] as const) put(case0,case1)
    assert.equal(run('--status').status,0)
})

test('the shipped helper rolls back through the shell when no heartbeat arrives',t=>{
    const {root,put,log,run,old,current}=remote(t)
    for (const [case0, case1] of [['app/releases/bbbbbbb/config/corridors/x-sui.json', '{}'], ['sudo', '#!/bin/sh\n[ "$1" = systemctl ] || exit 1\nexec "$@"']] as const) put(case0,case1)
    put('systemctl','#!/bin/sh\ncase "$1" in\n restart) readlink "$HOME/app/current" >> "$HOME/restarts" ;;\n show) echo InvocationID=inv; echo MainPID=0 ;;\nesac')
    put('journalctl','#!/bin/sh\necho "$*" >> "$HOME/queries"\ncase "$*" in *--since*) cat "$HOME/recent";; esac')
    put('recent',JSON.stringify({event:'watch_tick',corridor:'x-sui',timestamp:Date.now(),activeSlots:0}))
    const r=run('--rollback','bbbbbbb')
    assert.equal(r.status,1,r.stderr)
    assert.match(r.stderr,/automatic rollback/)
    assert.equal(readlinkSync(current),old)
    assert.equal(log('restarts'),root+'/releases/bbbbbbb\n'+old+'\n')
    assert.equal(readlinkSync(join(root,'previous')),join(root,'releases/bbbbbbb'))
    assert.match(log('queries'),/_SYSTEMD_INVOCATION_ID=inv/)
})

const sha='c'.repeat(40)
function host(t:TestContext){
    const f=remote(t,false)
    const {cwd,put,root,old,current}=f
    const bundle=join(cwd,'bundle')
    mkdirSync(bundle)
    for(const file of ['config/chains.json','config/roadmap.json','config/corridors/x-sui.json',executor,'package-lock.json']) put('src-tree/'+file,'{}')
    put('src-tree/config/retained-releases.json','["aaaaaaa","ccccccc"]')
    for (const [case0, case1] of [['src-tree/package.json', 'new'], ['app/releases/aaaaaaa/package.json', 'old']] as const) put(case0,JSON.stringify({description:case1,dependencies:{a:'1'}}))
    put('app/releases/aaaaaaa/package-lock.json','{}')
    mkdirSync(join(old,'node_modules'))
    const tree=join(cwd,'src-tree')
    execFileSync('tar',['-czf',join(bundle,'release.tgz'),'-C',tree,'.'],{stdio:'ignore'})
    writeFileSync(join(bundle,'manifest.sha256'),execFileSync('bash',['-c','find . -type f -print0 | xargs -0 sha256sum'],{cwd:tree,stdio:['ignore','pipe','pipe']}))
    writeFileSync(join(bundle,'sha'),sha+'\n')
    writeFileSync(join(bundle,'CHECK_PROOF.json'),JSON.stringify({sha,passed:true}))
    writeFileSync(join(bundle,'expected-scanned.json'),JSON.stringify({'x-sui':5}))
    const state={pid:100,running:old,now:1_000_000,calls:[] as string[],logs:[] as string[],recent:'',dashboard:'success',active:'active',
        healthy:(_dir:string)=>true, published:(_dir:string):string|undefined=>undefined}
    const io:Io={
        run:(cmd,args,dir)=>{
            if(['tar','sha256sum','ln','mv'].includes(cmd)) return systemIo.run(cmd,args,dir)
            state.calls.push([cmd,...args].join(' '))
            if(cmd==='npm') mkdirSync(join(dir!,'node_modules'))
            if(args[1]==='restart'){state.active='active';state.pid++;state.running=readlinkSync(current)}
            if(cmd==='systemctl') return {status:0,out:'MainPID='+state.pid+'\nActiveState='+state.active+'\nNRestarts=0\nInvocationID=i'+state.pid+'\nResult='+state.dashboard+'\n'}
            if(cmd==='journalctl'){
                if(args.includes('-u')) return {status:0,out:state.recent||JSON.stringify({event:'watch_tick',corridor:'x-sui',timestamp:state.now,activeSlots:0})}
                const tick=JSON.stringify({event:'watch_tick',corridor:'x-sui',mode:'live',ready:state.healthy(state.running),scanned:5})
                return {status:0,out:[tick,tick,tick].join('\n')}
            }
            if(cmd==='curl') return {status:0,out:JSON.stringify({commit:state.published(state.running)??state.running.slice(-7)})}
            return {status:0,out:''}
        },
        cwdOf:()=>state.running, sleep:ms=>{state.now+=ms}, now:()=>state.now, log:l=>{state.logs.push(l)},
    }
    const deploy=(env:Record<string,string>={})=>remoteDeploy('deploy','ccccccc',bundle,{VPS_APP_ROOT:root,...env},io)
    return {...f,bundle,state,io,deploy,target:join(root,'releases/ccccccc')}
}

test('prepare leaves activation to deploy and both reuse the prepared release',t=>{
    const {root,old,current,target,shared,bundle,state,io,deploy}=host(t)
    const prepare=()=>remoteDeploy('prepare','ccccccc',bundle,{VPS_APP_ROOT:root},io)
    writeFileSync(join(bundle,'REPLAY_HISTORY.json'),JSON.stringify({sha}))
    prepare()
    for(const file of [wallet,rules,executor,'ledger','.env'])
        assert.equal(readlinkSync(join(target,file)),join(shared,file===executor?bot:file))
    assert.equal(readlinkSync(join(target,'node_modules')),sharedModules(shared,'{}'))
    assert.equal(readFileSync(join(target,'RELEASE_SHA'),'utf8').trim(),sha)
    for(const file of ['REPLAY_HISTORY.json','CHECK_PROOF.json'])
        assert.deepEqual(readFileSync(join(target,file)),readFileSync(join(bundle,file)))
    const marker=join(target,'marker')
    writeFileSync(marker,'keep')
    prepare()
    assert.equal(state.logs.at(-1),'Prepared release '+target)
    assert.equal(readlinkSync(current),old)
    assert.ok(!existsSync(join(root,'previous')))
    assert.ok(!state.calls.some(c=>/systemctl|journalctl|curl/.test(c)))
    deploy()
    assert.equal(readlinkSync(current),target)
    assert.ok(existsSync(marker))
    assert.equal(state.logs.filter(l=>l==='Reusing existing release '+target).length,2)
    prepare()
    assert.deepEqual(state.logs.slice(-2),['Reusing existing release '+target,'Prepared release '+target])
})

test('deploy validates shared inputs and switches atomically',t=>{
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
    assert.ok(state.logs.includes('Retained releases: 2'))
    assert.equal(readlinkSync(join(root,'previous')),old)
    assert.ok(lstatSync(join(target,'config/chains.json')).isFile())
    assert.ok(state.calls.includes('npm ci --omit=dev --no-audit --no-fund'))
    assert.ok(!state.calls.some(c=>c.includes('enable')))
    assert.ok(state.calls.includes('sudo systemctl start dex-arb-dashboard.service'))
    const calls=state.calls.length
    deploy()
    assert.equal(readlinkSync(current),target)
    assert.equal(readlinkSync(join(root,'previous')),old)
    assert.equal(state.calls.length,calls)
});

test('deploy reuses a matching inactive release and rejects a different or missing SHA',t=>{
    const {root,current,old,target,shared,deploy}=host(t)
    deploy()
    rmSync(current); symlinkSync(old,current)
    writeFileSync(join(target,'marker'),'keep')
    writeFileSync(join(shared,'ledger/x-sui-exec.jsonl'),JSON.stringify({tradeId:'t1',state:'sui_swap_submitted',dryRun:false})+'\n')
    assert.throws(()=>deploy(),/Not idle/)
    assert.equal(readFileSync(join(target,'marker'),'utf8'),'keep')
    rmSync(join(shared,'ledger/x-sui-exec.jsonl'))
    deploy()
    assert.equal(readlinkSync(current),target)
    assert.equal(readFileSync(join(target,'marker'),'utf8'),'keep')
    rmSync(current); symlinkSync(old,current)
    writeFileSync(join(target,'RELEASE_SHA'),'d'.repeat(40)+'\n')
    assert.throws(()=>deploy(),/different or missing RELEASE_SHA/)
    assert.equal(readlinkSync(current),old)
    rmSync(join(target,'RELEASE_SHA'))
    assert.throws(()=>deploy(),/different or missing RELEASE_SHA/)
    assert.equal(readFileSync(join(target,'marker'),'utf8'),'keep')
    assert.equal(readlinkSync(join(root,'previous')),old)
});
test('deploy rejects a symlink at the release directory',t=>{
    const {old,current,target,deploy}=host(t)
    symlinkSync(old,target)
    assert.throws(()=>deploy(),/different or missing RELEASE_SHA/)
    assert.equal(readlinkSync(current),old)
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

test('a missing or foreign check proof aborts before staging',t=>{
    const {bundle,deploy,target}=host(t)
    writeFileSync(join(bundle,'CHECK_PROOF.json'),JSON.stringify({sha:'d'.repeat(40),passed:true}))
    assert.throws(()=>deploy(),/invalid_check_proof/)
    rmSync(join(bundle,'CHECK_PROOF.json'))
    assert.throws(()=>deploy(),/invalid_check_proof/)
    assert.ok(!existsSync(target))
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

test('failed verification rolls back, re-verifies and leaves previous on the failed release',t=>{
    const {root,old,current,target,state,deploy}=host(t)
    const older=join(root,'releases/9999999')
    mkdirSync(older)
    symlinkSync(older,join(root,'previous'))
    state.healthy=dir=>dir!==target
    assert.throws(()=>deploy(),/automatic rollback/)
    assert.equal(readlinkSync(current),old)
    assert.equal(state.running,old)
    assert.equal(readlinkSync(join(root,'previous')),target)
    assert.ok(state.logs.includes('Rollback verified'))
})

test('a failed dashboard run also rolls back',t=>{
    const {old,current,state,deploy}=host(t)
    state.dashboard='exit-code'
    assert.throws(()=>deploy(),/automatic rollback/)
    assert.equal(readlinkSync(current),old)
    assert.ok(state.logs.some(l=>l.includes('Rollback verification FAILED: dashboard_failed')))
})

test('a stale public dashboard commit only warns after a short wait',t=>{
    const a=host(t)
    let polls=0
    a.state.published=dir=>++polls<3?'aaaaaaa':dir.slice(-7)
    a.deploy()
    assert.equal(polls,3)
    assert.ok(!a.state.logs.some(l=>l.includes('WARNING')))
    const b=host(t)
    b.state.published=()=>'aaaaaaa'
    b.deploy()
    assert.equal(b.state.now,1_120_000)
    assert.ok(b.state.logs.includes('WARNING public dashboard not confirmed: dashboard_commit:aaaaaaa'))
    assert.equal(readlinkSync(b.current),b.target)
})

function deployed(t:TestContext){
    const f=host(t)
    f.deploy()
    writeFileSync(join(f.shared,'ledger/x-sui-exec.jsonl'),JSON.stringify({tradeId:'t1',state:'sui_swap_submitted',dryRun:false})+'\n')
    const rollback=(env:Record<string,string>={})=>remoteDeploy('rollback','',f.bundle,{VPS_APP_ROOT:f.root,...env},f.io)
    return {...f,rollback}
}

test('rollback proceeds at once when the service is down or silent',t=>{
    for(const down of ['failed','inactive','silent']){
        const f=deployed(t)
        if(down==='silent') f.state.recent='Started'
        else f.state.active=down
        f.rollback()
        assert.equal(f.state.now,1_000_000)
        assert.equal(readlinkSync(f.current),f.old)
        assert.ok(f.state.logs.some(l=>l.includes('WARNING')&&l.includes('t1')))
    }
})

test('rollback of an active service with an open trade waits or needs --force',t=>{
    const f=deployed(t)
    assert.throws(()=>f.rollback(),/Not idle.*t1.*--force/)
    assert.equal(f.state.now,1_300_000)
    assert.equal(readlinkSync(f.current),f.target)
    f.rollback({ROLLBACK_FORCE:'1'})
    assert.equal(readlinkSync(f.current),f.old)
    assert.match(f.run('--force').stderr,/Invalid arguments/)
    f.put('ssh','#!/bin/sh\ncat >/dev/null\necho "$2" >> "$HOME/calls"')
    assert.equal(f.run('--rollback','--force').status,0)
    assert.match(f.log('calls'),/ROLLBACK_FORCE=1/)
})

test('manual rollback swaps current and previous',t=>{
    const {root,old,current,target,bundle,io,deploy}=host(t)
    deploy()
    remoteDeploy('rollback','',bundle,{VPS_APP_ROOT:root},io)
    assert.equal(readlinkSync(current),old)
    assert.equal(readlinkSync(join(root,'previous')),target)
})

test('missing ticks block deployment',t=>{
    const {state,deploy}=host(t)
    state.recent='Started'
    assert.throws(()=>deploy({IDLE_TIMEOUT_SEC:'0'}),/no_recent_tick:x-sui/)
    state.recent=[{event:'scan_deferred_active_trade',corridor:'x-sui',timestamp:state.now-100_000},
        {event:'watch_tick',corridor:'x-sui',timestamp:state.now,activeSlots:0}].map(e=>JSON.stringify(e)).join('\n')
    assert.throws(()=>deploy({IDLE_TIMEOUT_SEC:'0'}),/deferred_scan:x-sui/)
})

test('inspection reports live state without changing anything',t=>{
    const {root,old,state,io}=host(t)
    const r=inspect({ref:'ccccccc',sha,corridors:['x-sui'],scanned:{'x-sui':6},lock:'{}'},{VPS_APP_ROOT:root},io)
    assert.equal(r.current,old)
    assert.equal(r.nodeModules,'npm ci --omit=dev')
    assert.deepEqual(r.idle,{ok:true,blockers:[],optional:[]})
    assert.deepEqual(r.liveHealth,{pid:100,problems:['ticks:x-sui:0'],fatal:false,corridors:['x-sui: required (stage=loop)'],optional:[]})
    assert.deepEqual(r.dashboard,{result:'success',published:'ok'})
    assert.ok(state.calls.every(c=>/^(systemctl show|journalctl|curl) /.test(c)),state.calls.join('\n'))
})

test('remote dry run streams the inspector over SSH and takes no lock',t=>{
    const {root,old,put,run}=remote(t)
    for (const [case0, case1] of [['systemctl', '#!/bin/sh\n[ "$1" = show ] || exit 9\necho MainPID=0; echo Result=success'], ['journalctl', '#!/bin/sh\nexit 0']] as const) put(case0,case1)
    put('curl','#!/bin/sh\necho \'{"commit":"aaaaaaa"}\'')
    const r=run('--dry-run')
    assert.equal(r.status,0,r.stderr)
    assert.match(r.stdout,/CHECK_PROOF.json/)
    const report=JSON.parse(r.stdout.slice(r.stdout.indexOf('{\n')))
    assert.equal(report.current,old)
    assert.deepEqual(report.idle,{ok:false,blockers:['no_recent_tick:x-sui'],optional:[]})
    assert.ok(!existsSync(join(root,'.deploy.lock')))
})

test('idle and dry-run ignore an optional corridor that never ticks',t=>{
    const {root,old,shared,state,io}=host(t)
    mkdirSync(join(old,'config/corridors'),{recursive:true})
    writeFileSync(join(old,'config/corridors/bitget-sui.json'),'{}')
    const candidate={ref:'ccccccc',sha,corridors:['x-sui','bitget-sui'],scanned:{'x-sui':5,'bitget-sui':6},
        lock:'{}'}
    const r=inspect(candidate,{VPS_APP_ROOT:root},io)
    const idle=r.idle as {ok:boolean,blockers:string[],optional:string[]}
    assert.equal(idle.ok,true)
    assert.deepEqual(idle.blockers,[])
    assert.ok(idle.optional.some(s=>s.startsWith('bitget-sui: optional')))
    assert.ok(!JSON.stringify(r.liveHealth).includes('ticks:bitget-sui'))
    assert.ok(shared)
    assert.ok(state)
})

test('dry-run treats a corridor absent from the live release as optional',t=>{
    const {root,io}=host(t)
    const candidate={ref:'ccccccc',sha,corridors:['x-sui','bitget-sui'],scanned:{'x-sui':5,'bitget-sui':6},
        lock:'{}'}
    const r=inspect(candidate,{VPS_APP_ROOT:root},io)
    const health=r.liveHealth as {problems:string[],optional:string[]}
    assert.ok(!health.problems.some(p=>p.includes('bitget-sui')),JSON.stringify(health))
    assert.ok(health.optional.some(s=>s.includes('bitget-sui')&&s.includes('status=absent')),JSON.stringify(health))
})

test('rollback to a release without bitget is verified even when expected-scanned lists bitget',t=>{
    const {bundle,target,old,current,state,deploy}=host(t)
    writeFileSync(join(bundle,'expected-scanned.json'),JSON.stringify({'x-sui':5,'bitget-sui':6}))
    state.healthy=dir=>dir!==target
    assert.throws(()=>deploy(),/automatic rollback/)
    assert.equal(readlinkSync(current),old)
    assert.ok(state.logs.includes('Rollback verified'),state.logs.join('\n'))
    assert.ok(!state.logs.some(l=>l.includes('Rollback verification FAILED')))
})

test('reusing a release refreshes the check proof and accepts locally installed dependencies',t=>{
    const {target,bundle,deploy,old}=host(t)
    deploy()
    const fresh=JSON.stringify({sha,passed:true,at:12345})
    writeFileSync(join(bundle,'CHECK_PROOF.json'),fresh)
    writeFileSync(join(old,'node_modules','dependency'),'installed')
    deploy()
    assert.equal(readFileSync(join(target,'CHECK_PROOF.json'),'utf8'),fresh)
    rmSync(join(target,'node_modules'))
    mkdirSync(join(target,'node_modules'))
    writeFileSync(join(target,'CHECK_PROOF.json'),'old')
    deploy()
    assert.equal(readFileSync(join(target,'CHECK_PROOF.json'),'utf8'),fresh)
})

test('reusing a release rejects changed or missing files and invalid manifests without changing proof',t=>{
    const {target,bundle,current,deploy}=host(t)
    for(const active of [true,false]){
        if(!existsSync(target))deploy()
        if(!active){rmSync(current)}
        const proof=readFileSync(join(target,'CHECK_PROOF.json'),'utf8')
        writeFileSync(join(bundle,'CHECK_PROOF.json'),JSON.stringify({sha,passed:true,at:999}))
        const file=join(target,'package.json'), original=readFileSync(file)
        const reject=(pattern:RegExp)=>{
            assert.throws(()=>deploy(),pattern)
            assert.equal(readFileSync(join(target,'CHECK_PROOF.json'),'utf8'),proof)
            if(active)assert.equal(readlinkSync(current),target)
            else assert.equal(existsSync(current),false)
        }
        writeFileSync(file,'corrupted')
        reject(/checksum mismatch: package.json/)
        rmSync(file)
        reject(/checksum mismatch: package.json/)
        symlinkSync(join(dirname(bundle),'src-tree','package.json'),file)
        reject(/checksum mismatch: package.json/)
        rmSync(file);writeFileSync(file,original)
        const manifestPath=join(bundle,'manifest.sha256'), good=readFileSync(manifestPath)
        writeFileSync(manifestPath,'')
        reject(/Missing release manifest/)
        rmSync(manifestPath)
        reject(/Missing release manifest/)
        writeFileSync(manifestPath,good)
        writeFileSync(join(bundle,'CHECK_PROOF.json'),proof)
    }
})

test('reusing a release rejects every incorrect shared or dependency symlink',t=>{
    const {target,bundle,shared,root,cwd,deploy}=host(t)
    deploy()
    const proof=readFileSync(join(target,'CHECK_PROOF.json'),'utf8')
    writeFileSync(join(bundle,'CHECK_PROOF.json'),JSON.stringify({sha,passed:true,at:999}))
    mkdirSync(join(cwd,'wrong'))
    for(const name of ['.env',executor,wallet,rules,'ledger','node_modules']){
        const path=join(target,name), original=readlinkSync(path)
        rmSync(path)
        if(name!==executor&&name!=='node_modules') assert.throws(()=>deploy(),e=>e instanceof Error&&e.message.includes(name))
        symlinkSync(join(cwd,'wrong'),path)
        assert.throws(()=>deploy(),e=>e instanceof Error&&e.message.includes(name))
        rmSync(path)
        writeFileSync(path,'not a link')
        assert.throws(()=>deploy(),e=>e instanceof Error&&e.message.includes(name))
        rmSync(path)
        symlinkSync(original,path)
        assert.equal(readFileSync(join(target,'CHECK_PROOF.json'),'utf8'),proof)
    }
    const modules=join(target,'node_modules'), original=readlinkSync(modules)
    const incompatible=join(root,'releases','ddddddd')
    mkdirSync(join(incompatible,'node_modules'),{recursive:true})
    for (const [case0, case1] of [['package.json', '{}'], ['package-lock.json', '{"different":true}']] as const) writeFileSync(join(incompatible,case0),case1)
    rmSync(modules);symlinkSync(join(incompatible,'node_modules'),modules)
    deploy()
    assert.equal(readlinkSync(modules),original)
    rmSync(modules);symlinkSync(join(root,'releases','eeeeeee','node_modules'),modules)
    deploy()
    assert.equal(readlinkSync(modules),original)
    rmSync(modules);symlinkSync(original,modules)
    assert.equal(readFileSync(join(shared,'.env'),'utf8'),'fixture')
    deploy()
    assert.equal(readFileSync(join(target,'CHECK_PROOF.json'),'utf8'),readFileSync(join(bundle,'CHECK_PROOF.json'),'utf8'))
})

test('active reuse restores the bot link and history and migrates legacy dependencies once',t=>{
    const {target,shared,old,bundle,deploy,state}=host(t)
    const history=JSON.stringify({sha,corridors:{}})
    writeFileSync(join(bundle,'REPLAY_HISTORY.json'),history)
    deploy()
    for(const name of [executor,'node_modules','REPLAY_HISTORY.json']) rmSync(join(target,name))
    symlinkSync(join(old,'node_modules'),join(target,'node_modules'))
    deploy()
    assert.equal(readFileSync(join(target,'REPLAY_HISTORY.json'),'utf8'),history)
    assert.equal(readlinkSync(join(target,executor)),join(shared,bot))
    assert.equal(readlinkSync(join(target,'node_modules')),sharedModules(shared,'{}'))
    assert.ok(lstatSync(join(old,'node_modules')).isDirectory())
    assert.equal(state.calls.filter(c=>c.startsWith('npm ci')).length,1)
})

test('failed npm ci leaves no published cache and the next deploy retries',t=>{
    const {deploy,io,shared}=host(t)
    const run=io.run
    io.run=(cmd,args,cwd)=>{
        const result=run(cmd,args,cwd)
        return cmd==='npm'?{status:1,out:'failed'}:result
    }
    assert.throws(()=>deploy(),/npm ci failed/)
    assert.ok(!existsSync(sharedModules(shared,'{}')))
    io.run=run
    deploy()
    assert.ok(lstatSync(sharedModules(shared,'{}')).isDirectory())
})

test('a package under the hashed path resolves hoisted dependencies by realpath',t=>{
    const {target,deploy}=host(t)
    deploy()
    const modules=join(target,'node_modules')
    for(const name of ['parent','child']) mkdirSync(join(modules,name))
    for (const [case0, case1] of [['parent/index.js', "module.exports=require('child')"], ['child/index.js', "module.exports=42"]] as const) writeFileSync(join(modules,case0),case1)
    assert.equal(createRequire(join(target,'entry.cjs'))('parent'),42)
})

test('the local deploy bundle includes replay history for the archived SHA',t=>{
    const {git,put,run,log}=repo(t)
    put('config/corridors/x-sui.json','{"id":"x-sui"}')
    git('add','config')
    git('commit','-qm','profile')
    const commit=git('rev-parse','HEAD')
    put('tracked','v2')
    git('commit','-qam','new release')
    for(const flag of ['--dry-run','--dry-run-local','--rollback','--status'])
        assert.match(run('--prepare-only',flag).stderr,/Invalid arguments/)
    put('ssh','#!/bin/sh\necho "$2" > "$HOME/command"\ntar -xOf - ./REPLAY_HISTORY.json > "$HOME/history"')
    for(const mode of ['deploy','prepare']){
        const result=mode==='deploy'?run():run('--prepare-only',git('rev-parse','HEAD'))
        assert.equal(result.status,0,result.stderr)
        assert.ok(log('command').includes('deploy-remote.ts '+mode+' '+git('rev-parse','--short=7','HEAD')))
        const history=JSON.parse(log('history'))
        assert.equal(history.sha,git('rev-parse','HEAD'))
        const [entry]=history.corridors['x-sui']
        assert.equal(entry.commit,commit)
        assert.deepEqual(entry.changed,['tracked'])
    }
})
