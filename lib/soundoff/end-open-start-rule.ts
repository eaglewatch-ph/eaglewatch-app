// lib/soundoff/end-open-start-rule.ts
//
// GitHub #1490. submitSASoundoff checks for an open Start and then inserts the End; a reviewer's Trash of that
// Start (apply_sa_soundoff_correction) can commit in between. The BEFORE INSERT trigger a_sa_soundoff_end_open_start
// (migration 20261014140200) takes the per-SA advisory lock and re-checks the open Start under it; when the Start
// is gone it raises this message. The action maps it to the fixed text below — a caught error's own text never
// reaches the user.

export const END_START_CHANGED_ERROR = 'sa_end_start_changed'

export const END_START_CHANGED_MESSAGE = 'Your Start was changed by a reviewer — reload the page.'

/** True when the insert was refused by the End / open-Start trigger (PostgREST puts the RAISE text in `message`). */
export function isEndStartChanged(error: unknown): boolean {
  const e = error as { message?: string } | null
  return !!e && e.message === END_START_CHANGED_ERROR
}
