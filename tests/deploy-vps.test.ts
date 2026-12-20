import test, {type TestContext} from 'node:test'
import assert from 'node:assert/strict'
import {execFileSync, spawnSync} from 'node:child_process'
import {existsSync, mkdirSync, readlinkSync, symlinkSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync} from 'node:fs'
import {join,resolve} from 'node:path'
import {tmpdir} from 'node:os'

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
        '/opt/dex-arb/shared/{config,ledger,.env}','/opt/dex-arb/current','npm ci --omit=dev','watch_tick','rollback'])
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
    assert.equal(log('checks'),'')
})

test('physical hook and Tokyo watch service',()=>{
    const hook='.githooks/pre-commit'
    assert.ok(statSync(hook).mode & 0o111)
    assert.match(readFileSync(hook,'utf8'),/^npm run check$/m)
    const unit=readFileSync('deploy/dex-arb-watch.service','utf8')
    for(const field of ['Restart=always','RestartSec=5','/opt/dex-arb/current','/opt/dex-arb/shared/.env',
        'KUCOIN_PROXY=direct','--proxy direct','--watch']) assert.ok(unit.includes(field))
    assert.doesNotMatch(unit,/socks5h:|--ledger/)
})

test('missing heartbeat restores current and restarts the previous release',t=>{
    const {cwd,options,put,log,run}=repo(t)
    const root=join(cwd,'app')
    Object.assign(options.env,{VPS_APP_ROOT:root})
    for(const sha of ['aaaaaaa','bbbbbbb']){
        mkdirSync(join(root,'releases',sha,'deploy'),{recursive:true})
        put('app/releases/'+sha+'/deploy/dex-arb-watch.service','test unit')
    }
    const old=join(root,'releases/aaaaaaa')
    symlinkSync(old,join(root,'current'))
    put('dex-arb-watch.service','test unit')
    put('ssh',String.raw`#!/bin/bash
set -eu
cmd=${'$'}{2//\/etc\/systemd\/system/$HOME}
exec /bin/bash -c "$cmd"`)
    put('sudo','#!/bin/sh\n[ "$1" = systemctl ] || exit 1\nexec "$@"')
    put('systemctl',`#!/bin/sh
case "$1" in
    restart) readlink "$HOME/app/current" >> "$HOME/restarts" ;;
    show) echo new-invocation ;;
esac`)
    put('journalctl','#!/bin/sh\necho "$*" >> "$HOME/queries"')
    const r=run('--rollback','bbbbbbb')
    assert.equal(r.status,1,r.stderr)
    assert.match(r.stderr,/automatic rollback/)
    assert.equal(readlinkSync(join(root,'current')),old)
    assert.equal(log('restarts'),root+'/releases/bbbbbbb\n'+old+'\n')
    assert.match(log('queries'),/_SYSTEMD_INVOCATION_ID=new-invocation/)
})
