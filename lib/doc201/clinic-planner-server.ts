// lib/doc201/clinic-planner-server.ts
//
// Reads the guard-level backlog and cohorts the Overview clinic capacity planner runs on (R7-3 / R9-9). One RPC
// (doc201_clinic_episodes, section 8 of migration 20261109150000): the distinct-guard maths is SQL, so a 21k-guard
// roster costs one round trip and the number can be checked against a SQL count (hard rule: no counts from .limit).
// The measured side lives in measured-flow-server.ts (loadMeasuredClinicFlow).
import 'server-only'
import { MEDICAL_HORIZON_MONTHS } from './medical-reader'
import { shapeClinicEpisodes, type ClinicEpisodes } from './clinic-planner'

/* eslint-disable @typescript-eslint/no-explicit-any */

/** Null when the read failed (the panel then says it is unavailable rather than showing a wrong backlog). */
export async function loadClinicEpisodes(supabase: any, today: string): Promise<ClinicEpisodes | null> {
  try {
    const { data, error } = await supabase.rpc('doc201_clinic_episodes', {
      p_from: today,
      p_months: MEDICAL_HORIZON_MONTHS,
    })
    if (error) throw new Error(error.message)
    return shapeClinicEpisodes(
      ((data ?? []) as any[]).map((r) => ({ month: String(r.month), guards: Number(r.guards) })),
      today,
      MEDICAL_HORIZON_MONTHS,
    )
  } catch (err) {
    console.error('[doc201] loadClinicEpisodes', err)
    return null
  }
}
