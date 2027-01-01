// "New hours start on a date": the change and its undo, shared by the Set IDOF button and the IDOF list's row menu. NOT a 'use server'
// module on purpose (an export from one is a public endpoint): these trust their caller to have run requireAdmin() +
// requireAdminSectionEdit('clients'), because both RPCs are service_role-only.
import 'server-only'
import { createAdminClient } from '@/lib/supabase/admin'

/** A line as the screen showed it: the RPC refuses (`stale`) when the row no longer reads like this. */
export type IdofHoursLine = { id: string; hours: number | null; start_date: string | null; end_date: string | null }
/** One written line: `new_id` is the copy that starts on the date (null when the whole line got the new hours). */
export type IdofChangedLine = { id: string; new_id: string | null; old_hours: number | null }
/** What Undo needs. `changedAt` is the database's own text: a Date would drop the microseconds the undo compares. */
export type IdofHoursUndo = { changedAt: string; lines: IdofChangedLine[] }

const CHANGE_FAILED = "Couldn't change the IDOF hours. Reload the page and try again."
const UNDO_FAILED = "Couldn't undo the change. Reload the page and check the store's IDOF lines."

const CHANGE_REFUSED: Record<string, string> = {
  not_found: 'An IDOF line is no longer on this store. Nothing was changed. Reload the page and try again.',
  report_owned: 'A line belongs to an approved augmentation report. Nothing was changed. Change it from the report queue.',
  stale: 'A line was changed after this page was loaded. Nothing was changed. Reload the page and try again.',
  after_end: 'The date is after a line had already ended. Nothing was changed. Pick a date on or before its end date.',
  decrease_line: 'A line is paired with a decrease line, so nothing was changed. Correct the hours by hand on the lines themselves.',
  invalid_hours: 'Enter hours above 0 and up to 24. Nothing was changed.',
}
const UNDO_REFUSED: Record<string, string> = {
  stale: "Nothing was undone: the lines changed after this (or it was already undone). Reload the page and check the store's IDOF lines.",
  not_found: "Nothing was undone: a line is no longer there. Reload the page and check the store's IDOF lines.",
  decrease_line: "Nothing was undone: a decrease line now covers the same dates. Correct the hours by hand on the store's IDOF lines.",
}

async function callRpc(
  name: 'change_idof_hours_from' | 'undo_idof_hours_change',
  detachmentId: string,
  args: Record<string, unknown>,
): Promise<{ outcome?: string; changed_at?: string; lines?: (IdofChangedLine & { changed: boolean })[] } | null> {
  // authz-ok: requireAdmin() + requireAdminSectionEdit('clients') ran in the calling action; these RPCs are service_role-only.
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const { data, error } = await (createAdminClient() as any).rpc(name, { p_detachment_id: detachmentId, ...args })
  if (error) {
    console.error('[idof-hours] rpc failed', { detachmentId, code: error.code, error })
    return null
  }
  return data ?? null
}

export async function changeIdofHoursViaRpc(args: {
  detachmentId: string
  lines: IdofHoursLine[]
  fromDate: string
  /** null: each line keeps its own hours before the date. */
  before: number | null
  after: number
  /** The gate's access.userId. */
  actorId: string | null | undefined
}): Promise<IdofHoursUndo | { error: string }> {
  if (!args.actorId) return { error: 'Not signed in' }
  const res = await callRpc('change_idof_hours_from', args.detachmentId, {
    // Only the four compared fields: a directly-called action must not pass anything else through.
    p_lines: args.lines.map((l) => ({ id: l.id, hours: l.hours, start_date: l.start_date, end_date: l.end_date })),
    p_from: args.fromDate, p_before: args.before, p_after: args.after, p_actor: args.actorId,
  })
  if (res?.outcome !== 'changed' || !res.changed_at) return { error: CHANGE_REFUSED[res?.outcome ?? ''] ?? CHANGE_FAILED }
  return {
    changedAt: res.changed_at,
    lines: (res.lines ?? []).filter((l) => l.changed).map((l) => ({ id: l.id, new_id: l.new_id, old_hours: l.old_hours })),
  }
}

export async function undoIdofHoursViaRpc(args: { detachmentId: string; undo: IdofHoursUndo }): Promise<{ error?: string }> {
  const res = await callRpc('undo_idof_hours_change', args.detachmentId, {
    p_lines: args.undo.lines.map((l) => ({ id: l.id, new_id: l.new_id, old_hours: l.old_hours })),
    p_changed_at: args.undo.changedAt,
  })
  if (res?.outcome !== 'undone') return { error: UNDO_REFUSED[res?.outcome ?? ''] ?? UNDO_FAILED }
  return {}
}
