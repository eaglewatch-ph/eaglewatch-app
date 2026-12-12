'use server'
import { requireDisciplineEditor } from '@/lib/admin-rbac/access'
import { fetchIasHistory, type IasHistoryEntry } from '@/lib/ias/history-query'

export async function loadIasHistory(iasId: string): Promise<{ ok: true; entries: IasHistoryEntry[] } | { ok: false; error: string }> {
  const gate = await requireDisciplineEditor()
  if (!gate.ok) return { ok: false, error: gate.error }
  return { ok: true, entries: await fetchIasHistory(iasId) }
}
