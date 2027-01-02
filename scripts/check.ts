import { docsSyncChangedFiles, srcBaseLines } from './maintenance-gates.ts'
import { execFileSync, spawnSync } from 'node:child_process'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

function run(cmd: string, args: string[], input?: Buffer) {
    const result = spawnSync(cmd, args, { input, stdio: [input ? 'pipe' : 'inherit', 'inherit', 'inherit'] })
    if (result.error) throw result.error
    if (result.status !== 0) throw Error('check_failed')
}

// The deploy, symlink and permission suites need a POSIX filesystem. Never mount a wallet or .env into Docker.
function linuxCheck() {
    const tmp = mkdtempSync(join(tmpdir(), 'dex-arb-check-'))
    try {
        const env = { ...process.env }
        const git = (...args: string[]) => execFileSync('git', args, { env, maxBuffer: 32 * 1024 * 1024 })
        let tree = git('write-tree').toString().trim()
        if (!process.env.ARB_CHECK_STAGED) {
            env.GIT_INDEX_FILE = join(tmp, 'index')
            git('read-tree', tree)
            git('-c', 'core.safecrlf=false', 'add', '-u', '--', '.')
            git('-c', 'core.safecrlf=false', 'add', '--', 'src/**/*.ts', 'scripts/*.ts', 'tests/*.ts', 'config/corridors/*.json')
            tree = git('write-tree').toString().trim()
        }
        const changed = JSON.stringify(docsSyncChangedFiles())
        const protectedFiles = ['config/rules.json', 'src/bots/executor/bot.config.json']
        if (git('diff', '--name-only', 'HEAD', tree, '--', ...protectedFiles).length) throw Error('protected_config_changed')
        const baseEnv: string[] = []
        try {
            baseEnv.push('-e', 'ARB_SRC_BASE_LINES=' + srcBaseLines().lines)
        } catch {
            // The inner gate reports a missing host baseline.
        }
        const tar = git('-c', 'core.autocrlf=false', 'archive', '--format=tar', tree, '--', '.',
            ':(exclude)ledger', ':(exclude).env*', ':(exclude)config/wallets.json')
        // Git-dependent tests need a HEAD and check-ignore. Build both from the sanitized archive only.
        run('docker', ['run', '--rm', '-i', '-e', 'ARB_CHECK_CHANGED_FILES=' + changed, ...baseEnv, '-w', '/repo/' + tree, 'node:24-bookworm', 'bash', '-ec',
            'tar xf - && git init -qb master && touch .git/arb-sanitized-copy && git add -f -- . && git -c user.name=test -c user.email=test@localhost commit -qm fixture' +
            ' && npm ci --no-audit --no-fund && npm run check'], tar)
    } finally {
        rmSync(tmp, { recursive: true, force: true })
    }
}
if (process.platform === 'win32') linuxCheck()
else {
    run(process.execPath, ['scripts/verify-hard-gates.ts'])
    run(process.execPath, [process.env.npm_execpath!, 'run', 'typecheck'])
    run(process.execPath, [process.env.npm_execpath!, 'test'])
}
