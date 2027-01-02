import { execFileSync, spawnSync } from 'node:child_process'
import { existsSync, globSync, readFileSync, readdirSync, statSync } from 'node:fs'
import { join, posix, relative } from 'node:path'
import { MEXC_STAGE2_PENDING } from '../src/cex/mexcApi.ts'
import { lintLedger } from '../src/core/ledger.ts'
import { parseSync, Visitor, type Node } from 'oxc-parser'
import { revisionGate } from './revision-gate.ts'
import { compatMarkers, configKeys, scanProduction } from './defense-gates.ts'
type Sources = Record<string, string>
function loadSources(root = '.'): Sources {
  const files = globSync(['{src,scripts,tests,config,deploy}/**/*'], { cwd: root, withFileTypes: true })
  const out: Sources = {}
  for (const f of files) if (f.isFile() && f.name !== 'wallets.json') {
    const path = join(f.parentPath, f.name)
    out[relative(root, path).replaceAll('\\', '/')] = readFileSync(path, 'utf8')
  }
  return out
}
const strip = (text: string) => text.replace(/^\s*\/\*[\s\S]*?\*\//gm, '').replace(/^\s*\/\/.*$/gm, '')
const resolve = (from: string, spec: string) => posix.join(posix.dirname(from), spec)
function edges(file: string, source: string) {
  const text = strip(source)
  const dependency = /\b(?:import|export)\s+[^;'"]*?\bfrom\s*['"](\.{1,2}\/[^'"]+)['"]/g
  const dynamic = /(?:\bimport\s*\(?\s*|new URL\(\s*)['"](\.{1,2}\/[^'"]+\.ts)['"]/g
  return [...text.matchAll(dependency), ...text.matchAll(dynamic)].map(m => resolve(file, m[1]))
}
export function productionDependencies(sources = loadSources(), root = '.') {
  const { scripts, devDependencies } = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'))
  const pending = new Set(['scripts/export-dashboard.ts']), errors: string[] = []
  for (const [name, command] of Object.entries<string>(scripts))
    if (!['typecheck', 'test', 'verify:gates', 'check'].includes(name)) pending.add(command.split(' ')[1])
  for (const file of pending) {
    const source = sources[file]
    if (source === undefined) continue
    const { staticImports, staticExports, dynamicImports } = parseSync(file, source).module
    const specs = [
      ...staticImports.filter(i => !i.entries.length || i.entries.some(e => !e.isType)).map(i => i.moduleRequest.value),
      ...staticExports.flatMap(e => e.entries.map(x => !x.isType && x.moduleRequest?.value)),
      ...dynamicImports.map(({ moduleRequest: r }) => source.slice(r.start + 1, r.end - 1)),
    ]
    for (const spec of specs) {
      if (!spec) continue
      if (spec === '../cex/${exchange}.ts') {
        for (const path of Object.keys(sources)) if (/^src\/cex\/[^/]+\.ts$/.test(path)) pending.add(path)
      } else if (spec.startsWith('.')) pending.add(resolve(file, spec))
      else for (const pkg of Object.keys(devDependencies))
        if (spec === pkg || spec.startsWith(pkg + '/')) errors.push(file + ' imports devDependency ' + pkg)
    }
  }
  return errors
}
const deferredVenueImports = ['src/execution/corridor/discovery.ts -> src/cex/kucoinMarkets.ts']
const sharedCex = /^src\/cex\/(baseExchange|ccxtFactory|errors|feeManager|orders|precision|rateLimiter|registry|unified)\.ts$/
export function venueImports(sources: Sources, allowed = deferredVenueImports) {
  return Object.entries(sources).flatMap(([f, s]) => !/^src\/(core|execution\/corridor)\//.test(f) ? [] :
    edges(f, s).filter(to => to.startsWith('src/cex/') && !sharedCex.test(to))
      .map(to => f + ' -> ' + to).filter(key => !allowed.includes(key)).map(key => 'venue import ' + key))
}
function scanLines(sources: Sources, test: (f: string, line: string, prev: string) => boolean, message: string) {
  return Object.entries(sources).flatMap(([f, s]) => {
    if (!/^(src|scripts|config|deploy)\//.test(f) || /\.test\.\w+$/.test(f)) return []
    const lines = s.split('\n')
    return lines.flatMap((line, i) => test(f, line, lines[i - 1] ?? '') ? [message + ': ' + f + ':' + (i + 1)] : [])
  })
}
const capsModule = 'src/core/corridors.ts'
const capPatterns = [
  /(?<![\w.])2\.5(?![\w.])/, /\b(?:legUsd|totalUsd)\s*(?::|=(?!=)|[<>]=?)\s*[1-9]/,
  /\b(?:MAX|MIN|DEFAULT)_\w*(?:LOOP|LEG)\w*\s*=\s*[\d.]/, /['"\x60][a-z0-9]+-sui['"\x60]\s*:\s*[{[\d]/,
  /\/tmp\/dex-arb-[\w-]*loop/,
]
export function scatteredCaps(sources: Sources, allowed: string[] = []) {
  return scanLines(sources, (f, line) => f !== capsModule && f !== 'scripts/maintenance-gates.ts' && /^(src|scripts)\//.test(f)
    && !/^\s*\/\//.test(line) && !allowed.includes(f + ':' + line.trim()) && (capPatterns.some(p => p.test(line))
    || /\busd\s*(?:<|>=)\s*1\b/.test(line) && /loopPolicy|closedLoop/i.test(sources[f])), 'cap outside ' + capsModule)
}
const stalePhrases = [/\brevision\s*\d+/i, /第\s*1\s*關(?:\s*Adapter)?\s*就緒/, /雙所/, /兩所都要/, /尚未建立/,
  /ARCHITECTURE\.md/, /sui-ptb-(?:sui|usdc)-base/, /gate-fee-watch/, /scan-kucoin-sui/]
export function staleDocs(docs: Sources) {
  return Object.entries(docs).flatMap(([f, s]) => stalePhrases.filter(p => p.test(s)).map(p => 'stale doc ' + f + ' ' + p))
}
function loadDocs(root: string): Sources {
  const files = ['README.md', 'AGENTS.md', 'config/roadmap.json', ...globSync('docs/*.md', { cwd: root })]
  return Object.fromEntries(files.map(f => [f, readFileSync(join(root, f), 'utf8')]))
}
const runtimeFiles = new Set(['config/wallets.json', 'CHECK_PROOF.json', 'REPLAY_HISTORY.json', 'status.json'])
const repoDirs = ['src', 'scripts', 'tests', 'config', 'deploy', 'dashboard', 'docs', '.githooks']
const fileName = /[\w-]\.(?:[cm]?[jt]sx?|sh|md|jsonc?|ya?ml|html|css|service|timer|path|txt)$/
export function docPaths(root = '.') {
  const findings: string[] = []
  const paths = globSync(['*', ...repoDirs.map(dir => dir + '/**')], { cwd: root })
    .map(path => path.replaceAll('\\', '/'))
  const docs = ['AGENTS.md', ...paths.filter(path => /^docs\/[^/]+\.md$/.test(path))]
  for (const doc of docs) {
    readFileSync(join(root, doc), 'utf8').split('\n').forEach((line, i) => {
      const report = (path: string, problem = 'missing') => findings.push(doc + ':' + (i + 1) + ' ' + problem + ' path ' + path)
      const text = line.replace(/\[[^\]]*\]\(([^)\s]+)\)/g, (_, target: string) => {
        const [path] = target.split(/[?#]/)
        if (path && !/^(?:[\w+.-]+:|\/)/.test(path) && !paths.includes(resolve(doc, path))) report(path)
        return ''
      })
      for (const [token] of text.matchAll(/[\w.$*/<>-]+/g)) {
        const path = token.replace(/\.$/, '').replace(/^\*\*(.+)\*\*$/, '$1')
        if (/[<>*$]/.test(path) || runtimeFiles.has(path) || /^(?:\/|ledger\/|shared\/|\.github\/)/.test(path)) continue
        const relative = path.startsWith('./') || path.startsWith('../')
        if (relative || (path.includes('/') && repoDirs.includes(path.split('/')[0]))) {
          const local = relative ? resolve(doc, path) : posix.normalize(path)
          if (!paths.includes(local.replace(/\/$/, ''))) report(path)
        } else if (fileName.test(path)) {
          const matches = paths.filter(file => file === path || file.endsWith('/' + path))
          if (matches.length !== 1) report(path, matches.length ? 'ambiguous' : 'missing')
        }
      }
    })
  }
  return findings
}
export function lintLedgerDir(dir: string) {
  if (!existsSync(dir)) return []
  return readdirSync(dir).filter(n => n.endsWith('-sui-exec.jsonl'))
    .flatMap(n => lintLedger(readFileSync(join(dir, n), 'utf8'), n.slice(0, -'-exec.jsonl'.length)).map(m => n + ' ' + m))
}
const fullLoss = /(?:^|[=(,:?{]|\breturn)\s*-\s*(?:[\w$]+\.)*(?:usd|tradeUsd|principal)\b/
const negate = /\b0\s*-\s*(?:[\w$]+\.)*usd\b|-1\s*\*\s*(?:[\w$]+\.)*usd\b|\busd\s*\*\s*-1\b/
export function fullLossWrites(sources: Sources) {
  return scanLines(sources, (_, l) => !/^\s*\/\//.test(l) && (fullLoss.test(l) || negate.test(l)), 'full-principal loss write')
}
export function failureOutcomes(sources: Sources) {
  const findings: string[] = []
  function unwrap(n: Node): Node {
    return n.type === 'TSAsExpression' || n.type === 'TSSatisfiesExpression' || n.type === 'ParenthesizedExpression'
      ? unwrap(n.expression) : n
  }
  const literal = (n: Node) => n.type === 'Literal' ? n.value :
    n.type === 'TemplateLiteral' && !n.expressions.length ? n.quasis[0].value.cooked : undefined
  const name = (n: Node) => n.type === 'Identifier' ? n.name : literal(n)
  const failure = (n: Node) => {
    const state = literal(unwrap(n))
    return state === 'aborted' || state === 'manual_reconcile_required'
  }
  for (const [file, source] of Object.entries(sources)) {
    if (!/^src\/.*\.ts$/.test(file) || file === 'src/core/outcome.ts' || !/aborted|manual_reconcile_required/.test(source)) continue
    new Visitor({
      CallExpression(call) {
        if (!call.arguments.length) return
        const callee = unwrap(call.callee)
        const method = name(callee.type === 'MemberExpression' ? callee.property : callee)
        const arg = unwrap(call.arguments[0])
        const direct = method === 'record' && failure(arg)
        const append = method === 'appendTransition' && arg.type === 'ObjectExpression' && arg.properties.some(p =>
          p.type === 'Property' && name(p.key) === 'state' && failure(p.value))
        if (direct || append) findings.push('direct failure outcome: ' + file + ':' + source.slice(0, call.start).split('\n').length)
      }
    }).visit(parseSync(file, source).program)
  }
  return findings
}

export function corridorsRetained(root = '.') {
  const dir = 'config/corridors/'
  const required = new Set(['kucoin', 'gate', 'bybit', 'bitget', 'mexc'].map(id => dir + id + '-sui.json'))
  let staged: Set<string> | undefined
  if (existsSync(join(root, '.git'))) {
    const git = (...args: string[]) => execFileSync('git', args, { cwd: root, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] })
    const has = (ref: string) => spawnSync('git', ['rev-parse', '--verify', '--quiet', ref], { cwd: root, stdio: 'ignore' }).status === 0
    const cached = git('diff', '--cached', '--name-only', '-z')
    if (cached) staged = new Set(git('ls-files', '-z', '--', dir).split('\0'))
    const working = !cached && !process.env.ARB_CHECK_STAGED && git('status', '--porcelain', '-z')
    const base = cached || working ? 'HEAD' : 'HEAD~1'
    if (has(base)) {
      for (const file of git('ls-tree', '--name-only', '-z', base, '--', dir).split('\0'))
        if (file.endsWith('.json')) required.add(file)
    }
  }
  return [...required].filter(file => !statSync(join(root, file), { throwIfNoEntry: false })?.isFile() || staged && !staged.has(file))
    .map(file => 'missing corridor: ' + file)
}
const rawNote = /\/\/ raw-endpoint: \S/
export function ledgerWritePaths(sources = loadSources()) {
  const flag = /--ledger(?:-dir)?(?:=(?!['"]\.)|\s+|['"]\s*,\s*)['"\x60]?([^\s'"\x60,;)\]]+)/g
  const setting = /(?<![-\w])(?:ledger(?:_?(?:path|dir|file))?|defaultLedger)['"]?\s*[:=]\s*['"\x60]([^'"\x60]+)/gi
  const literal = /['"\x60]([^'"\x60\s]*\/[^'"\x60\s]*\.jsonl)['"\x60]/g
  const write = /(?:appendTransition\([^,]+,|(?:appendFile|writeFile)(?:Sync)?\()\s*['"\x60]([^'"\x60]+\.jsonl)['"\x60]/g
  const root = /(?:join|resolve)\(\s*['"\x60]([^'"\x60]+)['"\x60],.*\.jsonl/g
  const env = /\b(?:\w+_)?LEDGER(?:_DIR|_PATH|_FILE)?=([^\s'"]+)/g
  const allowed = /^(?:\.\/)?(?:(?:\/opt\/dex-arb\/)?shared\/)?ledger(?:\/|$)/
  return scanLines(sources, (_, line) => {
    if (/^\s*(?:#|\/\/)/.test(line)) return false
    if (/ledgerFor\b.*=>\s*['"\x60](?!(?:shared\/)?ledger\/)/.test(line)) return true
    if (/\bdefaultLedger\s*(?::\s*string\s*)?=(?!=)\s*(?!\s*['"\x60]ledger\/)/.test(line)) return true
    const paths = [flag, setting, literal, write, root, env].flatMap(re => [...line.matchAll(re)])
    return paths.some(([, p]) => {
      if ((p === 'f' && line.includes('[--ledger f]')) || p === '$LEDGER_DIR') return false
      const path = p.replace(/^\$\{LEDGER_DIR:-(.+)\}$/, '$1')
      return !allowed.test(path) || path.split('/').includes('..')
    })
  }, 'unsafe ledger path')
}
function srcGit(root: string, ...args: string[]) {
  return execFileSync('git', args, { cwd: root, encoding: 'utf8', maxBuffer: 32 * 1024 * 1024,
    stdio: ['ignore', 'pipe', 'ignore'] })
}

function countSrcLines(files: string[], read: (file: string) => string) {
  return files.filter(file => file.endsWith('.ts')).reduce((sum, file) => {
    const s = read(file)
    return sum + (s.match(/\n/g)?.length ?? 0) + (s && !s.endsWith('\n') ? 1 : 0)
  }, 0)
}

export function srcBaseLines(root = '.') {
  const base = srcGit(root, 'merge-base', 'HEAD', 'origin/master').trim()
  const files = srcGit(root, 'ls-tree', '-r', '-z', '--name-only', base, '--', 'src').split('\0')
  return { base, lines: countSrcLines(files, file => srcGit(root, 'show', base + ':' + file)) }
}

export function srcNetLines(root = '.', env: NodeJS.ProcessEnv = process.env): string[] {
  const diskLines = () => countSrcLines(globSync('src/**/*.ts', { cwd: root }).filter(file => statSync(join(root, file)).isFile()),
    file => readFileSync(join(root, file), 'utf8'))
  const compare = (base: number, candidate: number, ref: string) => {
    const net = candidate - base
    return net <= 0 ? [] : [`src net lines: +${net} since ${ref} (base ${base}, candidate ${candidate}); delete at least ${net} src lines in this batch`]
  }
  if (!existsSync(join(root, '.git')) || existsSync(join(root, '.git/arb-sanitized-copy'))) {
    const value = env.ARB_SRC_BASE_LINES
    if (!value || !/^\d+$/.test(value) || !Number.isSafeInteger(Number(value)))
      return ['src net lines: no git metadata and ARB_SRC_BASE_LINES not provided']
    return compare(Number(value), diskLines(), 'host merge-base')
  }
  try {
    const { base, lines } = srcBaseLines(root)
    const staged = env.ARB_CHECK_STAGED || srcGit(root, 'diff', '--cached', '--name-only', '-z')
    const candidate = staged
      ? countSrcLines(srcGit(root, 'ls-files', '-z', '--', 'src').split('\0'), file => srcGit(root, 'show', ':' + file))
      : diskLines()
    return compare(lines, candidate, 'merge-base ' + base.slice(0, 8))
  } catch {
    const shallow = spawnSync('git', ['rev-parse', '--is-shallow-repository'], { cwd: root, encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'] }).stdout?.trim() === 'true'
    return ['src net lines: cannot compare against merge-base HEAD origin/master; run git fetch origin master' +
      (shallow ? ' --unshallow (shallow clone)' : '')]
  }
}

const signAllowed = new Set([
  'src/execution/corridor/suiSwapAdapter.ts', 'src/execution/corridor/engine.ts', 'src/cli/exitPath1Production.ts',
])
export function suiSignerSerialization(sources = loadSources()) {
  return Object.entries(sources).flatMap(([f, s]) => !f.startsWith('src/') || signAllowed.has(f) ? []
    : s.split('\n').flatMap((line, i) =>
      /\.(?:signTransaction|signAndExecute)\s*\(/.test(line) ? ['unserialized signer: ' + f + ':' + (i + 1)] : []))
}
export function maintenanceGates(root = '.'): [string, () => string[]][] {
  const sources = loadSources(root)
  const production = scanProduction(Object.fromEntries(Object.entries(sources).filter(([f]) => /\.(ts|sh)$/.test(f))))
  return [
    ['Adapter revision gate', () => revisionGate(root)],
    ['Corridors retained', () => corridorsRetained(root)],
    ['MEXC Stage 2 confirmation', () => {
      if (!Object.values(MEXC_STAGE2_PENDING).some(Boolean)) return []
      const file = join(root, 'config/corridors/mexc-sui.json')
      if (existsSync(file) && JSON.parse(readFileSync(file, 'utf8'))?.enabled === false) return []
      return ['mexc-sui must set enabled=false while Stage 2 is pending']
    }],
    ['Knip dead code', () => {
      const result = spawnSync(process.execPath, ['node_modules/knip/bin/knip.js'], { cwd: root, encoding: 'utf8' })
      return result.status === 0 ? [] : [result.error?.message || result.stdout + result.stderr || 'Knip failed']
    }],
    ['COMPAT markers', () => compatMarkers(production, JSON.parse(readFileSync(join(root, 'config/retained-releases.json'), 'utf8')))],
    ['Config keys', () => configKeys(production.names, root)],
    ['Sui signer serialization', () => suiSignerSerialization(sources)],
    ['Src net lines', () => srcNetLines(root)],
    ['Production dependencies', () => productionDependencies(sources, root)],
    ['Shared engine venue isolation', () => venueImports(sources)],
    ['Single caps module', () => scatteredCaps(sources)],
    ['No stale docs', () => staleDocs(loadDocs(root))],
    ['Documentation paths', () => docPaths(root)],
    ['No full-principal loss writes', () => fullLossWrites(sources)],
    ['Failure outcomes', () => failureOutcomes(sources)],
    ['Ledger schema', () => lintLedgerDir(join(root, 'ledger'))],
    ['Ledger write paths', () => ledgerWritePaths(sources)],
    ['Credential names from registry', () => scanLines(sources, (f, l) => f !== 'src/cex/registry.ts' &&
      /^(src|scripts)\//.test(f) && /[A-Z]+_API_(?:KEY|SECRET|PASSPHRASE)/.test(l), 'hardcoded credential name')],
    ['Raw endpoint reasons', () => scanLines(sources, (f, l, prev) => /^src\/cex\/[^/]+Api\.ts$/.test(f) &&
      /\bapi\.(?:private|public)[A-Z]/.test(l) && !rawNote.test(l) && !rawNote.test(prev), 'raw endpoint without reason')],
  ]
}
export function docsSyncChangedFiles(root = '.'): string[] {
  const git = (...args: string[]) => execFileSync('git', args, { cwd: root, encoding: 'utf8',
    maxBuffer: 32 * 1024 * 1024, stdio: ['ignore', 'pipe', 'pipe'] })
  const list = (...args: string[]) => git(...args).split('\0').filter(Boolean)
  try {
    if (!existsSync(join(root, '.git'))) {
      const changed = JSON.parse(process.env.ARB_CHECK_CHANGED_FILES ?? '')
      if (!Array.isArray(changed) || changed.some(f => typeof f !== 'string')) throw Error('invalid_changed_files')
      return changed
    }
    const diff = (...args: string[]) => list('diff', '--name-only', '-z', '--no-renames', ...args, '--')
    const staged = diff('--cached')
    if (staged.length || process.env.ARB_CHECK_STAGED) return staged
    const has = (r: string) => spawnSync('git', ['rev-parse', '--verify', '--quiet', r], { cwd: root, stdio: 'ignore' }).status === 0
    const head = has('HEAD'), working = [...(head ? diff('HEAD') : diff()), ...list('ls-files', '--others', '--exclude-standard', '-z')]
    if (working.length || !head) return working
    return has('HEAD~1') ? diff('HEAD~1', 'HEAD') : list('diff-tree', '--root', '--no-commit-id', '--name-only', '-r', '-z', 'HEAD')
  } catch { throw Error('Cannot determine changed files for Docs & Roadmap sync.') }
}
export function docSizeLimits(root = '.') {
  return ['AGENTS.md', ...globSync('docs/*.md', { cwd: root })].flatMap(file => {
    const stat = statSync(join(root, file)), limit = file === 'AGENTS.md' ? 5120 : 8192
    return stat.isFile() && stat.size > limit ? [file + ' is ' + stat.size + ' bytes (limit ' + limit + ' bytes)'] : []
  })
}
export function docsChangeSync(root = '.') {
  try {
    const changed = docsSyncChangedFiles(root)
    if (changed.includes('config/roadmap.json')) return true
    const missing = changed.filter(f => f.startsWith('src/') || f.startsWith('scripts/deploy') && !changed.includes('docs/deploy.md'))
    for (const file of missing) console.error('Change in ' + file + ' requires a matching change in config/roadmap.json' +
      (file.startsWith('src/') ? '' : ' or docs/deploy.md'))
    return !missing.length
  } catch (e) {
    console.error(e instanceof Error ? e.message : 'Cannot determine changed files for Docs & Roadmap sync.')
    return false
  }
}
