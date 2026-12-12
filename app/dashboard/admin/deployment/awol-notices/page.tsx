import Link from 'next/link'
import { PageHeading } from '@/components/ui/page-heading'
import { LoadFailedAlert } from '@/components/ui/load-failed-alert'
import { Button } from '@/components/ui/button'
import { cn } from '@/lib/utils'
import { WIDE_PAGE } from '@/lib/ui/page-width'
import { createClient } from '@/lib/supabase/server'
import { createAdminClient } from '@/lib/supabase/admin'
import { loadPriorAwolCounts } from '@/lib/awol/repeat-awol'
import { getAwolTabHintForGuard, type AwolTabHint } from '@/lib/awol/links'
import { getPendingRbtdsForGuards } from '@/lib/movements/links'
import ReviewConfirmClient from './ReviewConfirmClient'
import { AwolNewItemsBanner } from './AwolNewItemsBanner'
import { getAwolSettings } from '@/lib/awol/settings'
import { resolveDmcGate, type DmcGatePolicy } from '@/lib/awol/dmc-gate'
import { selectInChunksStrict } from '@/lib/supabase/chunked-in'
import { loadEmployeePii } from '@/lib/employees/pii-lookup'
import { phtDateOf } from '@/lib/datetime/pht'
import { classifyFiling } from '@/lib/awol/resumed-filing'
import { TAP_MD } from '@/lib/ui/tap-target'
import { getRequestTodayPHT } from '@/lib/datetime/request-now'
import { getAdminAccess, canEditSection } from '@/lib/admin-rbac/access'

export const metadata = { title: 'AWOL Notices — Review' }

const SIDE_CHECK_ORDER = ['attendance since the case opened', 'earlier AWOL cases', 'missing DMC periods', 'back-to-duty requests', 'DMC rule']

function ReviewHeading() {
  return (
    <PageHeading
      className="mb-4"
      title="AWOL notices — Review"
      caption="Guards the system thinks are AWOL. Check each one, then confirm to start the letters."
      secondary={(
        <Button variant="outline" asChild className={TAP_MD}>
          <Link href="/dashboard/admin/deployment/awol-notices/backfill" className={TAP_MD}>AWOL guards with no case</Link>
        </Button>
      )}
    />
  )
}

