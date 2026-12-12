/** A strict SA payroll ledger read could not see every row. Callers must treat
 *  the ledger as UNKNOWN — never as zero — and write / approve nothing. */
export class LedgerUnavailableError extends Error {
  readonly source: string
  constructor(source: string, cause?: unknown) {
    super(`SA payroll ledger source '${source}' could not be read`)
    this.name = 'LedgerUnavailableError'
    this.source = source
    ;(this as { cause?: unknown }).cause = cause
  }
}
