import type { AnomalyRule, AnomalyResult, AnomalyItem } from '../types'
import {
  getDetachmentsWithHeavyExpiredDocs,
  DOC201_EXPIRED_LOAD_THRESHOLD,
} from '@/lib/dashboard/doc201-expired-load'

const KEY = 'doc201-expired-load'
const LABEL = 'Detachments with heavy expired-docs load'
const DRILL = '/dashboard/admin/anomalies/doc201-expired-load'
const CLASSIFICATION = 'operations' as const

// A detachment whose expired-doc pile is mostly YEAR-PLUS lapses is not a
// renewal backlog, it is an abandoned one. Escalate those to 'danger' so they
// separate visually from sites that simply have a lot of recent expiries.
export const SEVERE_SHARE_DANGER = 0.5

// Detachments carrying a heavy load of expired 201 documents (neuro-psych,
// drug test, NBI/police/barangay clearance, APE, Chest PA, license expiry) —
// ranked by the doc201_expired_by_detachment RPC and thresholded at
// DOC201_EXPIRED_LOAD_THRESHOLD. A pile-up like this usually means renewals
// stalled site-wide rather than one guard slipping through; each item
// deep-links to that detachment's full 201 picture + chase-list PDF.
export const doc201ExpiredLoadRule: AnomalyRule = {
  key: KEY,
  label: LABEL,
  classification: CLASSIFICATION,

  async compute({ supabase, today }): Promise<AnomalyResult> {
    let rows
    try {
      rows = await getDetachmentsWithHeavyExpiredDocs(supabase, today)
    } catch {
      return {
        key: KEY,
        label: LABEL,
        classification: CLASSIFICATION,
        count: 0,
        severity: 'ok',
        items: [],
        drillHref: DRILL,
        unavailable: true,
      }
    }

    const items: AnomalyItem[] = rows.map((r) => {
      const severeShare = r.expiredDocs > 0 ? r.severeDocs / r.expiredDocs : 0
      return {
        id: r.detachmentId ?? 'unassigned',
        name: r.detachmentName,
        href: r.detachmentId
          ? `/dashboard/admin/deployment/expiring-files/detachment/${r.detachmentId}`
          : '/dashboard/admin/deployment/expiring-files',
        subText: `${r.expiredDocs} expired docs · ${r.severeDocs} lapsed 1y+ · ${r.guardsAffected} guards · worst ${r.worstDaysOverdue}d overdue`,
        severity: severeShare >= SEVERE_SHARE_DANGER ? 'danger' : 'warn',
      }
    })

    const count = items.length
    const severity = count === 0
      ? 'ok'
      : items.some((i) => i.severity === 'danger') ? 'danger' : 'warn'
    return {
      key: KEY,
      label: LABEL,
      classification: CLASSIFICATION,
      count,
      severity,
      items,
      drillHref: DRILL,
      subtitle:
        count > 0
          ? `≥${DOC201_EXPIRED_LOAD_THRESHOLD} expired 201 docs — chase renewals via the detachment page`
          : undefined,
    }
  },
}
