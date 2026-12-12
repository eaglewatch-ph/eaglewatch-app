// lib/dashboard/anomalies/soundoff-window.ts
//
// guard_soundoffs rows in a submitted_at window, EVERY page. The anomaly rules
// used a plain .select() here, which PostgREST caps at 1,000 rows: the shared
// 7-day scan held 2,695 rows on 2026-09-28, so a different few of the 169
// active sites fell out of the silent/understaffed checks on each load. A single
// PHT day peaks near 400 rows today — under the cap, but the same silent failure
// the day it isn't. Result-shaped ({ data, error }) so call sites keep their
// existing error handling.

import type { SupabaseClient } from '@supabase/supabase-js'
import { fetchAllRows } from '@/lib/dashboard/fetch-all-rows'

export async function readSoundoffWindow<T>(
  supabase: SupabaseClient,
  columns: string,
  gteUtc: string,
  lteUtc?: string,
): Promise<{ data: T[] | null; error: unknown }> {
  try {
    const data = await fetchAllRows<T>(() => {
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      let q = (supabase as any).from('guard_soundoffs').select(columns).gte('submitted_at', gteUtc)
      if (lteUtc) q = q.lte('submitted_at', lteUtc)
      return q.is('deleted_at', null)
    })
    return { data, error: null }
  } catch (error) {
    return { data: null, error }
  }
}
