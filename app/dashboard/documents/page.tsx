// My Documents — self-scoped 201 view + self-service renewals (spec §2).
// Open to ANY portal account with a linked employee row (guard, SA,
// supervisor, admin); shows only the caller's own record. No employee row →
// friendly empty state, not a redirect.
import { createClient } from '@/lib/supabase/server'
import { redirect } from 'next/navigation'
import Link from 'next/link'
import { cn } from '@/lib/utils'
import { TAP_MD } from '@/lib/ui/tap-target'
import { getAuthUser, getMyEmployeeId } from '@/lib/auth'
import { diffDaysPHT } from '@/lib/datetime/pht'
import { classifyExpiry, DOC201_EXPIRING_WINDOW_DAYS, DOC201_GRID_KEYS, DOC201_GRID_FULL_LABELS, DOC201_LESC_KEY } from '@/lib/doc201/expiry'
import { getDoc201PendingSubmissions, doc201WindowStartIso } from '@/lib/doc201/read'
import { recordGuardPageView, GUARD_DOCUMENTS_PAGE_KEY } from '@/lib/page-views'
import MyDocumentsList, { type MyDocRow } from './MyDocumentsList'
import { getRequestTodayPHT } from '@/lib/datetime/request-now'
import { loadCopyStatus } from '@/lib/doc201/copy-status'
import { loadScanHistory } from '@/lib/doc201/copy-history'
import { groupCopyRows, cellKey, type ScanHistoryEntry } from '@/lib/doc201/copy-view'
import type { CopyStatusRow } from '@/lib/doc201/copy-badges'

export const metadata = { title: 'My Documents' }

export const dynamic = 'force-dynamic'

