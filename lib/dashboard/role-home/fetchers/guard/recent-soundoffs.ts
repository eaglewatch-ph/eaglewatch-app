export type RecentSoundoff = {
  id: string
  type: string
  submittedAt: string
  detachmentName: string | null
}

/** A guard's most-recent sound-off events (raw, not paired). By guard_id. */
export async function getGuardRecentSoundoffs(
  supabase: unknown,
  employeeId: string,
  limit = 3,
): Promise<RecentSoundoff[]> {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const { data } = await (supabase as any)
    .from('guard_soundoffs')
    .select('id, type, submitted_at, detachments!detachment_id(name)')
    .eq('guard_id', employeeId)
    .is('deleted_at', null)
    .order('submitted_at', { ascending: false })
    .limit(limit)
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  return ((data ?? []) as any[]).map((r) => ({
    id: r.id,
    type: r.type,
    submittedAt: r.submitted_at,
    detachmentName: r.detachments?.name ?? null,
  }))
}
