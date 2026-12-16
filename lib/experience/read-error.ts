/**
 * An experience read came back with a database error. Thrown instead of treating
 * the empty result as "0 years" / "no milestones" / "Unknown", so a short read can
 * never look like real figures. The message is constant and `read` is a fixed key
 * (a table or function name): no row data, no database text.
 */
export class ExperienceReadError extends Error {
  readonly read: string
  constructor(read: string) {
    super('Experience read error')
    this.name = 'ExperienceReadError'
    this.read = read
  }
}

/** Throw an ExperienceReadError when a Supabase result carries an `.error`. */
export function assertExperienceRead(result: { error?: unknown } | null | undefined, read: string): void {
  const error = result?.error
  if (!error) return
  // Callers turn this into a panel, so log once here: the fixed key and the database error
  // code only, never the message.
  const code = typeof (error as { code?: unknown }).code === 'string' ? (error as { code: string }).code : undefined
  console.error('[experience] read error', { read, code })
  throw new ExperienceReadError(read)
}