export default async function MyDocumentsPage() {
  const supabase = await createClient()
  // Local ES256 verification against the static JWKS, shared per request —
  // the same check every other read path in the app makes. This was the one
  // guard read that called the network-verifying auth.getUser(), so a page of
  // self-scoped SELECTs opened with a round trip to the auth service.
  const user = await getAuthUser()
  if (!user) redirect('/login')

  const employeeId = await getMyEmployeeId()
  if (!employeeId) {
    return (
      <div className="p-4 md:p-6 max-w-2xl">
        <h1 className="text-xl font-semibold text-gray-900 mb-2">My Documents</h1>
        <p className="text-sm text-gray-600 border border-dashed border-gray-200 rounded-lg p-6 text-center">
          Your account isn&apos;t linked to an employee record yet — please contact your supervisor or an admin.
        </p>
      </div>
    )
  }

  const today = getRequestTodayPHT()
  // Recently-rejected submissions show for the same 30-day window as every
  // other 201 surface — PHT-day-anchored (see expiring-files/page.tsx and
  // DocumentsTab.tsx for the same window, built the same way).
  const rejectedSince = doc201WindowStartIso(DOC201_EXPIRING_WINDOW_DAYS)

  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const sb = supabase as any
  // Funnel instrumentation (backlog #18) — a single cheap upsert that nothing
  // below reads, so it rides along with the page's own reads instead of being
  // a serial stage in front of them. Still awaited, never fire-and-forget:
  // bare floating promises in server components are the known Sentry-noise
  // pattern.
  const [{ data: emp }, { data: recs }, submissions] = await Promise.all([
    sb.from('employees').select('full_name, guard_code, license_expiry_date').eq('id', employeeId).maybeSingle(),
    sb.from('employee_document_records')
      .select('expiry_date, file_path, pending_renewal_id, document_types!document_type_id(key)')
      .eq('employee_id', employeeId),
    getDoc201PendingSubmissions(supabase, [employeeId], rejectedSince),
    recordGuardPageView(supabase, user.id, GUARD_DOCUMENTS_PAGE_KEY),
  ])

  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const recByKey = new Map<string, any>()
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  for (const r of (recs ?? []) as any[]) {
    const key = r.document_types?.key === 'security_license' ? DOC201_LESC_KEY : r.document_types?.key
    if (key) recByKey.set(key, r)
  }

  // The guard's own hard / soft copy status and previous scans (T9a). A failed read hides them; it never invents "missing".
  let copyByCell: Record<string, CopyStatusRow[]> = {}
  let scansByKey = new Map<string, ScanHistoryEntry[]>()
  try {
    const { data: typeRows } = await sb.from('document_types').select('id, key, label')
    const typeById = new Map<string, { key: string; label: string }>(((typeRows ?? []) as Array<{ id: string; key: string; label: string }>).map((t) => [t.id, t]))
    const [copyRows, scans] = await Promise.all([
      loadCopyStatus(supabase, { today, employeeIds: [employeeId], limit: 100 }),
      loadScanHistory(supabase, null, employeeId, (docKey, typeId) => {
        const raw = docKey ?? (typeId ? typeById.get(typeId)?.key : null) ?? ''
        const key = raw === 'security_license' ? DOC201_LESC_KEY : raw
        return { key, label: typeById.get(typeId ?? '')?.label ?? key }
      }),
    ])
    copyByCell = groupCopyRows(copyRows)
    for (const s of scans) scansByKey.set(s.docKey, [...(scansByKey.get(s.docKey) ?? []), s])
  } catch {
    copyByCell = {}
    scansByKey = new Map()
  }

  const pendingByKey = new Map(submissions.filter((s) => s.status === 'pending').map((s) => [s.docKey, s]))
  const rejectedByKey = new Map(submissions.filter((s) => s.status === 'rejected').map((s) => [s.docKey, s]))

  const unsortedRows: MyDocRow[] = DOC201_GRID_KEYS.map((docKey) => {
    const rec = recByKey.get(docKey)
    // LESC expiry lives on the employee row; its record (if any) is scan/stub.
    const expiry: string | null = docKey === DOC201_LESC_KEY
      ? (emp?.license_expiry_date ?? null)
      : (rec?.expiry_date ?? null)
    const pending = pendingByKey.get(docKey)
    const rejected = rejectedByKey.get(docKey)
    return {
      docKey,
      label: DOC201_GRID_FULL_LABELS[docKey],
      expiry,
      state: expiry ? classifyExpiry(expiry, today) : null,
      daysUntil: expiry ? diffDaysPHT(today, expiry) : null,
      hasRecordScan: !!rec?.file_path,
      pending: pending ? { id: pending.id, proposedExpiry: pending.proposedExpiry } : null,
      rejected: rejected ? { id: rejected.id, reason: rejected.rejectedReason, decidedAt: rejected.decidedAt ?? null } : null,
      copy: copyByCell[cellKey(employeeId, docKey)],
      scans: scansByKey.get(docKey),
    }
  })

  // Urgency order, matching the card's chip precedence — a guard nudged for
  // ~4 expired docs must see red cards first, not below the fold under Valid
  // ones. Ties keep DOC201_GRID_KEYS order (Array.prototype.sort is stable).
  const urgencyRank = (r: MyDocRow): number => {
    if (r.pending) return 3
    if (r.rejected) return 2
    if (r.state === 'expired') return 0
    if (r.state === 'expiring') return 1
    if (r.state === 'ok') return 5
    return 4 // not on file — worth filing, ahead of Valid
  }
  const rows = [...unsortedRows].sort((a, b) => urgencyRank(a) - urgencyRank(b))

  return (
    <div className="p-4 md:p-6 max-w-2xl space-y-4">
      <div>
        <h1 className="text-xl font-semibold text-gray-900">My Documents</h1>
        <p className="text-sm text-gray-500">
          {emp?.full_name}{emp?.guard_code ? <span className="font-mono"> · {emp.guard_code}</span> : null}
          {' — '}your documents and clearances on file with the office. Submit a renewal any time; an admin verifies it before your record updates.
        </p>
        {/* A guard's only in-app way to their own site history (#3061): the other pages that link to it are supervisor / admin pages. */}
        <Link href={`/dashboard/employees/${employeeId}/site-history`} className={cn('inline-flex items-center text-sm text-link hover:underline', TAP_MD)}>
          My site history
        </Link>
      </div>
      <MyDocumentsList rows={rows} employeeId={employeeId} employeeName={emp?.full_name ?? ''} today={today} />
    </div>
  )
}
