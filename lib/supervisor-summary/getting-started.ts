// "DAR is on but nothing has been filed": at most once per 7 PHT calendar days per site. The existing rows are the record; the
// atomic claim (the email throttle's table, keyed per site) stops two overlapping runs from both passing that read.
import 'server-only'
import { addDaysPHT, phtDateOf, phtDayBoundsUtc } from '@/lib/datetime/pht'
import { releaseEmailThrottle } from '@/lib/notifications/email-throttle'
import { notifySupervisors } from '@/lib/notifications/supervisor-notify'
import { loadDarSites } from './dar-sites'

/* eslint-disable @typescript-eslint/no-explicit-any */

const KIND = 'dar.getting_started'

export async function runGettingStarted(admin: any, now: Date): Promise<{ sent: number; failed: number }> {
  // A notice on PHT day D blocks until D+7: anything stamped from the start of day today-6 still counts.
  const since = phtDayBoundsUtc(addDaysPHT(phtDateOf(now.toISOString()), -6)).gteUtc
  const claimSeconds = Math.floor((now.getTime() - Date.parse(since)) / 1000)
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
      // The RPC itself, not claimEmailThrottle: that helper fails OPEN, and here a failed claim must send nothing.
      const key = `${KIND}:${site.id}`
      const claim = await admin.rpc('try_claim_email_throttle', { p_key: key, p_min_interval_seconds: claimSeconds })
      if (claim.error) throw new Error('getting-started claim failed')
      if (claim.data !== true) continue // another run has this site's week
      let written = false
      try {
        const res = await notifySupervisors({
          allFailed: 'queue', type: KIND, priority: 'low', detachmentId: site.id,
          title: `${site.name}: daily reports are on, none filed yet`,
          body: `The daily activity report is switched on for ${site.name}, but nothing has been filed. First step: ${hasPosts ? 'file today\u2019s report' : 'set up the site\u2019s posts'}.`,
          payload: { has_posts: hasPosts },
          strictLookup: true,
        })
        written = !res.inAppExpected || res.inAppWritten
        if (!written) failed++
        else if (res.inAppExpected) sent++
      } finally {
        // A failed send must not use up the week.
        if (!written) await releaseEmailThrottle(key)
      }
    } catch (e) {
      failed++
      console.error('[supervisor-daily-summary] getting-started notice failed', { detachmentId: site.id, error: e })
    }
  }
  return { sent, failed }
}
