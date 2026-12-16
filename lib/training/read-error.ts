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
  const error = result?.error
  if (!error) return
  // Every caller turns this into a panel or a result, so log once here: the fixed key and the
  // database error code only, never the message.
  const code = typeof (error as { code?: unknown }).code === 'string' ? (error as { code: string }).code : undefined
  console.error('[training] read error', { table: read, code })
  throw new TrainingReadError(read)
}
