import { MOVEMENT_LABEL } from '@/lib/movements/labels'
import { REQUEST_TYPE_LABEL } from '@/lib/guard-requests/types'
import { readFailed } from './read-status'

// Most recent activity for the StatusBanner's "Last action" line. We pull
// from the two highest-signal tables (movements + requests) in parallel
// and pick whichever wins on timestamp. Other event sources (sound-offs,
// inspections) are intentionally omitted — they're not "actions" in the
// employee-administration sense.
export async function getLastAction(
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  supabase: any,
  employeeId: string,
): Promise<{ action: { kind: 'movement' | 'request'; label: string; at: string } | null; failed: boolean }> {
  const [mvmt, req] = await Promise.all([
    supabase
      .from('guard_movement_reports')
      .select('movement_type, created_at')
      .eq('guard_id', employeeId)
      .order('created_at', { ascending: false })
      .limit(1)
      .maybeSingle(),
    supabase
      .from('guard_requests')
      .select('request_type, filed_at')
      .eq('subject_guard_id', employeeId)
      .order('filed_at', { ascending: false })
      .limit(1)
      .maybeSingle(),
  ])
  const candidates: { kind: 'movement' | 'request'; label: string; at: string }[] = []
  if (mvmt.data?.created_at) candidates.push({
    kind: 'movement',
    label: MOVEMENT_LABEL[mvmt.data.movement_type] ?? String(mvmt.data.movement_type).replace(/_/g, ' '),
    at: mvmt.data.created_at,
  })
  if (req.data?.filed_at) candidates.push({
    kind: 'request',
    label: (REQUEST_TYPE_LABEL as Record<string, string>)[req.data.request_type] ?? String(req.data.request_type).replace(/_/g, ' '),
    at: req.data.filed_at,
  })
  // A failed half can hide the newer of the two, so the line is flagged rather than shown as if it were the latest.
  const failed = readFailed(mvmt) || readFailed(req)
  if (candidates.length === 0) return { action: null, failed }
  candidates.sort((a, b) => b.at.localeCompare(a.at))
  return { action: candidates[0], failed }
}
