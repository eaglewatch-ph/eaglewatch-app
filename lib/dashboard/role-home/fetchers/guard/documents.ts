import { diffDaysPHT } from '@/lib/datetime/pht'
import { getRequestTodayPHT } from '@/lib/datetime/request-now'
import {
  DOC201_EXPIRING_WINDOW_DAYS, DOC201_GRID_FULL_LABELS, DOC201_GRID_KEYS,
  DOC201_LESC_KEY, classifyExpiry, type Doc201GridKey,
} from '@/lib/doc201/expiry'
import { getDoc201TypeMap, getDoc201Records, getDoc201PendingSubmissions, doc201WindowStartIso } from '@/lib/doc201/read'

export type GuardHomeDoc = {
  key: Doc201GridKey
  label: string
  /** 'rejected' = renewal was rejected, needs re-filing (top priority). */
  kind: 'rejected' | 'expired' | 'expiring'
  daysLeft: number | null
}

export type GuardHomeDocs = { chases: GuardHomeDoc[]; pendingCount: number }

/** The guard-home nudge, on the SAME math as My Documents: the fixed 201 grid
 *  (7 doc types + LESC off employees.license_expiry_date), classifyExpiry's
 *  30-day window, pending submissions excluded from the chase list (already
 *  actioned), rejected ones surfaced FIRST (must re-file). */
export async function getGuardExpiringDocs(supabase: unknown, employeeId: string): Promise<GuardHomeDocs> {
  const today = getRequestTodayPHT()
  const rejectedSinceIso = doc201WindowStartIso(DOC201_EXPIRING_WINDOW_DAYS)
  const typeMap = await getDoc201TypeMap(supabase)
  const [records, subs, licRes] = await Promise.all([
    getDoc201Records(supabase, [employeeId], typeMap),
    getDoc201PendingSubmissions(supabase, [employeeId], rejectedSinceIso),
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    (supabase as any).from('employees').select('license_expiry_date').eq('id', employeeId).maybeSingle(),
  ])
  const expiryByKey = new Map<Doc201GridKey, string>()
  for (const r of records) {
    const prev = expiryByKey.get(r.docKey)
    if (!prev || r.expiryDate > prev) expiryByKey.set(r.docKey, r.expiryDate)
  }
  const lic = (licRes?.data?.license_expiry_date as string | null) ?? null
  if (lic) expiryByKey.set(DOC201_LESC_KEY, lic)
  const pendingKeys = new Set(subs.filter((s) => s.status === 'pending').map((s) => s.docKey))
  const rejectedKeys = new Set(subs.filter((s) => s.status === 'rejected').map((s) => s.docKey))
  const chases: GuardHomeDoc[] = []
  for (const key of DOC201_GRID_KEYS) {
    if (pendingKeys.has(key)) continue // already actioned — not a chase
    const expiry = expiryByKey.get(key) ?? null
    const state = expiry ? classifyExpiry(expiry, today) : null
    if (rejectedKeys.has(key)) {
      chases.push({ key, label: DOC201_GRID_FULL_LABELS[key], kind: 'rejected', daysLeft: expiry ? diffDaysPHT(today, expiry) : null })
    } else if (state === 'expired' || state === 'expiring') {
      chases.push({ key, label: DOC201_GRID_FULL_LABELS[key], kind: state, daysLeft: diffDaysPHT(today, expiry!) })
    }
  }
  // rejected first, then most-lapsed first
  chases.sort((a, b) =>
    (a.kind === 'rejected' ? -1 : 0) - (b.kind === 'rejected' ? -1 : 0) ||
    (a.daysLeft ?? 0) - (b.daysLeft ?? 0))
  return { chases, pendingCount: pendingKeys.size }
}
