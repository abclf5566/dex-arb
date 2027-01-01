import test from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { appendFileSync, closeSync, openSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'

test('dashboard publish recovers from a lost acknowledgement, preserves concurrent pushes and isolates old locks', t => {
    const home = mkdtempSync(join(tmpdir(), 'publish-'))
    t.after(() => rmSync(home, { recursive: true, force: true }))
    const remote = join(home, 'remote.git'), pages = join(home, 'pages'), key = join(home, 'dummy')
    const env = { PATH: home + ':' + process.env.PATH, HOME: home, DASHBOARD_REPO: remote, DASHBOARD_DIR: pages,
        APP_DIR: resolve('.'), LEDGER_DIR: join(home, 'ledger'), DASHBOARD_SSH_KEY: key, GIT_CONFIG_NOSYSTEM: '1' }
    // File-backed output also works in sandboxes that restrict socket pairs.
    const runLocal = (cmd: string, args: string[], MODE = '') => {
        const output = [join(home, 'stdout'), join(home, 'stderr')]
        const [out, err] = output.map(file => openSync(file, 'w'))
        try {
            const result = spawnSync(cmd, args, { env: { ...env, MODE }, cwd: home, stdio: ['ignore', out, err], timeout: 20000 })
            if (result.error) throw result.error
            return { status: result.status, stdout: readFileSync(output[0], 'utf8'), stderr: readFileSync(output[1], 'utf8') }
        } finally {
            closeSync(out)
            closeSync(err)
        }
    }
    const git = (...args: string[]) => {
        const result = runLocal('/usr/bin/git', args)
        assert.equal(result.status, 0, result.stderr)
        return result.stdout.trim()
    }
    const head = () => git('--git-dir', remote, 'rev-parse', 'main')
    git('init', '-q', '--bare', '-b', 'main', remote)
    git('init', '-q', '-b', 'main', pages)
    git('-C', pages, 'remote', 'add', 'origin', remote)
    const tracking = () => git('-C', pages, 'rev-parse', 'origin/main')
    mkdirSync(env.LEDGER_DIR)
    writeFileSync(key, '')
    writeFileSync(join(pages, 'extra'), 'must stay local')
    git('-C', pages, 'add', 'extra')
    writeFileSync(join(pages, '.git', 'index.lock'), 'abandoned')
    writeFileSync(join(home, 'git'), [
        '#!/bin/bash',
        'if [[ "$1" = fetch ]]; then echo fetched >> "$HOME/events"; [[ "$MODE" != offline ]] || exit 27; fi',
        'if [[ "$1" = push ]]; then',
        '  echo pushed >> "$HOME/events"',
        '  if [[ "$MODE" = lost ]]; then /usr/bin/git "$@" || exit 12; exit 124; fi',
        '  if [[ "$MODE" = race ]]; then',
        '    touch "$LEDGER_DIR/dashboard.pending"',
        '    rival=$(/usr/bin/git commit-tree "$(/usr/bin/git rev-parse origin/main^{tree})" -m rival)',
        '    /usr/bin/git push -q --force origin "$rival:refs/heads/main" || exit 13',
        '  fi',
        'fi',
        'exec /usr/bin/git "$@"',
    ].join('\n'), { mode: 0o755 })
    const run = (mode: string) => runLocal('bash', [resolve('scripts/publish-dashboard.sh')], mode)
    const pending = join(env.LEDGER_DIR, 'dashboard.pending')
    writeFileSync(pending, '')
    const lost = run('lost')
    assert.equal(lost.status, 124, lost.stderr)
    assert.equal(existsSync(pending), false)
    assert.equal(existsSync(join(pages, '.published')), false)
    const accepted = head()
    assert.equal(run('offline').status, 27)
    assert.equal(head(), accepted)
    const retry = run('normal')
    assert.equal(retry.status, 0, retry.stderr)
    assert.equal(head(), accepted, 'the identical accepted tree only needs acknowledgement')
    assert.match(retry.stdout, /dashboard_tracking_adopted/)
    assert.equal(tracking(), accepted)
    assert.ok(existsSync(join(pages, '.published')))
    const unchanged = run('offline')
    assert.equal(unchanged.status, 0, unchanged.stderr)
    assert.match(unchanged.stdout, /dashboard_unchanged/)
    const file = join(env.LEDGER_DIR, 'kucoin-sui-exec.jsonl')
    writeFileSync(file, JSON.stringify({ state: 'planned', at: Date.now(), tradeId: 'sample', dryRun: false, usd: 3, path: 1 }) + '\n')
    writeFileSync(pending, '')
    const race = run('race')
    assert.notEqual(race.status, 0)
    assert.equal(existsSync(pending), true, 'events arriving during a push survive')
    assert.equal(existsSync(join(pages, '.published')), false)
    assert.equal(git('--git-dir', remote, 'log', '-1', '--format=%s', 'main'), 'rival')
    const rival = head()
    const refusal = run('normal')
    assert.equal(refusal.status, 1)
    assert.ok(refusal.stderr.includes('dashboard_remote_unknown ' + rival))
    assert.equal(head(), rival)
    assert.equal(tracking(), accepted)
    appendFileSync(join(pages, '.published-commits'), rival + '\n')
    const recover = run('normal')
    assert.match(recover.stdout, /dashboard_tracking_adopted/)
    assert.equal(tracking(), head())
    assert.equal(recover.status, 0, recover.stderr)
    assert.equal(existsSync(pending), false)
    assert.equal(JSON.parse(git('--git-dir', remote, 'show', 'main:status.json')).operations.inFlightCount, 1)
    assert.equal(git('--git-dir', remote, 'rev-list', '--count', 'main'), '1')
    assert.deepEqual(git('--git-dir', remote, 'ls-tree', '--name-only', 'main').split('\n'), ['.nojekyll', 'index.html', 'status.json'])
    assert.equal(readFileSync(join(home, 'events'), 'utf8'), 'fetched\npushed\nfetched\nfetched\nfetched\npushed\nfetched\nfetched\npushed\n')
    assert.equal(readFileSync(join(pages, '.git', 'index.lock'), 'utf8'), 'abandoned')
    // Introduce the workflow through a trusted external commit, leaving the publisher's working tree untouched.
    const seed = join(home, 'seed')
    git('clone', '-q', remote, seed)
    const workflow = '.github/workflows/pages.yml'
    mkdirSync(join(seed, '.github/workflows'), { recursive: true })
    const content = readFileSync('deploy/dashboard-pages.yml', 'utf8')
    writeFileSync(join(seed, workflow), content)
    git('-C', seed, 'add', workflow)
    git('-C', seed, '-c', 'user.name=test', '-c', 'user.email=test@localhost', 'commit', '-qm', 'pages')
    git('-C', seed, 'push', '-q', 'origin', 'main')
    appendFileSync(join(pages, '.published-commits'), head() + '\n')
    const github = git('--git-dir', remote, 'rev-parse', 'main:.github')
    for (let i = 0; i < 11; i++) {
        const tradeId = i ? 'sample-' + i : 'sample'
        appendFileSync(file, JSON.stringify({ state: 'settled', at: Date.now(), tradeId, dryRun: false, usd: 3, path: 1 }) + '\n')
        const published = run('normal')
        assert.equal(published.status, 0, published.stderr)
        assert.match(published.stdout, /dashboard_published/)
        assert.equal(git('--git-dir', remote, 'rev-parse', 'main:.github'), github)
        assert.equal(JSON.parse(git('--git-dir', remote, 'show', 'main:status.json')).operations.settledCount, i + 1)
    }
    const finalHead = head()
    rmSync(join(pages, '.published'))
    assert.match(run('normal').stdout, /dashboard_unchanged/)
    assert.equal(head(), finalHead)
    assert.equal(tracking(), head())
    assert.equal(git('-C', pages, 'ls-files'), 'extra')
    git('-C', pages, 'update-ref', 'refs/heads/main', accepted)
    git('-C', pages, 'push', '-q', '--force-with-lease', 'origin', 'main')
    assert.equal(head(), accepted)
})

test('rollback refresh only fetches tracking when configured and tolerates failure', async t => {
    const { refreshDashboardTracking } = await import('../src/ops/deployRemote.ts')
    const shared = mkdtempSync(join(tmpdir(), "rollback's files-"))
    t.after(() => rmSync(shared, { recursive: true, force: true }))
    const pages = join(shared, 'dashboard-pages')
    mkdirSync(join(pages, '.git'), { recursive: true })
    writeFileSync(join(shared, 'dashboard_deploy_key'), '')
    const config = join(shared, 'dashboard.env')
    const calls: string[][] = [], logs: string[] = []
    const io = {
        log: (message: string) => { logs.push(message) },
        run: (cmd: string, args: string[]) => { calls.push([cmd, ...args]); return { status: calls.length - 1, out: '' } }
    }
    writeFileSync(config, '# DASHBOARD_REPO=ignored\nDASHBOARD_REPO=""\n')
    refreshDashboardTracking(shared, io)
    assert.equal(calls.length, 0)
    writeFileSync(config, 'DASHBOARD_REPO=pages\n')
    refreshDashboardTracking(shared, io)
    const fallback = join(shared, '.env')
    writeFileSync(fallback, 'DASHBOARD_REPO = "pages" # fallback\n')
    writeFileSync(config, 'DASHBOARD_REPO=""\n')
    refreshDashboardTracking(shared, io)
    rmSync(config)
    refreshDashboardTracking(shared, io)
    assert.equal(calls.length, 3)
    assert.deepEqual(calls[1], calls[0])
    assert.deepEqual(calls[2], calls[0])
    const ssh = calls[0].find(arg => arg.startsWith('GIT_SSH_COMMAND='))
    assert.ok(ssh)
    const key = join(shared.replace("rollback's", "rollback'\\''s"), 'dashboard_deploy_key')
    assert.ok(ssh.includes(" -i '" + key + "'"))
    assert.doesNotMatch(ssh, /\$/)
    assert.ok(!calls[0].some(arg => arg.startsWith('DASHBOARD_SSH_KEY=')))
    assert.deepEqual(calls[0].slice(-7), ['git', '-C', pages, 'fetch', '--no-tags', 'origin', '+refs/heads/main:refs/remotes/origin/main'])
    assert.equal(logs[0], 'dashboard_legacy_tracking_refreshed')
    assert.match(logs[1], /WARNING/)
    assert.match(logs[2], /WARNING/)
})

test('publisher has no hourly quota or delivery plan', () => {
    for (const path of ['scripts/publish-dashboard.sh', 'scripts/export-dashboard.ts', 'src/dashboard/events.ts']) {
        assert.doesNotMatch(readFileSync(path, 'utf8'), /dashboard_deferred|publicationPlan|--publication|\.delivery\.json/)
    }
})
