import { spawnSync } from 'node:child_process'
import { readFileSync } from 'node:fs'

function invocationSha() {
    const root = new URL('../../', import.meta.url)
    const valid = (value?: string) => value && /^[a-f0-9]{7,40}$/i.test(value.trim()) ? value.trim() : undefined
    const env = valid(process.env.RELEASE_SHA)
    if (env) return env
    try {
        const release = valid(readFileSync(new URL('RELEASE_SHA', root), 'utf8'))
        if (release) return release
    } catch { /* Local checkout without a release marker. */ }
    return valid(spawnSync('git', ['rev-parse', 'HEAD'], { cwd: root, encoding: 'utf8' }).stdout) ?? 'unknown'
}

export function cliInvoked(command: string) {
    const sensitive = /key|secret|passphrase|password|token|mnemonic|private|seed|proxy|suipriv|sk-|[a-f0-9]{64}|:\/\/[^/]*@|(?:\w+\s+){11}/i
    let hideNext = false
    const args = process.argv.slice(2).map(arg => {
        const hide = hideNext || sensitive.test(arg)
        hideNext = arg.startsWith('-') && !arg.includes('=') && sensitive.test(arg)
        return hide ? '[REDACTED]' : arg
    })
    process.stderr.write(JSON.stringify({ event: 'cli_invoked', command, args, sha: invocationSha() }) + '\n')
}

if (import.meta.main) cliInvoked('deploy')
