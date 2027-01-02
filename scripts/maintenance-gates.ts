import { execFileSync, spawnSync } from 'node:child_process'
import { existsSync, readFileSync, readdirSync, statSync } from 'node:fs'
import { join, posix } from 'node:path'
import { MEXC_STAGE2_PENDING } from '../src/cex/mexcApi.ts'
import { isTerminal, type LedgerRecord } from '../src/core/ledger.ts'
import { revisionGate } from './revision-gate.ts'
type Sources = Record<string, string>
function loadSources(root = '.'): Sources {
  const out: Sources = {}
  for (const dir of ['src', 'scripts', 'tests']) {
    if (!existsSync(join(root, dir))) continue
    for (const name of readdirSync(join(root, dir), { recursive: true, encoding: 'utf8' })) {
      const file = posix.join(dir, name.replaceAll('\\', '/'))
      if (file.endsWith('.ts')) out[file] = readFileSync(join(root, file), 'utf8')
    }
  }
  return out
}
const strip = (text: string) => text.replace(/^\s*\/\*[\s\S]*?\*\//gm, '').replace(/^\s*\/\/.*$/gm, '')
const resolve = (from: string, spec: string) => posix.join(posix.dirname(from), spec)
const names = (list: string) => list.split(',').map(s => s.trim().replace(/^type\s+/, '')).filter(Boolean)
  .map(s => { const [a, b] = s.split(/\s+as\s+/); return [a, b ?? a] as const })
type Edge = { to: string; used: string[] | '*'; reexport?: readonly (readonly [string, string])[] | '*' }
function edges(file: string, source: string): Edge[] {
  const text = strip(source), out: Edge[] = []
  const dependency =
    /\b(import|export)\s*(?:type\s*)?(\*(?:\s*as\s+\w+)?|\{[^}]*\}|\w+(?:\s*,\s*(?:\{[^}]*\}|\*\s*as\s+\w+))?)\s*from\s*['"](\.{1,2}\/[^'"]+)['"]/g
  for (const m of text.matchAll(dependency)) {
    const [, kind, clause, spec] = m, to = resolve(file, spec)
    const list = /\{([^}]*)\}/.exec(clause)
    const pairs = list ? names(list[1]) : []
    if (kind === 'export') out.push({ to, used: [], reexport: list ? pairs : '*' })
    else out.push({ to, used: clause.includes('*') ? '*' : pairs.map(p => p[0]) })
  }
  for (const m of text.matchAll(/(?:\bimport\s*\(?\s*|new URL\(\s*)['"](\.{1,2}\/[^'"]+\.ts)['"]/g)) out.push({ to: resolve(file, m[1]), used: '*' })
  return out
}
function declaredExports(source: string) {
  const text = strip(source), out = new Set<string>()
  const declaration = /^export\s+(?:declare\s+)?(?:async\s+)?(?:abstract\s+)?(?:const|let|var|function\*?|class|interface|type|enum)\s+([\w$]+)/gm
  for (const m of text.matchAll(declaration)) out.add(m[1])
  for (const m of text.matchAll(/^export\s+(?:type\s*)?\{([^}]*)\}/gm)) for (const [, alias] of names(m[1])) out.add(alias)
  return out
}
const isEntry = (file: string, entries: string[]) => entries.includes(file) || /^(scripts|src\/cli)\/[^/]+\.ts$|^tests\/.+\.test\.ts$/.test(file)
// Dead files are unreachable from entry points; unused exports are never imported by another file.
export function deadCode(sources: Sources, entries: string[] = [], allowed: string[] = []) {
  const graph = new Map(Object.entries(sources).map(([f, s]) => [f, edges(f, s)]))
  const live = new Set<string>()
  const walk = (f: string) => {
    if (live.has(f) || !graph.has(f)) return
    live.add(f)
    for (const e of graph.get(f)!) walk(e.to)
  }
  for (const f of graph.keys()) if (isEntry(f, entries)) walk(f)
  const used = new Set<string>()
  const exported = (f: string, seen = new Set<string>()): string[] => {
    if (seen.has(f) || !graph.has(f)) return []
    seen.add(f)
    return [...declaredExports(sources[f]), ...graph.get(f)!.flatMap(e => e.reexport === '*' ? exported(e.to, seen) : [])]
  }
  const mark = (f: string, name: string, seen = new Set<string>()) => {
    if (seen.has(f) || !graph.has(f)) return
    seen.add(f)
    used.add(f + '#' + name)
    for (const e of graph.get(f)!) {
      if (e.reexport === '*') mark(e.to, name, seen)
      else if (e.reexport) for (const [orig, alias] of e.reexport) if (alias === name) mark(e.to, orig, new Set())
    }
  }
  for (const f of live) for (const e of graph.get(f)!) {
    for (const name of e.used === '*' ? exported(e.to) : e.used) mark(e.to, name)
  }
  const findings: string[] = []
  for (const f of [...graph.keys()].sort()) {
    if (!live.has(f)) { findings.push('dead file ' + f); continue }
    if (f.startsWith('tests/') && isEntry(f, entries)) continue
    for (const name of declaredExports(sources[f])) {
      const key = f + '#' + name
      if (!used.has(key) && !allowed.includes(key) && !allowed.includes(f + '#*')) findings.push('unused export ' + key)
    }
  }
  return findings
}

