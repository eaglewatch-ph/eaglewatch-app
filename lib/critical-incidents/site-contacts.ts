// The site and company e-mail addresses of an incident's site. The incident itself is read on the caller's own client (which
// decides what they may see); only these contact fields are read by the server, for the sites that read returned.
import { createAdminClient } from '@/lib/supabase/admin'
import { selectAllInChunks } from '@/lib/supabase/chunked-in'

const SITE_CONTACTS =
  'id, email, client_email_recipients, client_id, clients(client_email_recipients, client_email_cc, client_email_bcc)'

type Site = { id: string } & Record<string, unknown>

/**
 * Adds the contact fields to `detachments` of an incident read (one row or many). Call it only after the screen's or action's
 * own gate. A failed contact read comes back as the read's `error` with no data, so nothing goes out with an empty list.
 */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
export async function withSiteContacts<R extends { data: any; error: any }>(res: R): Promise<R> {
  if (res.error || !res.data) return res
  const rows = (Array.isArray(res.data) ? res.data : [res.data]) as { detachments?: Site | null }[]
  const ids = [...new Set(rows.map((r) => r.detachments?.id).filter((id): id is string => !!id))]
  if (ids.length === 0) return res
  try {
    const sites = await selectAllInChunks<Site>(ids, (chunk) =>
      createAdminClient().from('detachments').select(SITE_CONTACTS).in('id', chunk))
    const byId = new Map(sites.map((s) => [s.id, s]))
    const merged = rows.map((r) => {
      if (!r.detachments) return r
      const contacts = byId.get(r.detachments.id)
      if (!contacts) throw new Error('site contacts missing for an incident')
      return { ...r, detachments: { ...r.detachments, ...contacts } }
    })
    return { ...res, data: Array.isArray(res.data) ? merged : merged[0] }
  } catch (error) {
    console.error('[critical-incident] site contacts read failed', { error })
    return { ...res, data: null, error: { message: 'Could not read the site contacts.' } }
  }
}
