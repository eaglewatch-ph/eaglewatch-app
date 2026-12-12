// Single source of truth for the "full UIR detail" select string + browser
// reader. The View drawer and the Copy actions both read the SAME columns
// through here so they can never drift. Browser client only (anon key +
// the signed-in user's session) — safe because it's a single-row lookup by
// primary key (no scope enumeration); RLS still applies per row.
'use client'

import { createClient } from '@/lib/supabase/client'

export const UIR_DETAIL_SELECT =
  'id, uir_ref, incident_date, created_at, filed_at, risk_category, incident_type, ' +
  'who_text, what_text, when_text, where_text, why_text, how_text, ' +
  'actions_taken, agency_notified, guard_controllable, photo_urls, ' +
  'email_recipients, latitude, longitude, narrative_rev'

// The narrative half of a UIR — everything the queue row does NOT already
// carry. Identity columns (guard name, location, status, SA) come from the
// caller's row; this is merged with them to build a `UirForCopy`.
export type UirNarrative = {
  id: string
  uir_ref: string | null
  incident_date: string
  created_at: string
  /** The guard's Submit tap (null on rows from before the column existed). */
  filed_at?: string | null
  risk_category: string | null
  incident_type: string | null
  who_text: string | null
  what_text: string | null
  when_text: string | null
  where_text: string | null
  why_text: string | null
  how_text: string | null
  actions_taken: string | null
  agency_notified: boolean | null
  guard_controllable: boolean | null
  photo_urls: string[] | null
  email_recipients: string | null
  latitude: number | null
  longitude: number | null
  narrative_rev: number | null
}

export async function fetchFullUir(id: string): Promise<UirNarrative | null> {
  const supabase = createClient()
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const { data, error } = await (supabase as any)
    .from('guard_uirs')
    .select(UIR_DETAIL_SELECT)
    .eq('id', id)
    .is('deleted_at', null)
    .maybeSingle()
  if (error) throw new Error(error.message)
  return (data as UirNarrative) ?? null
}
