import { existsSync, readFileSync, readdirSync } from 'node:fs'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { validateStrategyModule } from '../src/strategies/contract.mjs'

const rules = [
  ['api-key', /sk-(?:proj|live)-/g],
  ['sui-key', /suiprivkey[1]/g],
  ['raw-key', /[\w$]*(?:private_?key|secret|seed|mnemonic)[\w$]*["'`]?\s*[:=]\s*(["'`])(?:0x)?[a-f0-9]{64}\1/gi],
  ['mnemonic', /(["'`])(?:[a-z]{3,8} ){11}(?:(?:[a-z]{3,8} ){12})?[a-z]{3,8}\1/g],
  ['console', /\bconsole\s*\.\s*(?:log|error)\s*\(/g],
]

function logsSensitiveIdentifier(text, start) {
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

export function scanTextForSecrets(text, filePath) {
  const findings = []
  for (const [rule, pattern] of rules) {
    for (const match of text.matchAll(pattern)) {
      if (rule === 'console' && !logsSensitiveIdentifier(text, match.index + match[0].length)) continue
      findings.push({ file: filePath, line: text.slice(0, match.index).split('\n').length, rule })
    }
  }
  return findings
}

function* files(dir) {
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

const config = name => JSON.parse(readFileSync('config/' + name + '.json', 'utf8'))

function chains() {
  return config('chains').chains.every(chain =>
    [...chain.dexes.filter(d => d.status === 'usable'), ...chain.verifiedTokens]
      .every(item => !/PLACEHOLDER|to_verify/.test(JSON.stringify(item))))
}

async function strategies() {
  const plugins = readdirSync('src/strategies', { withFileTypes: true })
    .filter(entry => entry.isDirectory())

  let ok = true
  for (const entry of plugins) {
    const folder = join('src/strategies', entry.name)
    const file = join(folder, 'index.mjs')
    if (!existsSync(file)) {
      console.error(`${folder}: missing index.mjs`)
      ok = false
      continue
    }
    try {
      const mod = await import(pathToFileURL(file))
      if (validateStrategyModule(mod, entry.name).ok) continue
    } catch {
      // Keep import and validation errors private.
    }
    console.error(`${folder}: invalid strategy module`)
    ok = false
  }
  return ok
}

function checkRules() {
  const r = config('rules')
  return r.matchByTokenNameAllowed === false && r.maxAutoExecuteUsdt === 20 &&
    r.forbidPrivateKeyLogging === true && r.blockUnapprovedExternalTransfers === true
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  for (const [name, check] of [
    ['Secret hygiene', hygiene], ['Chain config integrity', chains],
    ['Strategy isolation', strategies], ['Rules config', checkRules],
  ]) {
    let ok = false
    try { ok = await check() } catch { /* Avoid printing sensitive exception data. */ }
    console.log(ok ? 'PASS' : 'FAIL', name)
    if (!ok) process.exitCode = 1
  }
}
