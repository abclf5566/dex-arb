import { parseArgs } from 'node:util'
import { reconcilePendingAfsuiSettlements } from '../src/execution/sui/afsuiEpochSettlement.ts'
import { sanitizeLogRecord } from '../src/rules/ironRules.ts'

const { values } = parseArgs({ options: {
  once: { type: 'boolean' },
  ledger: { type: 'string', default: 'ledger/afsui-epoch-settlements.jsonl' },
} })
const summary = await reconcilePendingAfsuiSettlements({ ledgerPath: values.ledger })
console.log(JSON.stringify(sanitizeLogRecord(summary)))
