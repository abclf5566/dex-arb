import test, {type TestContext} from 'node:test'
import assert from 'node:assert/strict'
import {execFileSync, spawnSync} from 'node:child_process'
import {
    closeSync, openSync, lstatSync, chmodSync, renameSync, existsSync, mkdirSync, readlinkSync,
    symlinkSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync
} from 'node:fs'
import {join,resolve} from 'node:path'
import {tmpdir} from 'node:os'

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
    const cwd=mkdtempSync(join(tmpdir(),'deploy-'))
    t.after(()=>rmSync(cwd,{recursive:true,force:true}))
    const options={cwd,stdio:['ignore','pipe','pipe'] as ['ignore','pipe','pipe'],encoding:'utf8' as const,env:{PATH:cwd+':/usr/bin:/bin',HOME:cwd,GIT_CONFIG_NOSYSTEM:'1',HEARTBEAT_TIMEOUT_SEC:'1'}}
    const git=(...args:string[])=>execFileSync('/usr/bin/git',args,options).trim()
    const put=(file:string,body:string)=>writeFileSync(join(cwd,file),body,{mode:0o755})
    const log=(file:string)=>existsSync(join(cwd,file))?readFileSync(join(cwd,file),'utf8'):''
    git('init','-q')
    git('config','user.email','test@example.invalid')
    git('config','user.name','test')
    put('tracked','v1')
    git('add','tracked')
    git('commit','-qm','first')
    put('git','#!/bin/sh\n[ "$1" != archive ] || echo archive >> calls\nexec /usr/bin/git "$@"')
    put('ssh','#!/bin/sh\nprintf "%s\\n" "$@" >> calls\n/bin/sh -n -c "$2"')
    put('npm','#!/bin/sh\necho "$*" >> "$HOME/checks"\n[ ! -e "$HOME/fail" ]')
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
    assert.equal(log('checks'),'run check\n')
    assert.equal(log('calls'),'')
})

test('dry run checks a detached revision, cleans up and stays offline',t=>{
    const {git,put,run,log}=repo(t)
    const sha=git('rev-parse','HEAD')
    put('tracked','changed')
    git('commit','-qam','second')
    const r=run(sha,'--dry-run')
    assert.equal(r.status,0,r.stderr)
    for(const step of ['git archive --format=tar.gz '+sha,'lightsail-kucoin-tokyo','/opt/dex-arb/releases/',
        '/opt/dex-arb/shared/config/{wallets.json,rules.json,bot.config.json}','/opt/dex-arb/current','npm ci --omit=dev','watch_tick','rollback'])
        assert.ok(r.stdout.includes(step),step)
    assert.equal(log('checks'),'ci\nrun check\n')
    assert.equal(log('calls'),'')
    assert.equal(git('worktree','list').split('\n').length,1)
})

