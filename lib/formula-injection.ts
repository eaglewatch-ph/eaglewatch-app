// The single shared OWASP formula-injection predicate. Both the CSV serializer
// (lib/csv.ts) and the ExcelJS worksheet hardener (lib/spreadsheet-injection.ts)
// route through this one function so the neutralization rule can never drift
// between the two export formats.

/**
 * Neutralize the OWASP spreadsheet formula-injection vectors. A string whose
 * first character is `=`, `+`, `-`, `@`, a TAB (0x09) or a CR (0x0D) is
 * interpreted as a FORMULA by Excel / Google Sheets on open; prefixing a single
 * quote forces it to text. The quote is the spreadsheet "treat-as-text" marker —
 * invisible in Sheets / on paste. Pure, with no runtime dependencies, so it is
 * safe to import from server routes and 'use client' components alike.
 */
export function neutralizeFormulaInjection(s: string): string {
  return s.length > 0 && /^[=+\-@\t\r]/.test(s) ? "'" + s : s
}
