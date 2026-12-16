/**
 * An employment-history read came back with a database error. Thrown instead of returning an
 * empty history, so a read error can never look like "no prior service". The message is
 * constant and `read` is a fixed key (a table name): no row data, no database text.
 */
export class EmploymentHistoryReadError extends Error {
  readonly read: string
  constructor(read: string) {
    super('Employment history read error')
    this.name = 'EmploymentHistoryReadError'
    this.read = read
  }
}
