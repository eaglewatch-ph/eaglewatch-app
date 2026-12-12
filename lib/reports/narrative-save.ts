// lib/reports/narrative-save.ts
//
// Server helpers for the narrative save protocol (spec §5.2).
import 'server-only'
import { CI_NARRATIVE_FIELDS, UIR_NARRATIVE_FIELDS, type NarrativeValues } from './narrative-fields'

export const NARRATIVE_CONFLICT_MESSAGE =
  'The incident text was changed since you opened this (possibly by an AI correction). Reload to see it.'

export const CI_NARRATIVE_SELECT = ['id', 'narrative_rev', ...CI_NARRATIVE_FIELDS].join(', ')
export const UIR_NARRATIVE_SELECT = ['id', 'narrative_rev', ...UIR_NARRATIVE_FIELDS].join(', ')

export type NarrativeSaveResult = {
  error?: string
  success?: boolean
  narrativeRev?: number
  narrative?: NarrativeValues
}

/** Pick the returned narrative columns off an UPDATE … RETURNING row. */
export function pickNarrative(row: Record<string, unknown>, fields: readonly string[]): NarrativeValues {
  const out: Record<string, string | null> = {}
  for (const f of fields) out[f] = (row[f] as string | null) ?? null
  return out as NarrativeValues
}

/**
 * An UPDATE that returned zero rows: work out why, so the user sees a real
 * reason instead of a false "Saved" (supabase-js reports RLS denial and a
 * missed filter as `{ data: [], error: null }`).
 */
export async function explainZeroRowUpdate(
  supabase: any,
  table: 'sa_critical_incidents' | 'guard_uirs',
  id: string,
  expectedRev: number | null,
  conflictMessage: string = NARRATIVE_CONFLICT_MESSAGE,
): Promise<string> {
  const { data } = await supabase.from(table).select('narrative_rev, deleted_at').eq('id', id).maybeSingle()
  if (!data || data.deleted_at) return 'This report no longer exists.'
  if (expectedRev !== null && Number(data.narrative_rev) !== expectedRev) return conflictMessage
  return 'You no longer have permission to edit this report.'
}
