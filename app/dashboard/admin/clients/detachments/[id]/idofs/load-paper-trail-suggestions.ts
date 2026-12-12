// app/dashboard/admin/clients/detachments/[id]/idofs/load-paper-trail-suggestions.ts — server-only.
//
// One-tap "Reported by" / "Received by" chips for the IDOF entry form: the
// people already named on this detachment's recent IDOF paper trail, most
// recent first. Read through the cookie client so RLS applies. A failed read
// degrades to empty lists (the chips are a convenience) and is logged — never
// thrown into the page render.
import 'server-only'
import { createClient } from '@/lib/supabase/server'

export type ReporterSuggestion = { employeeId: string | null; name: string }
export type ReceiverSuggestion = { employeeId: null; name: string }
export type PaperTrailSuggestions = {
  reporters: ReporterSuggestion[]
  receivers: ReceiverSuggestion[]
}

export type PaperTrailRow = {
  reported_by: string | null
  reported_by_employee_id: string | null
  received_by: string | null
}

const MAX_SUGGESTIONS = 6
const ROW_LIMIT = 100

const nameKey = (s: string) => s.trim().replace(/\s+/g, ' ').toLowerCase()

/**
 * Pure: rows MUST already be most-recent-first. Reporters dedupe on the
 * employee id when present, else on the case/space-insensitive name; blank
 * names are skipped; each list is capped at 6.
 */
export function dedupePaperTrail(rows: PaperTrailRow[]): PaperTrailSuggestions {
  const reporters: ReporterSuggestion[] = []
  const receivers: ReceiverSuggestion[] = []
  const seenReporters = new Set<string>()
  const seenReceivers = new Set<string>()

  for (const row of rows) {
    const reporter = (row.reported_by ?? '').trim().replace(/\s+/g, ' ')
    if (reporter && reporters.length < MAX_SUGGESTIONS) {
      const key = row.reported_by_employee_id ? `id:${row.reported_by_employee_id}` : `name:${nameKey(reporter)}`
      if (!seenReporters.has(key)) {
        seenReporters.add(key)
        reporters.push({ employeeId: row.reported_by_employee_id || null, name: reporter })
      }
    }
    const receiver = (row.received_by ?? '').trim().replace(/\s+/g, ' ')
    if (receiver && receivers.length < MAX_SUGGESTIONS) {
      const key = nameKey(receiver)
      if (!seenReceivers.has(key)) {
        seenReceivers.add(key)
        receivers.push({ employeeId: null, name: receiver })
      }
    }
    if (reporters.length >= MAX_SUGGESTIONS && receivers.length >= MAX_SUGGESTIONS) break
  }
  return { reporters, receivers }
}

export async function loadPaperTrailSuggestions(detachmentId: string): Promise<PaperTrailSuggestions> {
  const empty: PaperTrailSuggestions = { reporters: [], receivers: [] }
  try {
    const supabase = await createClient()
    const { data, error } = await supabase
      .from('idof_entries')
      .select('reported_by, reported_by_employee_id, received_by, created_at')
      .eq('detachment_id', detachmentId)
      // id breaks created_at ties so the order (and the 100-row cut) is stable (h17).
      .order('created_at', { ascending: false })
      .order('id', { ascending: false })
      .limit(ROW_LIMIT)
    if (error) {
      console.error('[idof-paper-trail] load failed', { detachmentId, code: error.code, error })
      return empty
    }
    return dedupePaperTrail((data ?? []) as PaperTrailRow[])
  } catch (err) {
    console.error('[idof-paper-trail] load threw', { detachmentId, error: err })
    return empty
  }
}
