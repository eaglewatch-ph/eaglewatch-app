/**
 * A training read came back with a database error. Thrown instead of treating
 * the empty result as "no progress" / "no tracks", so a failed read can never
 * look like lost training. The message is constant and `read` is a fixed key
 * (a table name): no row data, no database text.
 */
export class TrainingReadError extends Error {
  readonly read: string
  constructor(read: string) {
    super('Training read error')
    this.name = 'TrainingReadError'
    this.read = read
  }
}

/** Throw a TrainingReadError when a Supabase result carries an `.error`. */
export function assertRead(result: { error?: unknown } | null | undefined, read: string): void {
  if (result?.error) throw new TrainingReadError(read)
}
