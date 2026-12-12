// Plain module on purpose: a 'use server' file may export only async functions,
// and the locked-label copy is also shown by LabelsTable (client) as a tooltip.

export const NCT_LABEL_LOCKED_MESSAGE =
  'This label is matched by name in reports and the rehire flag, so it can’t be renamed or deleted. You can still turn it off.'

/**
 * Maps a Postgres/PostgREST write error on non_conforming_tag_labels to copy a
 * person can act on. The lock trigger raises a bare `nct_label_locked`
 * exception (SQLSTATE P0001, which every RAISE EXCEPTION shares), so that one
 * is matched by message; only 23505 / 23503 are matched by code.
 */
export const NCT_LABEL_REQUIRED_MESSAGE =
  'This label is used by resignation letters and the Demand Chart, so it can’t be turned off.'

export function labelWriteError(error: { code?: string; message?: string }): string {
  if (error.message?.includes('nct_label_required')) return NCT_LABEL_REQUIRED_MESSAGE
  if (error.message?.includes('nct_label_locked')) return NCT_LABEL_LOCKED_MESSAGE
  if (error.code === '23505') return 'A label with that name already exists.'
  if (error.code === '23503') return 'Cannot delete: tags reference this label. Disable it instead.'
  // Unmapped: never show the database's own text. Log it, say something a person can act on.
  console.error('[nct-labels] write failed', { code: error.code })
  return 'Couldn’t save the label — try again.'
}

/** Under the title of every tag-label "Recent changes" dialog (the picker's and the Labels page's). */
export const NCT_HISTORY_DESCRIPTION =
  'Merges are kept here and can be undone, newest first. Plain renames and deletes are not recorded.'
