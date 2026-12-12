// lib/dashboard/anomalies/shared-reads.ts
//
// Reads that several anomaly rules each used to issue on their own, now issued once per request.
// React cache(), keyed by (client, args) like lib/dashboard/health/load.ts: the anomaly loader hands every rule
// the SAME client object, so concurrent rules share one in-flight promise. Outside a React render (cron, route
// handler) cache() does not memoize and each call is just a read, as before.
//
// Contract: each returns `{ data, error }` and NEVER throws, so a rule keeps its existing "error -> UNAVAILABLE"
// branch. The returned arrays are SHARED between rules: read-only, never mutate or sort them in place.
import { cache } from 'react'
import type { SupabaseClient } from '@supabase/supabase-js'
import { fetchAllRows } from '@/lib/dashboard/fetch-all-rows'
import { phtDayBoundsUtc } from '@/lib/datetime/pht'
import { readSoundoffWindow } from './soundoff-window'
import type { IdofEntry } from '@/types/master-lists'

export type SharedResult<T> = { data: T[] | null; error: unknown }

// Union of the columns understaffed (authorized-headcount math) and idof-hours-drift (rates + the Resolve-drift
// row list) read. Rules re-filter in JS exactly as their own queries did.
const IDOF_COLUMNS =
  'id, idof_number, detachment_id, post_type, request_type, start_date, end_date, hours_per_day, ' +
  'sun_ds_count, mon_ds_count, tue_ds_count, wed_ds_count, thu_ds_count, fri_ds_count, sat_ds_count, ' +
  'sun_ns_count, mon_ns_count, tue_ns_count, wed_ns_count, thu_ns_count, fri_ns_count, sat_ns_count'

/** Every permanent + temporary IDOF row whose validity window covers `today` (ordered by id). */
export const readIdofValidOn = cache(
  async (supabase: SupabaseClient, today: string): Promise<SharedResult<IdofEntry>> => {
    try {
      const data = await fetchAllRows<IdofEntry>(() =>
        (supabase as any)
          .from('idof_entries')
          .select(IDOF_COLUMNS)
          .in('post_type', ['permanent', 'temporary'])
          .lte('start_date', today)
          .or(`end_date.is.null,end_date.gte.${today}`),
      )
      return { data, error: null }
    } catch (error) {
      return { data: null, error }
    }
  },
)

/** Today's (PHT) live sound-offs, one row per sound-off (multiplicity kept): `detachment_id, guard_id`. */
export const readTodaySoundoffs = cache(
  async (supabase: SupabaseClient, today: string): Promise<SharedResult<{ detachment_id: string | null; guard_id: string }>> => {
    const { gteUtc, lteUtc } = phtDayBoundsUtc(today)
    return readSoundoffWindow<{ detachment_id: string | null; guard_id: string }>(supabase, 'detachment_id, guard_id', gteUtc, lteUtc)
  },
)

/** Every detachment (id, name, status), paged past the 1,000-row cap, ordered by id. Rules filter by status in JS. */
export const readDetachmentsIdNameStatus = cache(
  async (supabase: SupabaseClient): Promise<SharedResult<{ id: string; name: string; status: string | null }>> => {
    try {
      const data = await fetchAllRows<{ id: string; name: string; status: string | null }>(() =>
        (supabase as any).from('detachments').select('id, name, status'),
      )
      return { data, error: null }
    } catch (error) {
      return { data: null, error }
    }
  },
)
