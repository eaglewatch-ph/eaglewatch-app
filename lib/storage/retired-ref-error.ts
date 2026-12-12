// Maps the storage retirement protocol's SQLSTATEs (migration 20261019121900) to fixed user text.
//   EW410 storage_ref_retired    — the saved reference points at an object the nightly cleanup already retired. Permanent for that
//                                  photo: the guard has to take it again. (Sound-off tables never raise it: they degrade to a
//                                  photo_lost_reason = 'retired_before_save' marker, so no sound-off action maps it.)
//   EW411 storage_ref_isolation  — the write ran in a non-READ-COMMITTED transaction. Never user-caused; a generic retry text.
// Fixed text only (hard rule: never show exception text); the detail (bucket/name) is for logs, never for the screen.

export const RETIRED_REF_TEXT = 'This photo was removed before the report was saved. Please take the photo again.'
export const RETIRED_REF_RETRY_TEXT = 'Could not save the photo right now. Please try again.'

export type RetiredRefOutcome = { code: 'EW410' | 'EW411'; text: string; permanent: boolean }

const codeOf = (e: unknown): string | null => {
  if (!e || typeof e !== 'object') return null
  const o = e as { code?: unknown; message?: unknown }
  if (typeof o.code === 'string' && (o.code === 'EW410' || o.code === 'EW411')) return o.code
  // A message-only error (a wrapped / re-thrown PostgrestError): the SQL raises these exact constants.
  if (typeof o.message === 'string') {
    if (o.message.includes('storage_ref_retired')) return 'EW410'
    if (o.message.includes('storage_ref_isolation')) return 'EW411'
  }
  return null
}

/** null when the error is not one of the two retirement errors. */
export function retiredRefOutcome(e: unknown): RetiredRefOutcome | null {
  const code = codeOf(e)
  if (code === 'EW410') return { code, text: RETIRED_REF_TEXT, permanent: true }
  if (code === 'EW411') return { code, text: RETIRED_REF_RETRY_TEXT, permanent: false }
  return null
}

/** The fixed user text for a retirement error, or null. */
export const retiredRefMessage = (e: unknown): string | null => retiredRefOutcome(e)?.text ?? null

/** Use in a writer action: `return { error: retiredRefMessage(err) ?? 'Could not save …' }`. */
export const isRetiredRefError = (e: unknown): boolean => retiredRefOutcome(e) !== null
