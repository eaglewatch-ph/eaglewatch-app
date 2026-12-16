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

type ReadResult = { error?: unknown; status?: number } | null | undefined

/**
 * A Supabase result that did not read: it carries an `.error`, or it is the error-less `status: 0` reply
 * supabase-js resolves when the request never reached the server (same contract as fetchAllRows).
 */
export function readFailed(result: ReadResult): boolean {
  return Boolean(result?.error) || result?.status === 0
}

/** Throw an ExperienceReadError when a Supabase result failed to read (see readFailed). */
export function assertExperienceRead(result: ReadResult, read: string): void {
  if (!readFailed(result)) return
  const error = result?.error
  // Callers turn this into a panel, so log once here: the fixed key and the database error
  // code only, never the message.
  const code = typeof (error as { code?: unknown } | null | undefined)?.code === 'string' ? (error as { code: string }).code : undefined
  console.error('[experience] read error', { read, code })
  throw new ExperienceReadError(read)
}
