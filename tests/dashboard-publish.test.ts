import test from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync, spawnSync } from 'node:child_process'
import { appendFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'

test('dashboard publish recovers from a lost acknowledgement, preserves concurrent pushes and isolates old locks', t => {
    const home = mkdtempSync(join(tmpdir(), 'publish-'))
    t.after(() => rmSync(home, { recursive: true, force: true }))
    const remote = join(home, 'remote.git'), pages = join(home, 'pages'), key = join(home, 'dummy')
    const env = { PATH: home + ':' + process.env.PATH, HOME: home, DASHBOARD_REPO: remote, DASHBOARD_DIR: pages,
        APP_DIR: resolve('.'), LEDGER_DIR: join(home, 'ledger'), DASHBOARD_SSH_KEY: key, GIT_CONFIG_NOSYSTEM: '1' }
    const git = (...args: string[]) => execFileSync('/usr/bin/git', args, { encoding: 'utf8', env, cwd: home }).trim()
    const head = () => git('--git-dir', remote, 'rev-parse', 'main')
    git('init', '-q', '--bare', '-b', 'main', remote)
    git('init', '-q', '-b', 'main', pages)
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
    const run = (MODE: string) => spawnSync('bash', [resolve('scripts/publish-dashboard.sh')],
        { env: { ...env, MODE }, cwd: home, encoding: 'utf8', timeout: 20000 })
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
    const recover = run('normal')
    assert.equal(recover.status, 0, recover.stderr)
    assert.equal(existsSync(pending), false)
    assert.equal(JSON.parse(git('--git-dir', remote, 'show', 'main:status.json')).operations.inFlightCount, 1)
    assert.equal(git('--git-dir', remote, 'rev-list', '--count', 'main'), '1')
    assert.deepEqual(git('--git-dir', remote, 'ls-tree', '--name-only', 'main').split('\n'), ['.nojekyll', 'index.html', 'status.json'])
    assert.equal(readFileSync(join(home, 'events'), 'utf8'), 'fetched\npushed\nfetched\nfetched\nfetched\npushed\nfetched\npushed\n')
    assert.equal(readFileSync(join(pages, '.git', 'index.lock'), 'utf8'), 'abandoned')
    const history = join(pages, '.delivery.json')
    const plan = JSON.parse(readFileSync(history, 'utf8'))
    writeFileSync(history, JSON.stringify({ ...plan, times: Array(8).fill(Date.now()) }))
    const published = head()
    appendFileSync(file, JSON.stringify({ state: 'settled', at: Date.now(), tradeId: 'sample', dryRun: false, usd: 3, path: 1 }) + '\n')
    const deferred = run('offline')
    assert.equal(deferred.status, 0, deferred.stderr)
    assert.match(deferred.stdout, /dashboard_deferred/)
    assert.equal(head(), published)
    writeFileSync(history, JSON.stringify({ ...plan, times: [] }))
    assert.equal(run('normal').status, 0)
    assert.equal(JSON.parse(git('--git-dir', remote, 'show', 'main:status.json')).operations.settledCount, 1)
})
