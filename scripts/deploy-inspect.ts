import { execFileSync } from 'node:child_process'
import { readFileSync, realpathSync } from 'node:fs'
import { stripTypeScriptTypes } from 'node:module'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { corridors } from '../src/core/corridors.ts'
import { expectedScanned } from '../src/ops/deployStage.ts'
import { corridorsOf } from '../src/ops/deployHost.ts'

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const read = (f: string) => readFileSync(join(root, f), 'utf8')

// Flatten the read-only modules into one script so the VPS can run it from stdin without writing anything.
function inline(entry: string) {
    const seen = new Set<string>(), builtins = new Map<string, Set<string>>()
    const walk = (file: string): string => {
        if (seen.has(file)) return ''
        seen.add(file)
        if (file === join(root, 'src/core/corridors.ts'))
            return 'const corridors = ' + JSON.stringify(corridors.map(({ id, baseline, expectedScanned }) => ({ id, baseline, expectedScanned }))) + '\n'
        const deps: string[] = []
        const js = stripTypeScriptTypes(readFileSync(file, 'utf8'))
        const body = js.replace(/^import\s*\{([^}]*)\}\s*from\s*['"]([^'"]+)['"];?/gm, (_, names: string, spec: string) => {
            const list = names.split(',').map(n => n.trim()).filter(Boolean)
            if (spec.startsWith('.')) { deps.push(walk(resolve(dirname(file), spec))); return '' }
            const set = builtins.get(spec) ?? new Set<string>()
            for (const n of list) set.add(n)
            builtins.set(spec, set)
            return ''
        })
        if (/^\s*import\b/m.test(body)) throw Error('cannot_inline:' + file)
        return deps.join('') + body.replace(/^export\s+/gm, '') + '\n'
    }
    const body = walk(entry)
    return [...builtins].map(([m, s]) => 'import { ' + [...s].join(', ') + " } from '" + m + "'\n").join('') + body
}

if (process.argv[1] && import.meta.url === pathToFileURL(realpathSync(process.argv[1])).href) {
    const git = (...a: string[]) => execFileSync('git', ['-C', root, 'rev-parse', ...a], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'inherit'] }).trim()
    const c = { ref: git('--short=7', 'HEAD'), sha: git('HEAD'), corridors: corridorsOf(root),
        scanned: expectedScanned,
        lock: read('package-lock.json') }
    process.stdout.write(inline(join(root, 'src/ops/deployInspect.ts')) +
        'console.log(JSON.stringify(inspect(' + JSON.stringify(c) + ', process.env, systemIo), null, 2))\n')
}