for(const mode of ['status','rollback']) test(mode+' uses the Tokyo host through the mock',t=>{
    const {run,log}=repo(t)
    const result=run('--'+mode)
    assert.equal(result.status,0,result.stderr)
    const calls=log('calls')
    assert.match(calls,/^lightsail-kucoin-tokyo\n/)
    assert.ok(calls.includes("'"+mode+"'"))
    assert.match(calls,mode==='status'?/systemctl status --no-pager/:/systemctl restart/)
    assert.match(calls,/watch_tick/)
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

const wallet=join('config','wallets.json')
const rules=join('config','rules.json')
const bot=join('config','bot.config.json')
const executor=join('src/bots/executor','bot.config.json')

function remote(t:TestContext){
    const fixture=repo(t)
    const {cwd,options,put}=fixture
    const root=join(cwd,'app')
    Object.assign(options.env,{VPS_APP_ROOT:root})
    put('ssh',String.raw`#!/bin/bash
set -eu
cmd=${'$'}{2//\/etc\/systemd\/system/$HOME}
exec /bin/bash -c "$cmd"`)
    const shared=join(root,'shared')
    for(const dir of ['config','ledger']) mkdirSync(join(shared,dir),{recursive:true})
    for(const file of [wallet,rules,bot,'.env']) writeFileSync(join(shared,file),'fixture',{mode:0o600})
    return {...fixture,root,shared}
}

for (const failure of ['missing', 'error-only']) test(failure+' heartbeat restores current and restarts the previous release',t=>{
    const {root,put,log,run}=remote(t)
    for(const sha of ['aaaaaaa','bbbbbbb']){
        mkdirSync(join(root,'releases',sha,'deploy'),{recursive:true})
        put('app/releases/'+sha+'/deploy/dex-arb-watch.service','test unit')
    }
    const old=join(root,'releases/aaaaaaa')
    symlinkSync(old,join(root,'current'))
    put('dex-arb-watch.service','test unit')
    put('sudo','#!/bin/sh\n[ "$1" = systemctl ] || exit 1\nexec "$@"')
    put('systemctl',`#!/bin/sh
echo "$*" >> "$HOME/systemctl-calls"
case "$1" in
    restart) readlink "$HOME/app/current" >> "$HOME/restarts" ;;
    show) echo new-invocation ;;
esac`)
    put('journalctl',`#!/bin/sh
echo "$*" >> "$HOME/queries"
${failure === 'missing' ? '' : 'echo \'{"event":"watch_tick","mode":"live","ready":false}\''}`)
    const r=run('--rollback','bbbbbbb')
    assert.equal(r.status,1,r.stderr)
    assert.match(r.stderr,/automatic rollback/)
    assert.match(log('systemctl-calls'),/^enable dex-arb-watch\.service$/m)
    assert.equal(readlinkSync(join(root,'current')),old)
    assert.equal(log('restarts'),root+'/releases/bbbbbbb\n'+old+'\n')
    assert.match(log('queries'),/_SYSTEMD_INVOCATION_ID=new-invocation/)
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

test('status tolerates missing shared files and empty journal',t=>{
    const {root,shared,put,run}=remote(t)
    mkdirSync(join(root,'releases'))
    rmSync(join(shared,'.env'))
    put('systemctl','#!/bin/sh\nexit 0')
    put('journalctl','#!/bin/sh\nexit 1')
    assert.equal(run('--status').status,0)
})

test('deploy validates shared inputs and preserves versioned config and overrides',t=>{
    const {cwd,root,shared,put,git,log,options}=remote(t)
    for(const dir of ['scripts','config','src/bots/executor','deploy','dex-arb-watch.service.d'])
        mkdirSync(join(cwd,dir),{recursive:true})
    const script='scripts/deploy-vps.sh'
    for(const file of [script,'deploy/dex-arb-watch.service']) put(file,readFileSync(file,'utf8'))
    const run=(...args:string[])=>spawnSync(join(cwd,script),args,options)
    const configs=['config/chains.json','config/roadmap.json']
    for(const file of [...configs,executor,'package.json','package-lock.json']) put(file,JSON.stringify(file))
    git('add','scripts','config','src','deploy','package*.json')
    git('commit','-qm','release')
    put('sudo','#!/bin/sh\nexec "$@"')
    put('systemctl','#!/bin/sh\necho "$*" >> "$HOME/systemctl-calls"\necho invocation')
    put('journalctl',`#!/bin/sh
echo '{"event":"watch_tick"}'`)
    const overrides=['app/shared/watch.env','dex-arb-watch.service.d/override.conf']
    for(const file of overrides) put(file,'custom')
    const current=join(root,'current')
    const old=join(root,'releases/aaaaaaa')
    mkdirSync(old,{recursive:true})
    symlinkSync(old,current)
    function rejected(file:string){
        for(const args of [[],['--rollback','aaaaaaa']]){
            const result=run(...args)
            assert.notEqual(result.status,0)
            assert.ok(result.stderr.includes(join(shared,file)),result.stderr)
            assert.equal(readlinkSync(current),old)
        }
    }
    for(const file of ['.env',wallet,rules,bot,'ledger']){
        const path=join(shared,file)
        renameSync(path,path+'.bak')
        rejected(file)
        if(file===wallet || file==='.env'){
            symlinkSync(path+'.bak',path)
            rejected(file)
            rmSync(path)
            chmodSync(path+'.bak',0o644)
        }
        renameSync(path+'.bak',path)
        if(file===wallet || file==='.env'){
            rejected(file)
            chmodSync(path,0o600)
        }
    }
    const result=run()
    assert.equal(result.status,0,result.stderr)
    assert.match(log('systemctl-calls'),/^enable dex-arb-watch\.service$/m)
    assert.equal(readlinkSync(current),join(root,'releases',git('rev-parse','--short','HEAD')))
    for(const file of configs){
        assert.ok(lstatSync(join(current,file)).isFile())
        assert.equal(readFileSync(join(current,file),'utf8'),JSON.stringify(file))
    }
    for(const file of [wallet,rules,executor,'ledger','.env'])
        assert.equal(readlinkSync(join(current,file)),join(shared,file===executor?bot:file))
    for(const file of overrides) assert.equal(log(file),'custom')
})
