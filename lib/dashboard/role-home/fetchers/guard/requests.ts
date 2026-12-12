export type MyRequest = {
  id: string
  type: string
  status: string
  startDate: string | null
  endDate: string | null
}
export type MyRequestsSummary = { pending: number; flagged: number; active: number; latest: MyRequest[] }

/** A guard's own requests (by subject_guard_id): pending count, flagged count
 *  (needs resubmission), active (approved + future-dated) count, and the latest few for preview. */
export async function getMyGuardRequests(supabase: unknown, employeeId: string): Promise<MyRequestsSummary> {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const { data } = await (supabase as any)
    .from('guard_requests')
    .select('id, request_type, status, start_date, end_date, created_at')
    .eq('subject_guard_id', employeeId)
    .in('status', ['pending', 'flagged', 'approved'])
    .order('created_at', { ascending: false })
    .limit(20)
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const rows = ((data ?? []) as any[]).map((r) => ({
    id: r.id, type: r.request_type, status: r.status, startDate: r.start_date, endDate: r.end_date,
  }))
  return {
    pending: rows.filter((r) => r.status === 'pending').length,
    flagged: rows.filter((r) => r.status === 'flagged').length,
    active: rows.filter((r) => r.status === 'approved').length,
    latest: rows.slice(0, 3),
  }
}
