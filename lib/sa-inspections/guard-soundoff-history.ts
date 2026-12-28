// The picked guard's last-30-days sound-off history on the two new-inspection forms (McDonald's and Planet Sports).
// No authorization here: the one caller, app/api/sa-inspections/guard-soundoffs/route.ts, gates before reading.
// Both reads stay on the caller's own cookie client.
import 'server-only'
import { createClient } from '@/lib/supabase/server'
import { todayPHT, addDaysPHT } from '@/lib/datetime/pht'

export type GuardSoundoffKind = 'missed' | 'incorrect'

export interface GuardMissedSoundoffRow {
  incident_date: string
  incident_type: string
}

export interface GuardIncorrectSoundoffRow {
  id: string
  work_date: string
  shift: string | null
  status: string
  edit_reason_detail: string | null
  manually_edited_at: string | null
}

const MISSED_INCIDENT_TYPES = [
  'missing_start',
  'missing_end',
  'missed_day_off_soundoff',
  'sa_corrected_no_soundoff',
] as const

/** Feeds the "missed sound-offs" mini-table under the UIR Rating. */
export async function readMissedSoundoffs(guardId: string) {
  const supabase = await createClient()

  // Last 30 days (PHT — the view stores incident_date as a date so a plain ISO date works)
  const thirtyDaysAgo = addDaysPHT(todayPHT(), -30)

  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const { data, error } = await (supabase as any)
    .from('v_dtr_noncompliance_incidents')
    .select('incident_date, incident_type')
    .eq('guard_id', guardId)
    .in('incident_type', MISSED_INCIDENT_TYPES)
    .gte('incident_date', thirtyDaysAgo)
    .order('incident_date', { ascending: false })

  return { rows: (data ?? []) as GuardMissedSoundoffRow[], error }
}

/** Feeds the "incorrect sound-offs" mini-table under the Attendance Rating. */
export async function readIncorrectSoundoffs(guardId: string) {
  const supabase = await createClient()

  const thirtyDaysAgo = addDaysPHT(todayPHT(), -30)

  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const { data, error } = await (supabase as any)
    .from('dtr_entries')
    .select('id, work_date, shift, status, edit_reason_detail, manually_edited_at')
    .eq('guard_id', guardId)
    .eq('edit_reason_code', 'incorrect_soundoff_data')
    .gte('work_date', thirtyDaysAgo)
    .order('work_date', { ascending: false })

  return { rows: (data ?? []) as GuardIncorrectSoundoffRow[], error }
}
