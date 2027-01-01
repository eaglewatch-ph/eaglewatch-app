// lib/sa-payroll/day-reviewers.ts
//
// Who ticked which day of a DMC (names + times), for the payroll print page and the day print form. Server-side: reads
// sa_payroll_day_reviews with the service role (the table is admin-tier only under RLS), so the CALLER must have decided the viewer is
// allowed (loadPrintReviewers does that with `elevated`).
import { formatPhtDateTime } from '@/lib/datetime/pht-datetime'
import { loadDayReviewsForDmc } from '@/lib/sa-payroll/day-reviews-read'

export type ReviewerLine = { userId: string; name: string; at: string }
/**
 * Display names for the ticking admins. The queue page's loadReviewerNames swallows a failed read (an unnamed reviewer just reads
 * "Reviewer" there), which would make a failed read here indistinguishable from an unnamed profile; so this read reports failure
 * (null) and the caller shows "Reviewer record unavailable". Same label chain as loadReviewerNames. Distinct ticking admins are
 * far below the 100-UUID `.in` cap.
 */
async function readReviewerNames(
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  admin: any,
  ids: string[],
): Promise<Record<string, string> | null> {
  const unique = [...new Set(ids.filter(Boolean))]
  if (unique.length === 0) return {}
  try {
    // pii-read: service-role — callers pass the service-role client behind their own gate
    const { data, error } = await admin.from('profiles').select('id, full_name, first_name, last_name, email').in('id', unique)
    if (error) {
      console.error('[sa-payroll print] reviewer names read failed', { error })
      return null
    }
    const out: Record<string, string> = {}
    for (const p of data ?? []) {
      out[p.id] = (p.full_name ?? '').trim() || [p.first_name, p.last_name].filter(Boolean).join(' ').trim() || p.email || 'Reviewer'
    }
    return out
  } catch (e) {
    console.error('[sa-payroll print] reviewer names read threw', { error: e })
    return null
  }
}

export type ReviewersByDate = { ok: true; byDate: Map<string, ReviewerLine[]> } | { ok: false }

export async function loadReviewerLines(
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  admin: any,
  dmcId: string,
  opts: { approverId: string | null },
): Promise<ReviewersByDate> {
  let rows
  try {
    rows = await loadDayReviewsForDmc(admin, dmcId)   // throws on a read error
  } catch (e) {
    console.error('[sa-payroll print] day reviews read failed', { recordId: dmcId, error: e })
    return { ok: false }
  }
  const names = await readReviewerNames(admin, rows.map((r) => r.reviewedBy))
  if (!names) return { ok: false }
  const byDate = new Map<string, ReviewerLine[]>()
  for (const r of rows) {
    const list = byDate.get(r.workDate) ?? []
    list.push({ userId: r.reviewedBy, name: names[r.reviewedBy] ?? 'Reviewer', at: r.reviewedAt })
    byDate.set(r.workDate, list)
  }
  for (const list of byDate.values()) {
    list.sort((a, b) => {
      const ap = a.userId === opts.approverId ? 0 : 1
      const bp = b.userId === opts.approverId ? 0 : 1
      return ap - bp || a.at.localeCompare(b.at) || a.userId.localeCompare(b.userId)
    })
  }
  return { ok: true, byDate }
}

export type PrintReviewers =
  | { shown: false }
  | { shown: true; ok: false }
  | { shown: true; ok: true; byDate: Record<string, { name: string; time: string }[]> }

export async function loadPrintReviewers(args: {
  elevated: boolean
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  admin: any | null
  dmcId: string
  approverId: string | null
}): Promise<PrintReviewers> {
  if (!args.elevated) return { shown: false }
  if (!args.admin) return { shown: true, ok: false }
  const r = await loadReviewerLines(args.admin, args.dmcId, { approverId: args.approverId })
  if (!r.ok) return { shown: true, ok: false }
  const byDate: Record<string, { name: string; time: string }[]> = {}
  for (const [date, lines] of r.byDate) byDate[date] = lines.map((l) => ({ name: l.name, time: formatPhtDateTime(l.at, 'medium') }))
  return { shown: true, ok: true, byDate }
}

/** undefined = no row (viewer may not see it); null = "Reviewer record unavailable"; a record = the row. */
export function reviewersViewProp(p: PrintReviewers): Record<string, { name: string; time: string }[]> | null | undefined {
  if (!p.shown) return undefined
  return p.ok ? p.byDate : null
}
