// app/dashboard/reports/securityassistant/soundoff/open-start.ts
// Single source for "does this SA have an open duty" — used by the new-soundoff
// page (banner) and submitSASoundoff (open-session + day-off guards). Matches
// the dashboard's start→next-end pairing: the latest Start is open iff no
// later End exists.

export type OpenSaStart = { id: string; submitted_at: string; shift: string | null; client_submission_id?: string | null }

export async function findOpenSaStart(
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  supabase: any,
  saId: string,
): Promise<{ openStart: OpenSaStart | null; closingEnd: OpenSaStart | null; latestStart: OpenSaStart | null }> {
  const { data: latestStart } = await supabase
    .from('sa_soundoffs')
    .select('id, submitted_at, shift, client_submission_id')
    .eq('sa_id', saId)
    .eq('type', 'start')
    .is('deleted_at', null)
    .order('submitted_at', { ascending: false })
    .limit(1)
    .maybeSingle()
  if (!latestStart) return { openStart: null, closingEnd: null, latestStart: null }
  const { data: laterEnd } = await supabase
    .from('sa_soundoffs')
    .select('id, submitted_at, shift')
    .eq('sa_id', saId)
    .eq('type', 'end')
    .gt('submitted_at', latestStart.submitted_at)
    .is('deleted_at', null)
    .order('submitted_at', { ascending: true })
    .limit(1)
    .maybeSingle()
  return laterEnd
    ? { openStart: null, closingEnd: laterEnd, latestStart }
    : { openStart: latestStart, closingEnd: null, latestStart }
}
