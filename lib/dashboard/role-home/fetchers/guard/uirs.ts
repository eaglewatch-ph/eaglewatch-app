export type MyUirSummary = { pending: number; forRevision: number; total: number }

/** A guard's own UIR counts. guard_uirs scopes the submitter by
 *  submitted_by = auth user id (NOT employee id). Status = review_status. */
export async function getMyUirs(supabase: unknown, userId: string): Promise<MyUirSummary> {
  if (!userId) return { pending: 0, forRevision: 0, total: 0 }
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const { data } = await (supabase as any)
    .from('guard_uirs')
    .select('review_status')
    .eq('submitted_by', userId)
    .is('deleted_at', null)
    .limit(500)
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const rows = (data ?? []) as { review_status: string }[]
  return {
    pending: rows.filter((r) => r.review_status === 'pending').length,
    forRevision: rows.filter((r) => r.review_status === 'for_revision').length,
    total: rows.length,
  }
}