// verifyWalletCli is an npm script; strategy plugins are loaded dynamically by the strategy gate.
const extraEntries = ['src/execution/sui/verifyWalletCli.ts', 'src/strategies/kucoin-sui-arb/index.ts']
// suiSimulation.ts calls the KuCoin discoverer directly; routing it through the registry is not a pure move.
const deferredVenueImports = ['src/execution/corridor/discovery.ts -> src/cex/kucoinMarkets.ts']
const sharedCex = /^src\/cex\/(baseExchange|ccxtFactory|errors|feeManager|orders|precision|rateLimiter|registry|unified)\.ts$/
// Any src/cex module outside the shared set is venue-specific, so new venues are covered automatically.
export function venueImports(sources: Sources, allowed = deferredVenueImports) {
  const out: string[] = []
  for (const [f, s] of Object.entries(sources)) {
    if (!/^src\/(core|execution\/corridor)\//.test(f)) continue
    for (const { to } of edges(f, s)) {
      const key = f + ' -> ' + to
      if (to.startsWith('src/cex/') && !sharedCex.test(to) && !allowed.includes(key)) out.push('venue import ' + key)
    }
  }
  return out
}
const capsModule = 'src/core/closedLoopCaps.ts'
// TODO(round 5): add exact "file:line text" entries here if a frozen high-risk file trips this gate.
const deferredCaps: string[] = []
const capPatterns = [
  /(?<![\w.])2\.5(?![\w.])/,
  /\b(?:legUsd|totalUsd)\s*(?::|=(?!=)|[<>]=?)\s*[1-9]/,
  /\b(?:MAX|MIN|DEFAULT)_\w*(?:LOOP|LEG)\w*\s*=\s*[\d.]/,
  /['"\x60][a-z0-9]+-sui['"\x60]\s*:\s*[{[\d]/,
  /\/tmp\/dex-arb-[\w-]*loop/,
]
export function scatteredCaps(sources: Sources, allowed = deferredCaps) {
  const out: string[] = []
  for (const [f, s] of Object.entries(sources)) {
    if (f === capsModule || f === 'scripts/maintenance-gates.ts' || f.startsWith('tests/')) continue
    const loopCode = /loopPolicy|closedLoop/i.test(s)
    s.split('\n').forEach((line, i) => {
      if (/^\s*\/\//.test(line) || allowed.includes(f + ':' + line.trim())) return
      if (capPatterns.some(p => p.test(line)) || (loopCode && /\busd\s*(?:<|>=)\s*1\b/.test(line)))
        out.push('cap outside ' + capsModule + ': ' + f + ':' + (i + 1))
    })
  }
  return out
}
const stalePhrases = [/\brevision\s*\d+/i, /第\s*1\s*關(?:\s*Adapter)?\s*就緒/, /雙所/, /兩所都要/, /尚未建立/, /ARCHITECTURE\.md/,
  /sui-ptb-(?:sui|usdc)-base/, /gate-fee-watch/, /scan-kucoin-sui/]
export function staleDocs(docs: Sources) {
  return Object.entries(docs).flatMap(([f, s]) => stalePhrases.filter(p => p.test(s)).map(p => 'stale doc ' + f + ' ' + p))
}
function loadDocs(root: string): Sources {
  const files = ['README.md', 'AGENTS.md', 'config/roadmap.json',
    ...readdirSync(join(root, 'docs')).filter(n => n.endsWith('.md')).map(n => 'docs/' + n)]
  return Object.fromEntries(files.map(f => [f, readFileSync(join(root, f), 'utf8')]))
}

const states: Record<LedgerRecord['state'], true> = {
  planned: true, sui_swap_submitted: true, settled: true, aborted: true, failed: true, manual_reconcile_required: true,
  sell_slice_filled: true, sui_swap_confirmed: true, sui_swap_settled: true, deposit_transfer_pending: true,
  deposit_transfer_failed: true, sui_deposit_submitted: true, unreferenced_deposit_cleared: true, kucoin_deposit_credited: true,
  kucoin_sell_transfer_pending: true, kucoin_sell_submitted: true, kucoin_transfer_pending: true, kucoin_order_placed: true,
  kucoin_order_filled: true, kucoin_withdraw_transfer_pending: true, withdrawal_submitted: true, withdrawal_confirmed_onchain: true,
  kucoin_sui_buy_submitted: true, kucoin_sui_bought: true, kucoin_sui_transfer_pending: true,
}
// manual_reconcile_liquidated closes a reconciled trade whose funds were recovered outside the engine.
const dispositions = ['retain_native', 'return_to_cex', 'replenish_native', 'manual_reconcile_liquidated']
const isStr = (v: unknown) => typeof v === 'string'
const isNum = (v: unknown) => typeof v === 'number' && Number.isFinite(v)
const isMap = (v: unknown) => !!v && typeof v === 'object' && !Array.isArray(v) && Object.values(v).every(isStr)
const required: Record<string, (v: unknown) => boolean> = {
  tradeId: v => isStr(v) && v !== '', path: v => v === 1 || v === 2, symbol: isStr, usd: v => isNum(v) && (v as number) > 0,
  dryRun: v => typeof v === 'boolean', at: isNum, state: v => isStr(v) && Object.hasOwn(states, v as string),
}
const optional: Record<string, (v: unknown) => boolean> = {
  ...Object.fromEntries(['corridorId', 'walletId', 'assetId', 'reason', 'detail', 'suiDeltaRaw', 'reference', 'sellSize', 'netUsdt', 'remainingSize'].map(k => [k, isStr])),
  recordType: v => v === 'settlement_correction', previousRealizedUsd: isNum, correctionOrderId: isStr, correctionReason: isStr,
  supersedes: v => {
    if (!v || typeof v !== 'object' || Array.isArray(v)) return false
    const { at, state, realizedUsd, reference } = v as Record<string, unknown>
    return isNum(at) && required.state(state) && isNum(realizedUsd) && (reference === undefined || isStr(reference))
  },
  realizedUsd: isNum, realizedBps: isNum, edgeBps: isNum, before: isMap, after: isMap, knownMovements: isMap,
  outcome: v => ['settled', 'aborted', 'gas_only', 'partial', 'manual', 'reconciled'].includes(v as string),
  disposition: v => dispositions.includes(v as string),
}
export function lintLedger(text: string, corridorId?: string) {
  const out: string[] = [], closed = new Map<string, string>()
  if (text && !text.endsWith('\n')) out.push('missing trailing newline')
  text.split('\n').forEach((line, i) => {
    if (!line) return
    const bad = (msg: string) => out.push('line ' + (i + 1) + ': ' + msg)
    let r: Record<string, unknown>
    try { r = JSON.parse(line) } catch { return void bad('invalid JSON') }
    if (!r || typeof r !== 'object' || Array.isArray(r)) return void bad('not an object')
    for (const [k, ok] of Object.entries(required)) if (!ok(r[k])) bad('invalid ' + k)
    for (const [k, ok] of Object.entries(optional)) if (r[k] !== undefined && !ok(r[k])) bad('invalid ' + k)
    if (corridorId && (r.corridorId ?? 'kucoin-sui') !== corridorId) bad('corridor mismatch')
    if (r.dryRun !== false) return
    const id = String(r.tradeId)
    const correction = closed.get(id) === 'settled' && r.recordType === 'settlement_correction' && r.state === 'settled' &&
      isNum(r.realizedUsd) && r.supersedes !== undefined && isStr(r.correctionOrderId) && isStr(r.correctionReason)
    if (closed.has(id) && !correction) bad('record after terminal state for ' + id)
    if (r.state === 'settled' && !isNum(r.realizedUsd)) bad('settled without realizedUsd')
    if (isTerminal(r as unknown as LedgerRecord)) closed.set(id, String(r.state))
  })
  return out
}
export function lintLedgerDir(dir: string) {
  if (!existsSync(dir)) return []
  return readdirSync(dir).filter(n => n.endsWith('-sui-exec.jsonl'))
    .flatMap(n => lintLedger(readFileSync(join(dir, n), 'utf8'), n.slice(0, -'-exec.jsonl'.length)).map(m => n + ' ' + m))
}
// Booking the whole principal as a loss hides what actually happened; failures go through outcomeRecord.
const fullLoss =
  /(?:^|[=(,:?{]|\breturn)\s*-\s*(?:[\w$]+\.)*(?:usd|tradeUsd|principal)\b|\b0\s*-\s*(?:[\w$]+\.)*usd\b|-1\s*\*\s*(?:[\w$]+\.)*usd\b|\busd\s*\*\s*-1\b/
export function fullLossWrites(sources: Sources) {
  return Object.entries(sources).filter(([f]) => !f.startsWith('tests/')).flatMap(([f, s]) => s.split('\n').flatMap((line, i) =>
    !/^\s*\/\//.test(line) && fullLoss.test(line) ? ['full-principal loss write: ' + f + ':' + (i + 1)] : []))
}
// Credential variable names are derived only in src/cex/registry.ts. Tests keep their own fixtures.
const credentialLiteral = /[A-Z]+_API_(?:KEY|SECRET|PASSPHRASE)/
function hardcodedCredentialNames(sources: Sources, root = '.') {
  const shells: Sources = {}
  if (existsSync(join(root, 'scripts'))) for (const name of readdirSync(join(root, 'scripts')))
    if (name.endsWith('.sh')) shells['scripts/' + name] = readFileSync(join(root, 'scripts', name), 'utf8')
  return Object.entries({ ...sources, ...shells }).flatMap(([f, s]) => {
    if (f === 'src/cex/registry.ts' || !(f.startsWith('src/') || f.startsWith('scripts/'))) return []
    return s.split('\n').flatMap((line, i) => credentialLiteral.test(line) ? ['hardcoded credential name: ' + f + ':' + (i + 1)] : [])
  })
}
// Every implicit CCXT endpoint in src/cex/*Api.ts needs a reason on the same or previous line.
function rawEndpointNotes(sources: Sources) {
  const call = /\bapi\.(?:private|public)[A-Z]/
  const note = /\/\/ raw-endpoint: \S/
  return Object.entries(sources).flatMap(([f, s]) => {
    if (!/^src\/cex\/[^/]+Api\.ts$/.test(f)) return []
    const lines = s.split('\n')
    return lines.flatMap((line, i) => call.test(line) && !note.test(line) && !note.test(lines[i - 1] ?? '')
      ? ['raw endpoint without reason: ' + f + ':' + (i + 1)] : [])
  })
}

export function maintenanceGates(root = '.'): [string, () => string[]][] {
  const sources = loadSources(root)
  return [
    ['Adapter revision gate', () => revisionGate(root)],
    ['MEXC Stage 2 confirmation', () => {
      if (!Object.values(MEXC_STAGE2_PENDING).some(Boolean)) return []
      const file = join(root, 'config/corridors/mexc-sui.json')
      if (existsSync(file) && JSON.parse(readFileSync(file, 'utf8'))?.enabled === false) return []
      return ['mexc-sui must set enabled=false while Stage 2 is pending']
    }],
    ['No dead code', () => deadCode(sources, extraEntries)],
    ['Shared engine venue isolation', () => venueImports(sources)],
    ['Single caps module', () => scatteredCaps(sources)],
    ['No stale docs', () => staleDocs(loadDocs(root))],
    ['No full-principal loss writes', () => fullLossWrites(sources)],
    ['Ledger schema', () => lintLedgerDir(join(root, 'ledger'))],
    ['Credential names from registry', () => hardcodedCredentialNames(sources, root)],
    ['Raw endpoint reasons', () => rawEndpointNotes(sources)],
  ]
}

// Match the code that the current check will commit, is developing, or has already committed.
export function docsSyncChangedFiles(root = '.'): string[] {
  const git = (...args: string[]) => execFileSync('git', args, { cwd: root, encoding: 'utf8',
    maxBuffer: 32 * 1024 * 1024, stdio: ['ignore', 'pipe', 'pipe'] })
  const list = (s: string) => s.split('\0').filter(Boolean)
  try {
    let changed: string[]
    const snapshot = process.env.ARB_CHECK_CHANGED_FILES
    if (snapshot !== undefined && !existsSync(join(root, '.git'))) {
      changed = JSON.parse(snapshot)
    } else {
      if (!existsSync(join(root, '.git'))) throw Error('missing_git_metadata')
      const diff = (...args: string[]) => list(git('diff', '--name-only', '-z', '--no-renames', ...args, '--'))
      changed = diff('--cached')
      if (!changed.length && !process.env.ARB_CHECK_STAGED) {
        const head = spawnSync('git', ['rev-parse', '--verify', '--quiet', 'HEAD'], { cwd: root, stdio: 'ignore' }).status === 0
        changed = [...(head ? diff('HEAD') : diff()), ...list(git('ls-files', '--others', '--exclude-standard', '-z'))]
        if (!changed.length && head) {
          const parent = spawnSync('git', ['rev-parse', '--verify', '--quiet', 'HEAD~1'], { cwd: root, stdio: 'ignore' }).status === 0
          changed = parent ? diff('HEAD~1', 'HEAD') :
            list(git('diff-tree', '--root', '--no-commit-id', '--name-only', '-r', '-z', 'HEAD'))
        }
      }
    }
    if (!Array.isArray(changed) || changed.some(f => typeof f !== 'string')) throw Error('invalid_changed_files')
    return changed
  } catch {
    throw Error('Cannot determine changed files for Docs & Roadmap sync.')
  }
}
export function docSizeLimits(root = '.') {
  const findings: string[] = []
  function check(file: string, limit: number) {
    const stat = statSync(join(root, file))
    if (stat.isFile() && stat.size > limit)
      findings.push(file + ' is ' + stat.size + ' bytes (limit ' + limit + ' bytes)')
  }
  check('AGENTS.md', 5120)
  for (const name of readdirSync(join(root, 'docs')))
    if (name.endsWith('.md')) check('docs/' + name, 8192)
  return findings
}

function docsChangeAllowed(changed: string[]) {
  if (changed.includes('config/roadmap.json')) return true
  const deployDocs = changed.includes('docs/deploy.md')
  let ok = true
  for (const file of changed) {
    if (file.startsWith('src/'))
      console.error('Change in ' + file + ' requires a matching change in config/roadmap.json')
    else if (file.startsWith('scripts/deploy') && !deployDocs)
      console.error('Change in ' + file + ' requires a matching change in docs/deploy.md or config/roadmap.json')
    else continue
    ok = false
  }
  return ok
}
export function docsChangeSync(root = '.') {
  try { return docsChangeAllowed(docsSyncChangedFiles(root)) }
  catch (e) {
    console.error(e instanceof Error ? e.message : 'Cannot determine changed files for Docs & Roadmap sync.')
    return false
  }
}
