// app/dashboard/reports/securityassistant/soundoff/open-start.ts
// Single source for "does this SA have an open duty" — used by the new-soundoff
// page (banner) and submitSASoundoff (open-session + day-off guards). Matches
// the dashboard's start→next-end pairing: the latest Start is open iff no
// later End exists. A failed read is `readFailed`, never "no open duty" or "still open" (#816).

export type OpenSaStart = { id: string; submitted_at: string; shift: string | null }

export async function findOpenSaStart(
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  supabase: any,
  saId: string,
): Promise<{ openStart: OpenSaStart | null; closingEnd: OpenSaStart | null; readFailed?: true }> {
  const { data: latestStart, error: startError, status: startStatus } = await supabase
    .from('sa_soundoffs')
    .select('id, submitted_at, shift')
    .eq('sa_id', saId)
    .eq('type', 'start')
    .is('deleted_at', null)
    .order('submitted_at', { ascending: false })
    .limit(1)
    .maybeSingle()
  if (startError || startStatus === 0) return { openStart: null, closingEnd: null, readFailed: true }
  if (!latestStart) return { openStart: null, closingEnd: null }
  const { data: laterEnd, error: endError, status: endStatus } = await supabase
    .from('sa_soundoffs')
    .select('id, submitted_at, shift')
    .eq('sa_id', saId)
    .eq('type', 'end')
    .gt('submitted_at', latestStart.submitted_at)
    .is('deleted_at', null)
    .order('submitted_at', { ascending: true })
    .limit(1)
    .maybeSingle()
  if (endError || endStatus === 0) return { openStart: null, closingEnd: null, readFailed: true }
  return laterEnd
    ? { openStart: null, closingEnd: laterEnd }
    : { openStart: latestStart, closingEnd: null }
}
