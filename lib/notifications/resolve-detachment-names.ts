import 'server-only'

/** detachment_id -> name for the given ids (deduped, blanks dropped). */
export async function resolveDetachmentNames(
  supabase: any,
  ids: (string | null | undefined)[],
): Promise<Record<string, string>> {
  const unique = [...new Set(ids.filter(Boolean))] as string[]
  if (!unique.length) return {}
  const { data } = await supabase.from('detachments').select('id, name').in('id', unique)
  const map: Record<string, string> = {}
  for (const d of data ?? []) map[d.id] = d.name
  return map
}

/** Fill facts.detachmentName / detachmentId from the row's detachment_id when
 *  PR3 didn't capture the name, so <NotificationFactsStrip> renders the chip. */
export async function enrichInboxRows(supabase: any, rows: any[]): Promise<any[]> {
  const nameMap = await resolveDetachmentNames(supabase, rows.map((r) => r.detachment_id))
  return rows.map((r) => {
    const facts = (r.payload?.facts ?? {}) as Record<string, any>
    const detName = facts.detachmentName ?? (r.detachment_id ? nameMap[r.detachment_id] : undefined)
    const detId = facts.detachmentId ?? r.detachment_id ?? undefined
    return {
      ...r,
      payload: {
        ...r.payload,
        facts: { ...facts, ...(detName ? { detachmentName: detName, detachmentId: detId } : {}) },
      },
    }
  })
}