export default async function AwolReviewPage({
  searchParams,
}: {
  searchParams: Promise<{ employeeId?: string }>
}) {
  const { employeeId } = await searchParams
  // Every action behind the page's buttons gates on requireAdminSectionEdit('deployment'),
  // so view-only admins get the data without the controls. awol-notices/layout.tsx
  // already guarantees an admin, so the bare form is the right narrowing.
  const canEdit = canEditSection(await getAdminAccess(), 'deployment')
  const sb: any = await createClient()
  const { data: cases, error: casesError, status: casesStatus } = await sb
    .from('awol_cases')
    // The phone number and mailing address used to ride along in this embed.
    // They are closed to `authenticated` by the employees column grant, so they
    // are fetched separately with the service-role client below — the
    // awol_cases query itself stays on the session client so RLS still applies.
    .select('id, employee_id, detachment_id, last_duty_date, created_at, hold_state, detection_reason, period_code, employees(full_name, guard_code, status), detachments!detachment_id(name)')
    .is('closed_at', null)
    .is('confirmed_at', null)
    .order('last_duty_date', { ascending: true })

  // A failed candidate read is a failure, never "No AWOL candidates right now": say so (with Retry) in place of the list.
  // An error-less status 0 reply never reached the server (same contract as lib/supabase/chunked-in.ts), also a failed read.
  if (casesError || casesStatus === 0) {
    console.error('[awol/review] candidates', { error: casesError ?? 'Request never reached the server' })
    return (
      <div className={cn(WIDE_PAGE, 'py-4 md:py-6')}>
        <AwolNewItemsBanner mode="review" />
        <ReviewHeading />
        <div className="mt-4"><LoadFailedAlert what="the AWOL candidates" /></div>
      </div>
    )
  }

  const candIds = Array.from(
    new Set((cases ?? []).map((c: any) => c.employee_id as string | null).filter(Boolean)),
  ) as string[]

  // The side checks only add flags to rows: if one fails the list still shows, with one warning naming it. The attendance
  // check also hides its own labels (below), because a wrong label ("Never filed DTR") invites a wrong confirm.
  const sideChecksFailed: string[] = []
  const sideCheck = <T,>(what: string, run: Promise<T>, fallback: T): Promise<T> =>
    run.catch((e) => {
      console.error('[awol/review] side check failed', { check: what, error: e })
      sideChecksFailed.push(what)
      return fallback
    })

  // Resumed-filing triage. One RPC for every candidate's latest DTR `present`
  // day — the per-guard helper (backfill-queries.ts:getLatestPresentDates) is
  // right for its own small population but would be ~20 round-trip waves here.
  // `.rpc()` POSTs its arguments, so the 193-uuid array is also immune to the
  // URL-length truncation an `.in()` of that size would hit.
  // Named-argument call (never positional — a positional RPC call resolves to a
  // different overload signature and comes back silently empty).
  const readLastPresent = async (): Promise<Map<string, string>> => {
    const byGuard = new Map<string, string>()
    if (!candIds.length) return byGuard
    const { data: lp, error: lpErr, status: lpStatus } = await sb.rpc('awol_last_present_dates', { p_guard_ids: candIds })
    if (lpErr) throw lpErr
    if (lpStatus === 0) throw new Error('Request never reached the server')
    for (const r of (lp ?? []) as { guard_id: string; last_present: string | null }[]) {
      if (r.last_present) byGuard.set(r.guard_id, r.last_present)
    }
    return byGuard
  }

  // Missing DMC period codes for every dmc_hold row — shown as "Waiting for signed DMC: …" and inside the warn-only confirm box.
  // Batched: detachments → payroll_periods → dmc_documents (3 chunked reads), then the pure resolveDmcGate per case.
  const readMissingPeriods = async (): Promise<Map<string, string[]>> => {
    const missing = new Map<string, string[]>()
    const holdRows = (cases ?? []).filter((c: any) => c.hold_state === 'dmc_hold' && c.detachment_id)
    if (!holdRows.length) return missing
    const detIds: string[] = Array.from(new Set(holdRows.map((c: any) => c.detachment_id as string)))
    const dets = await selectInChunksStrict<any>(detIds, (chunk) =>
      sb.from('detachments').select('id, batch_id').in('id', chunk))
    const batchByDet = new Map<string, string | null>(dets.map((d: any) => [d.id, d.batch_id ?? null]))
    const batchIds = Array.from(new Set(dets.map((d: any) => d.batch_id).filter(Boolean))) as string[]
    const periods = await selectInChunksStrict<any>(batchIds, (chunk) =>
      sb.from('payroll_periods').select('batch_id, period_code, start_date, end_date').in('batch_id', chunk))
    const periodsByBatch = new Map<string, any[]>()
    for (const p of periods) {
      const a = periodsByBatch.get(p.batch_id) ?? []
      a.push(p)
      periodsByBatch.set(p.batch_id, a)
    }
    // Service role, behind the 'deployment' gate of awol-notices/layout.tsx: dmc_documents' SELECT policy follows the manhour-dmc VIEW
    // right (#3175), and an admin barred from that section still needs the signed / not-signed status that holds the case. Only the
    // four status columns are read, never the sheet.
    const dmcAdmin: any = createAdminClient()
    const dmcs = await selectInChunksStrict<any>(detIds, (chunk) =>
      dmcAdmin.from('dmc_documents').select('detachment_id, period_code, signed_at, voided_at')
        .eq('period_type', 'payroll').in('detachment_id', chunk))
    const dmcsByDet = new Map<string, any[]>()
    for (const d of dmcs) {
      const a = dmcsByDet.get(d.detachment_id) ?? []
      a.push(d)
      dmcsByDet.set(d.detachment_id, a)
    }
    for (const c of holdRows) {
      const batchId = batchByDet.get(c.detachment_id) ?? null
      const gate = resolveDmcGate({
        lastDuty: c.last_duty_date,
        today: getRequestTodayPHT(),
        batchId,
        periods: batchId ? (periodsByBatch.get(batchId) ?? []) : [],
        dmcs: dmcsByDet.get(c.detachment_id) ?? [],
      })
      missing.set(c.id, gate.missingPeriods)
    }
    return missing
  }

  const [priorByGuard, lastPresentByGuard, missingByCase, rbtdMap, piiByGuard] = await Promise.all([
    sideCheck('earlier AWOL cases', loadPriorAwolCounts(sb, candIds), new Map<string, number>()),
    sideCheck('attendance since the case opened', readLastPresent(), null as Map<string, string> | null),
    sideCheck('missing DMC periods', readMissingPeriods(), null as Map<string, string[]> | null),
    sideCheck('back-to-duty requests', getPendingRbtdsForGuards(sb, candIds), new Map<string, { id: string; reviewStatus: string }>()),
    // Phone + mailing address for the queue rows and the confirm box. Read with the service-role client because the employees
    // column grant closes these to every signed-in user; this page is admin-gated by
    // awol-notices/layout.tsx -> requireAdminSection('deployment').
    loadEmployeePii(
      candIds,
      ['contact_number', 'address_street', 'address_barangay', 'address_city', 'address_postal_code'],
      "requireAdminSection('deployment') in awol-notices/layout.tsx",
    ),
  ])
  const todayStr = getRequestTodayPHT()

  const rows = (cases ?? []).map((c: any) => ({
    id: c.id,
    employeeId: c.employee_id,
    // null when the attendance read failed: the client then shows no attendance label, filter or bulk dismiss.
    filing: lastPresentByGuard
      ? classifyFiling({
          // created_at is a timestamptz; phtDateOf gives the PHT calendar day it
          // was opened on. Deliberately not last_duty_date — the sweep refreshes
          // that nightly, so the window would slide (see resumed-filing.ts).
          detectedOn: phtDateOf(c.created_at),
          lastPresent: lastPresentByGuard.get(c.employee_id) ?? null,
          today: todayStr,
        })
      : null,
    // The PHT day the CASE was opened — the anchor for "how long has this been
    // sitting here". Deliberately created_at, not last_duty_date: the sweep
    // refreshes last_duty_date nightly on unconfirmed cases, so an age derived
    // from it would reset every night and never show a backlog.
    openedOn: phtDateOf(c.created_at),
    detachmentId: c.detachment_id ?? null,
    name: c.employees?.full_name ?? '—',
    guardCode: c.employees?.guard_code ?? '',
    detachment: c.detachments?.name ?? '—',
    lastDuty: c.last_duty_date,
    holdState: c.hold_state as 'eligible' | 'dmc_hold' | 'no_attendance' | 'needs_attention',
    periodCode: c.period_code,
    detectionReason: c.detection_reason ?? null,
    priorCount: priorByGuard.get(c.employee_id) ?? 0,
    status: c.employees?.status ?? null,
    contactNumber: piiByGuard.get(c.employee_id)?.contact_number ?? null,
    addressStreet: piiByGuard.get(c.employee_id)?.address_street ?? null,
    addressBarangay: piiByGuard.get(c.employee_id)?.address_barangay ?? null,
    addressCity: piiByGuard.get(c.employee_id)?.address_city ?? null,
    addressPostal: piiByGuard.get(c.employee_id)?.address_postal_code ?? null,
    pendingRbtd: rbtdMap.get(c.employee_id) ?? null,
    // null = the DMC reads failed (the card says it could not check); the server re-derives the periods on confirm.
    missingPeriods: missingByCase ? (missingByCase.get(c.id) ?? []) : null,
  }))

  // Stale deep-link rescue: a movement linked here, but the guard's case is no
  // longer an unconfirmed candidate (confirmed → Active, or closed → Resolved).
  // Point at the tab where it actually lives instead of a dead-end empty state.
  let tabHint: AwolTabHint | null = null
  if (employeeId && !rows.some((r: any) => r.employeeId === employeeId)) {
    const hint = await getAwolTabHintForGuard(sb, employeeId)
    if (hint && hint.tab !== 'review') tabHint = hint
  }

  // The DMC rule only decides which confirm buttons show (the server re-reads it on every confirm). If it can't be read the list
  // still shows with the strict, cautious buttons and one warning naming the check, never silently as if it were the saved rule.
  const dmcGatePolicy = await sideCheck('DMC rule', getAwolSettings().then((s) => s.dmcGatePolicy), 'strict' as DmcGatePolicy)

  return (
    <div className={cn(WIDE_PAGE, 'py-4 md:py-6')}>
      <AwolNewItemsBanner mode="review" />
      <ReviewHeading />
      <ReviewConfirmClient
        rows={rows}
        focusEmployeeId={employeeId ?? null}
        tabHint={tabHint}
        dmcGatePolicy={dmcGatePolicy}
        today={todayStr}
        canEdit={canEdit}
        sideChecksFailed={[...sideChecksFailed].sort((a, b) => SIDE_CHECK_ORDER.indexOf(a) - SIDE_CHECK_ORDER.indexOf(b))}
      />
    </div>
  )
}
