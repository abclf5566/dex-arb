import { globSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { parseSync, Visitor } from 'oxc-parser'
import exceptions from './config-key-allowlist.json' with { type: 'json' }

const shims = new Map([
  ['src/execution/corridor/resumeSpend.ts', 'legacyPath2Resume'],
  ['scripts/verify-hard-gates.ts', 'retiredStrategies'],
])

export function scanProduction(sources: Record<string, string>) {
  const names = new Set<string>()
  const markers = new Map<string, string>()
  const errors: string[] = []
  for (const [file, source] of Object.entries(sources)) {
    if (!/^(src|scripts)\//.test(file)) continue
    function recordMarker(line: string, number: number) {
      const location = file + ':' + number
      const match = /^\/\/ COMPAT\(until=([a-f0-9]{7,40}) not retained\)$/.exec(line.trim())
      if (match) markers.set(location, match[1])
      else errors.push(location + ' malformed COMPAT marker')
    }
    if (file.endsWith('.sh')) {
      for (const [index, line] of source.split(/\r?\n/).entries()) {
        if (/^\s*(?:#|\/\/).*\bCOMPAT\b/.test(line)) recordMarker(line, index + 1)
        if (/^\s*#/.test(line)) continue
        for (const token of line.matchAll(/'([^']*)'|"([^"]*)"|([a-zA-Z_]\w*)/g)) names.add(token[1] ?? token[2] ?? token[3])
      }
      continue
    }
    const { program, comments } = parseSync(file, source)
    const lineAt = (offset: number) => source.slice(0, offset).split('\n').length
    for (const comment of comments) {
      if (!/\bCOMPAT\b/.test(comment.value)) continue
      const line = lineAt(comment.start)
      recordMarker(source.split(/\r?\n/)[line - 1], line)
    }
    const shim = shims.get(file)
    function checkShim(name: string | undefined, start: number) {
      if (shim && name === shim && !markers.has(file + ':' + (lineAt(start) - 1))) errors.push(file + ' missing COMPAT marker for ' + shim)
    }
    new Visitor({
      Identifier(node) { names.add(node.name) },
      Literal(node) { if (typeof node.value === 'string') names.add(node.value) },
      FunctionDeclaration(node) { checkShim(node.id?.name, node.start) },
      VariableDeclarator(node) { if (node.id.type === 'Identifier') checkShim(node.id.name, node.start) },
    }).visit(program)
  }
  return { names, markers, errors }
}

export function compatMarkers(scan: ReturnType<typeof scanProduction>, retained: string[]) {
  const findings = [...scan.errors]
  for (const [location, sha] of scan.markers) {
    if (!retained.includes(sha)) findings.push(location + ' COMPAT release no longer retained ' + sha)
  }
  return findings
}

export function configKeys(names: Set<string>, root = '.') {
  const findings: string[] = []
  const allowed = new Set<string>()
  for (const { file, keys, reason } of exceptions) {
    for (const key of keys) {
      if (!reason.trim() || names.has(key)) findings.push(file + ' invalid exception ' + key)
      allowed.add(file + ':' + key)
    }
  }
  for (const file of globSync(['*.json', 'corridors/*.json'], { cwd: join(root, 'config') })) {
    const keys = new Set<string>()
    function visit(value: unknown, top = false) {
      if (Array.isArray(value)) return value.forEach(child => visit(child))
      if (!value || typeof value !== 'object') return
      for (const [key, child] of Object.entries(value)) {
        if (!top || file !== 'tx-affecting-files.json') keys.add(key)
        visit(child)
      }
    }
    try { visit(JSON.parse(readFileSync(join(root, 'config', file), 'utf8')), true) }
    catch { findings.push(file + ' invalid or unreadable JSON'); continue }
    for (const key of keys) {
      if (!names.has(key) && !allowed.has(file + ':' + key)) findings.push(file + ' unread key ' + key)
    }
  }
  return findings
}
