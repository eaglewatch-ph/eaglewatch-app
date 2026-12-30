// When HR's tracker sheet was last uploaded on the "Originals received" card, from the audit log: a run writes one
// 'doc201.originals_import.chunk' row per chunk, all with resource_id = the run's import id. Server only (service role).

import * as Sentry from '@sentry/nextjs'
import { fetchAllRows } from '@/lib/dashboard/fetch-all-rows'

const ACTION = 'doc201.originals_import.chunk'
const RESOURCE = 'doc201_hard_copy_receipts'

/** null = never uploaded (or purged from the log); 'failed' = the log could not be read, which is not the same thing. */
export type OriginalsLastUpload = { at: string; by: string | null; marked: number } | 'failed' | null

export async function loadOriginalsLastUpload(admin: any): Promise<OriginalsLastUpload> {
  const chunks = () => admin.from('audit_log').select('id, resource_id, created_at, actor_id, actor_email, metadata')
    .eq('action', ACTION).eq('resource_type', RESOURCE)
  try {
    const { data: newest, error } = await chunks().order('created_at', { ascending: false }).limit(1).maybeSingle()
    if (error) throw error
    if (!newest) return null
    // Every chunk of that run, however many: a partial sum would read as fewer papers marked.
    const run = await fetchAllRows<{ metadata: { marked?: unknown } | null }>(() => chunks().eq('resource_id', newest.resource_id))
    const marked = run.reduce((sum, r) => sum + (Number(r.metadata?.marked) || 0), 0)
    let by: string | null = newest.actor_email
    if (newest.actor_id) {
      const { data: profile, error: nameError } = await admin.from('profiles').select('full_name').eq('id', newest.actor_id).maybeSingle()
      // The name is a nicety: the e-mail the log kept still says who.
      if (nameError) console.warn('[doc201 originals] uploader name read failed', { code: nameError.code })
      by = profile?.full_name || by
    }
    return { at: newest.created_at, by, marked }
  } catch (err) {
    console.error('[doc201 originals] last upload read failed', err instanceof Error ? err : undefined)
    Sentry.addBreadcrumb({ category: 'action.rejected', message: 'doc201-originals:last-upload', level: 'error' })
    return 'failed'
  }
}
