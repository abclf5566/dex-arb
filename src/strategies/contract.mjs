export function validateStrategyModule(mod, folderName) {
  if (!mod || typeof mod !== 'object') return { ok: false, errors: ['Expected module object'] }
  const errors = []
  if (typeof mod.id !== 'string' || !/^[a-z0-9]+(-[a-z0-9]+)*$/.test(mod.id) || mod.id !== folderName)
    errors.push('Expected kebab-case id matching folder')
  if (!['sui', 'kaspa', 'solana'].includes(mod.chain)) errors.push('Invalid chain')
  if (!Array.isArray(mod.dexes) || !mod.dexes.length ||
      !Array.from(mod.dexes).every(d => typeof d === 'string' && d.trim()))
    errors.push('Expected non-empty dexes array of non-empty strings')
  for (const name of ['dryRunQuote', 'buildPlan'])
    if (typeof mod[name] !== 'function') errors.push('Expected function ' + name)
  return { ok: !errors.length, errors }
}
