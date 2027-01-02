import { existsSync, readFileSync, readdirSync } from 'node:fs'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { corridors } from '../src/core/corridors.ts'
import { loopPolicy, MIN_LIVE_LOOP_USD } from '../src/core/closedLoopCaps.ts'
import { primary, validateAdapters } from '../src/adapters/index.ts'
import { validateStrategyModule } from '../src/strategies/contract.ts'
import { docsChangeSync, docSizeLimits, maintenanceGates } from './maintenance-gates.ts'

const rules: [string, RegExp][] = [
  ['api-key', /sk-(?:proj|live)-/g],
  ['sui-key', /suiprivkey[1]/g],
  ['raw-key', /[\w$]*(?:private_?key|secret|seed|mnemonic)[\w$]*["'`]?\s*[:=]\s*(["'`])(?:0x)?[a-f0-9]{64}\1/gi],
  ['mnemonic', /(["'`])(?:[a-z]{3,8} ){11}(?:(?:[a-z]{3,8} ){12})?[a-z]{3,8}\1/g],
  ['console', /\bconsole\s*\.\s*(?:log|error)\s*\(/g],
]

function logsSensitiveIdentifier(text: string, start: number) {
  let depth = 1
  const tokens = /"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|[()][\s]*|[\w$]+/g
  tokens.lastIndex = start
  for (const [token] of text.matchAll(tokens)) {
    if (token[0] === '(') depth++
    if (token[0] === ')' && --depth === 0) break
    if (/^[\w$]/.test(token) && /privateKey|secret|mnemonic|seed/i.test(token)) return true
  }
  return false
}

export function scanTextForSecrets(text: string, filePath: string) {
  const findings = []
  for (const [rule, pattern] of rules) {
    for (const match of text.matchAll(pattern)) {
      if (rule === 'console' && !logsSensitiveIdentifier(text, match.index + match[0].length)) continue
      findings.push({ file: filePath, line: text.slice(0, match.index).split('\n').length, rule })
    }
  }
  return findings
}

function* files(dir: string): Generator<string> {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const path = join(dir, entry.name)
    if (entry.isDirectory()) yield* files(path)
    else if (entry.isFile()) yield path
  }
}

function hygiene() {
  let ok = true
  for (const dir of ['src', 'config', 'scripts']) {
    for (const path of files(dir)) {
      const data = readFileSync(path)
      if (data.includes(0)) continue
      for (const { file, line, rule } of scanTextForSecrets(data.toString(), path)) {
        console.error([file, line, rule].join(':'))
        ok = false
      }
    }
  }
  return ok
}

const config = (name: string) => JSON.parse(readFileSync('config/' + name + '.json', 'utf8'))

function chains() {
  if (!primary || primary.exchange !== 'kucoin' || primary.chain !== 'sui') return false
  const ledgers = new Set<string>()
  for (const c of corridors) {
    validateAdapters(c)
    const { ledger, legUsd, totalUsd, sequential } = loopPolicy(c.id)
    if (ledgers.has(ledger) || !(legUsd >= MIN_LIVE_LOOP_USD && totalUsd >= legUsd) || (sequential && totalUsd !== legUsd)) return false
    ledgers.add(ledger)
  }
  if (!existsSync('src/bots/executor/bot.config.json')) return false
  return config('chains').chains.every((chain: { dexes: { status: string }[], verifiedTokens: unknown[] }) =>
    [...chain.dexes.filter(d => d.status === 'usable'), ...chain.verifiedTokens]
      .every(item => !/PLACEHOLDER|to_verify/.test(JSON.stringify(item))))
}

// Protected live wallet files may still list these retired IDs; nothing at runtime reads them.
// COMPAT(until=b2eb705 not retained)
const retiredStrategies = new Set(['sui-ptb-sui-base', 'sui-ptb-usdc-base'])

export async function strategies(root = '.') {
  for (const dir of ['src', 'scripts', 'tests']) {
    for (const file of files(join(root, dir))) {
      if (file.endsWith('.mjs')) {
        console.error('Forbidden module', file)
        return false
      }
    }
  }
  const valid = new Set<string>()
  const directory = join(root, 'src/strategies')
  const plugins = readdirSync(directory, { withFileTypes: true })
    .filter(entry => entry.isDirectory())

  let ok = true
  for (const entry of plugins) {
    const folder = join(directory, entry.name)
    const file = join(folder, 'index.ts')
    if (!existsSync(file)) {
      console.error(`${folder}: missing index.ts`)
      ok = false
      continue
    }
    try {
      const mod = await import(pathToFileURL(file).href)
      if (validateStrategyModule(mod, entry.name).ok) {
        valid.add(entry.name)
        continue
      }
    } catch {
      // Keep import and validation errors private.
    }
    console.error(`${folder}: invalid strategy module`)
    ok = false
  }
  if (!valid.size) return false
  for (const name of ['wallets', 'wallets.example']) {
    const path = join(root, 'config', name + '.json')
    if (name === 'wallets' && !existsSync(path)) continue
    const data = JSON.parse(readFileSync(path, 'utf8'))
    const references = new Set<string>(name === 'wallets' ? retiredStrategies : [])
    for (const strategy of data.strategies) {
      if (name === 'wallets' && retiredStrategies.has(strategy.strategyId)) continue
      if (name === 'wallets.example' && strategy.status === 'reference_only') {
        references.add(strategy.strategyId)
      } else if (!valid.has(strategy.strategyId)) return false
    }
    for (const wallet of data.wallets ?? [])
      for (const id of wallet.strategies ?? [])
        if (!references.has(id) && !valid.has(id)) return false
  }
  return ok
}

export function docsAndRoadmapSync(root = '.') {
  const read = (path: string) => readFileSync(join(root, path), 'utf8')
  try {
    const roadmap: unknown = JSON.parse(read('config/roadmap.json'))
    return roadmap !== null && typeof roadmap === 'object' && !Array.isArray(roadmap) &&
      ['AGENTS.md', 'docs/adding-a-cex.md', 'docs/execution-lifecycle.md', 'docs/incident-playbook.md',
        'docs/deploy.md', 'docs/REVIEW_CHECKLIST.md'].every(path => read(path).trim().length > 0) &&
      !/\.mjs\b|dry-run\s+only/i.test(read('README.md'))
  } catch { return false }
}

export function docsGate(root = '.') {
  const content = docsAndRoadmapSync(root)
  if (!content) console.error('Required documents must exist and be non-empty; ' +
    'config/roadmap.json must be a JSON object; README must not contain stale text.')
  const sync = docsChangeSync(root)
  return content && sync
}

function inspect(root: string, dirs: string[], suffix: string, valid: (text: string) => boolean) {
  try {
    for (const dir of dirs) {
      for (const path of files(join(root, dir))) {
        if (path.endsWith(suffix) && !valid(readFileSync(path, 'utf8'))) {
          console.error('Gate violation', path)
          return false
        }
      }
    }
    return true
  } catch { return false }
}

export function moduleSizeAndReadability(root = '.') {
  return inspect(root, ['src'], '.ts', text => {
    const lines = text.split(/\r\n?|\n/)
    if (lines.at(-1) === '') lines.pop()
    return lines.length <= 300 && lines.every(line =>
      line.length <= 160 || /^\s*(?:\/\/|\/\*|\*)|https?:\/\//.test(line))
  })
}

export function archiveBoundary(root = '.') {
  const retired = /\b(?:from\s*|import\s*\(?|require\s*\()\s*['"`](?:[^'"`]*\/)?archive(?:\/|['"`])/
  return inspect(root, ['src', 'scripts'], '', text => !retired.test(text))
}

export function liveConfigIndependentTests(root = '.') {
  return inspect(root, ['tests'], '.test.ts', text => {
    if (/config\/wallets\.json|src\/bots\/executor\/bot\.config\.json/.test(text)) return false
    return !/config\/rules\.json/.test(text) ||
      !/liveTradingEnabled['"\]]*\s*(?:===?|,)\s*false\b|false\s*(?:===?|,)\s*[\w.]*liveTradingEnabled|assert(?:\.ok)?\(\s*![\w.]*liveTradingEnabled/.test(text)
  })
}

function checkRules() {
  const r = config('rules')
  return r.matchByTokenNameAllowed === false &&
    r.forbidPrivateKeyLogging === true && r.blockUnapprovedExternalTransfers === true
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  for (const [name, check] of [
    ['Secret hygiene', hygiene], ['Chain config integrity', chains],
    ['Strategy isolation', strategies], ['Rules config', checkRules],
    ["Docs & Roadmap sync", docsGate], ["Module size & readability", moduleSizeAndReadability],
    ["Archive boundary", archiveBoundary], ["Live-config-independent tests", liveConfigIndependentTests],
  ] as const) {
    let ok = false
    try { ok = await check() } catch { /* Avoid printing sensitive exception data. */ }
    console.log(ok ? 'PASS' : 'FAIL', name)
    if (!ok) process.exitCode = 1
  }
  for (const [name, check] of [...maintenanceGates(), ['Doc size limits', docSizeLimits] as const]) {
    let findings = ['gate error']
    try { findings = check() } catch { /* Avoid printing sensitive exception data. */ }
    for (const finding of findings) console.error(finding)
    console.log(findings.length ? 'FAIL' : 'PASS', name)
    if (findings.length) process.exitCode = 1
  }
}
