import { execFileSync, spawnSync } from 'node:child_process'
import { existsSync, globSync, readFileSync, readdirSync, statSync } from 'node:fs'
import { join, posix } from 'node:path'
import { MEXC_STAGE2_PENDING } from '../src/cex/mexcApi.ts'
import { isTerminal, type LedgerRecord } from '../src/core/ledger.ts'
import { revisionGate } from './revision-gate.ts'
import { compatMarkers, configKeys, scanProduction } from './defense-gates.ts'
type Sources = Record<string, string>
function loadSources(root = '.'): Sources {
  const out: Sources = {}
  for (const dir of ['src', 'scripts', 'tests']) {
    if (!existsSync(join(root, dir))) continue
    for (const name of readdirSync(join(root, dir), { recursive: true, encoding: 'utf8' })) {
      const file = posix.join(dir, name.replaceAll('\\', '/'))
      if (/\.(ts|sh)$/.test(file)) out[file] = readFileSync(join(root, file), 'utf8')
    }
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
// suiSimulation.ts calls the KuCoin discoverer directly; routing it through the registry is not a pure move.
const deferredVenueImports = ['src/execution/corridor/discovery.ts -> src/cex/kucoinMarkets.ts']
const sharedCex = /^src\/cex\/(baseExchange|ccxtFactory|errors|feeManager|orders|precision|rateLimiter|registry|unified)\.ts$/
// Any src/cex module outside the shared set is venue-specific, so new venues are covered automatically.
export function venueImports(sources: Sources, allowed = deferredVenueImports) {
  const out: string[] = []
  for (const [f, s] of Object.entries(sources)) {
    if (!/^src\/(core|execution\/corridor)\//.test(f)) continue
    for (const to of edges(f, s)) {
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

// Only repository files, excluding host paths, generated artifacts and the dashboard's separate repo.
const runtimeFiles = new Set(['config/wallets.json', 'CHECK_PROOF.json', 'REPLAY_HISTORY.json', 'status.json'])
const repoDirs = ['src', 'scripts', 'tests', 'config', 'deploy', 'dashboard', 'docs', '.githooks']
const fileName = /[\w-]\.(?:[cm]?[jt]sx?|sh|md|jsonc?|ya?ml|html|css|service|timer|path|txt)$/

export function docPaths(root = '.') {
  const findings: string[] = []
  const paths = globSync(['*', ...repoDirs.map(dir => dir + '/**')], { cwd: root })
    .map(path => path.replaceAll('\\', '/'))
  const docs = ['AGENTS.md', ...paths.filter(path => /^docs\/[^/]+\.md$/.test(path))]
  for (const doc of docs) {
    const lines = readFileSync(join(root, doc), 'utf8').split('\n')
    lines.forEach((line, i) => {
      const report = (path: string, problem = 'missing') => findings.push(doc + ':' + (i + 1) + ' ' + problem + ' path ' + path)
      // Local Markdown links are relative to their document, even when the basename exists elsewhere.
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
  recordType: v => v === 'settlement_correction' || v === 'archive_import',
  previousRealizedUsd: isNum, correctionOrderId: isStr, correctionReason: isStr,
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
    for (const [k, ok] of Object.entries(optional)) {
      if (k === 'assetId' && r[k] === null && r.recordType === 'archive_import' && r.assetIdMissing === true) continue
      if (r[k] !== undefined && !ok(r[k])) bad('invalid ' + k)
    }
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
function hardcodedCredentialNames(sources: Sources) {
  return Object.entries(sources).flatMap(([f, s]) => {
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
  const production = scanProduction(sources)
  return [
    ['Adapter revision gate', () => revisionGate(root)],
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
    ['Shared engine venue isolation', () => venueImports(sources)],
    ['Single caps module', () => scatteredCaps(sources)],
    ['No stale docs', () => staleDocs(loadDocs(root))],
    ['Documentation paths', () => docPaths(root)],
    ['No full-principal loss writes', () => fullLossWrites(sources)],
    ['Ledger schema', () => lintLedgerDir(join(root, 'ledger'))],
    ['Credential names from registry', () => hardcodedCredentialNames(sources)],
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
