export type SaIncidentsSummary = {
  /** Count of incidents where is_resolved is false. */
  open: number
  /** Up to 5 most recent incidents (ordered by incident_date desc). */
  latest: {
    id: string
    ref: string | null
    type: string | null
    risk: string | null
    dateIso: string | null
    resolved: boolean
  }[]
}

/**
 * Read the subject SA's critical incidents.
 *
 * Queries `sa_critical_incidents` by `sa_id`. Returns `open` (unresolved
 * count) and the 5 most recent incidents for display in a summary card.
 * Subject-accurate even in super-admin preview because it keys on sa_id
 * (the subject's employees.id), not the viewer's auth.
 */
export async function getSaCriticalIncidents(
  supabase: unknown,
  saEmployeeId: string,
): Promise<SaIncidentsSummary> {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const { data } = await (supabase as any)
    .from('sa_critical_incidents')
    .select('id, incident_ref, incident_type, risk_category, incident_date, is_resolved')
    .eq('sa_id', saEmployeeId)
    .is('deleted_at', null)
    .order('incident_date', { ascending: false })
    .limit(50)

  const rows = (data ?? []) as {
    id: string
    incident_ref: string | null
    incident_type: string | null
    risk_category: string | null
    incident_date: string | null
    is_resolved: boolean | null
  }[]

  return {
    open: rows.filter((r) => r.is_resolved === false).length,
    latest: rows.slice(0, 5).map((r) => ({
      id: r.id,
      ref: r.incident_ref ?? null,
      type: r.incident_type ?? null,
      risk: r.risk_category ?? null,
      dateIso: r.incident_date ?? null,
      resolved: !!r.is_resolved,
    })),
  }
}
