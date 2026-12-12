// OWASP spreadsheet formula-injection defense for ExcelJS (.xlsx) exports.
// The neutralization predicate is the shared `neutralizeFormulaInjection`
// (lib/formula-injection.ts) — the same rule the CSV serializer uses, so the
// two export formats can never drift apart.

import type { Worksheet } from 'exceljs'
import { neutralizeFormulaInjection } from '@/lib/formula-injection'

/**
 * Harden an ExcelJS worksheet in place — call once, immediately before
 * writeBuffer(). For every cell whose value is a STRING and matches the
 * injection pattern, prefix the neutralizing quote AND set numFmt '@' (text) so
 * the client treats it as literal text. Numbers, dates, booleans, and
 * formula/hyperlink/richText objects are typeof-filtered out and left as typed.
 * `Worksheet` is an `import type` only, so this module pulls no runtime ExcelJS
 * dependency (the client export helper keeps its lazy `await import('exceljs')`).
 */
export function hardenWorksheet(ws: Worksheet): void {
  ws.eachRow((row) => {
    row.eachCell((cell) => {
      if (typeof cell.value === 'string') {
        const neutralized = neutralizeFormulaInjection(cell.value)
        if (neutralized !== cell.value) {
          cell.value = neutralized
          cell.numFmt = '@'
        }
      }
    })
  })
}
