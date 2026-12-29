// "DAR is on but nothing has been filed": at most once per 7 days per site; the existing rows are the record.
import 'server-only'
import { notifySupervisors } from '@/lib/notifications/supervisor-notify'
import { loadDarSites } from './load'

/* eslint-disable @typescript-eslint/no-explicit-any */

const KIND = 'dar.getting_started'

export async function runGettingStarted(admin: any, now: Date): Promise<{ sent: number; failed: number }> {
  const since = new Date(now.getTime() - 7 * 86_400_000 + 3_600_000).toISOString()
  let sent = 0
  let failed = 0
  for (const site of (await loadDarSites(admin)).filter((s) => !s.started)) {
    try {
      const [rows, standIns, posts] = await Promise.all([
        admin.from('supervisor_notifications').select('id').eq('kind', KIND).eq('detachment_id', site.id).gte('created_at', since).limit(1),
        admin.from('admin_notifications').select('id').eq('type', KIND).eq('detachment_id', site.id).gte('created_at', since).limit(1),
        admin.from('detachment_posts').select('id').eq('detachment_id', site.id).eq('is_active', true).limit(1),
      ])
      if (rows.error || standIns.error || posts.error) throw new Error('getting-started read failed')
      if ((rows.data ?? []).length > 0 || (standIns.data ?? []).length > 0) continue
      const hasPosts = (posts.data ?? []).length > 0
      const res = await notifySupervisors({
        allFailed: 'queue', type: KIND, priority: 'low', detachmentId: site.id,
        title: `${site.name}: daily reports are on, none filed yet`,
        body: `The daily activity report is switched on for ${site.name}, but nothing has been filed. First step: ${hasPosts ? 'file today\u2019s report' : 'set up the site\u2019s posts'}.`,
        payload: { has_posts: hasPosts },
        strictLookup: true,
      })
      if (res.inAppExpected && !res.inAppWritten) failed++
      else if (res.inAppExpected) sent++
    } catch (e) {
      failed++
      console.error('[supervisor-daily-summary] getting-started notice failed', { detachmentId: site.id, error: e })
    }
  }
  return { sent, failed }
}
