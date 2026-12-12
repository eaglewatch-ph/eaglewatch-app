import { Suspense } from 'react'
import Link from 'next/link'
import { notFound } from 'next/navigation'
import { BackLink } from '@/components/nav/BackLink'
import { createClient } from '@/lib/supabase/server'
import { requireSaOrAdminPage } from '@/lib/auth'
import { buildSaScopeOr, noUirWindow, type NoUirDayRow } from '@/lib/uir/queue-filters'
import { UIR_SECTIONS, type UirSectionDef, type UirSectionKey } from '@/lib/uir/sections'
import { loadSectionUirRequirement, resolveShortfallScope, parseHistoryMonth, shiftHistoryMonth, guardMonthCells } from '@/lib/uir/shortfall-scope'
import { coveredReadGroups, mergeShortfallByDay } from '@/lib/uir/coverage-scope'
import MissedDaysMonthGrid from '@/components/uir/MissedDaysMonthGrid'
import { getRequestNow, getRequestTodayPHT } from '@/lib/datetime/request-now'
import { addDaysPHT, monthBoundsPHT, phtNowLocal } from '@/lib/datetime/pht'
import { Card, CardContent } from '@/components/ui/card'
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from '@/components/ui/table'
import ReportStatusBadge from '@/components/reports/ReportStatusBadge'
import { cn } from '@/lib/utils'
import { WIDE_PAGE } from '@/lib/ui/page-width'
import { TAP_MD } from '@/lib/ui/tap-target'
import { BreadcrumbName } from '@/components/nav/breadcrumbs/BreadcrumbContext'
import { requireSectionViewPage } from '@/lib/admin-rbac/require'
import { GuardCoachingSection } from './GuardCoachingSection'
import { UUID_RE } from '@/lib/uuid'
import FiledLateChip from '@/components/uir/FiledLateChip'

export const metadata = { title: 'Guard UIR History' }


export const revalidate = 30

const MONTH_NAMES = ['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December']
const monthName = (month: string) => `${MONTH_NAMES[Number(month.slice(5, 7)) - 1]} ${month.slice(0, 4)}`
const CALENDAR_FAILED_TEXT = "Couldn't load this month's calendar. Try again."
const CALENDAR_LEGEND = '✓ 2+ UIRs · 1 = one UIR · 0 = none · blank = no duty or not counted yet'

type CalendarState =
  | { kind: 'note'; text: string }
  | { kind: 'error' }
  | { kind: 'ready'; from: string; to: string; lastCountable: string; cells: ReturnType<typeof guardMonthCells>['cells']; shortDays: number; none: number; one: number }

/** The guard's month of missed UIR days, on the section's own scope, covered sites and ownership rule (see guardMonthCells). */
async function loadGuardCalendar(
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  supabase: any, access: Awaited<ReturnType<typeof requireSaOrAdminPage>>, section: UirSectionDef, guardId: string, month: string, lastCountable: string,
): Promise<CalendarState> {
  // Decided from the section's clients, NOT the viewer's scope: an SA with no sites here must not read "UIRs aren't required".
  const req = await loadSectionUirRequirement(supabase, section)
  if (req.required.length === 0) return { kind: 'note', text: `UIRs aren't required for ${section.label}.` }
  const scope = await resolveShortfallScope(supabase, access, section)
  if (!scope.ok) return { kind: 'error' }
  if (scope.ownStoreIds.length + scope.ownDetIds.length + scope.coveredIds.length === 0) return { kind: 'note', text: `No ${section.label} sites in your scope.` }
  const bounds = monthBoundsPHT(month) // `to` is the first of the NEXT month
  const monthEnd = addDaysPHT(bounds.to, -1)
  const to = monthEnd < lastCountable ? monthEnd : lastCountable
  if (bounds.from > to) return { kind: 'ready', from: bounds.from, to: monthEnd, lastCountable, cells: new Map(), shortDays: 0, none: 0, one: 0 }
  const read = async (storeIds: string[], detIds: string[], from: string, end: string): Promise<NoUirDayRow[]> => {
    const { data, error } = await supabase.rpc('uir_shortfall_by_day', {
      p_store_ids: storeIds, p_detachment_ids: detIds, p_from: from, p_to: end, p_guard_id: guardId, ...scope.clientParams,
    })
    if (error) throw error
    return (data ?? []) as NoUirDayRow[]
  }
  try {
    const [own, ...covered] = await Promise.all([
      read(scope.ownStoreIds, scope.ownDetIds, bounds.from, to),
      ...coveredReadGroups(scope.covWindows, scope.coveredIds, bounds.from, to).map((g) => read([], g.detachmentIds, g.from, g.to)),
    ])
    const m = guardMonthCells(own, mergeShortfallByDay(covered))
    return { kind: 'ready', from: bounds.from, to: monthEnd, lastCountable, ...m }
  } catch (error) {
    console.error('[uir-history] guard calendar failed', { error })
    return { kind: 'error' }
  }
}

export default async function GuardUirHistoryPage({
  params,
  searchParams,
}: {
  params: Promise<{ guardId: string }>
  searchParams?: Promise<Record<string, string | string[] | undefined>>
}) {
  await requireSectionViewPage('reports-sa')
  const { guardId } = await params
  // A malformed id is a 404 before ANY query (it is interpolated into the scope filter and handed to the coaching read).
  if (!UUID_RE.test(guardId)) notFound()
  const access = await requireSaOrAdminPage()
  const supabase = await createClient()

  // Fetch guard info
  const { data: guardData } = await supabase
    .from('employees')
    .select('id, full_name, guard_code')
    .eq('id', guardId)
    .maybeSingle<{ id: string; full_name: string | null; guard_code: string | null }>()

  // Fetch UIRs for this guard
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  let uirQuery = (supabase as any)
    .from('guard_uirs')
    .select('id, uir_ref, incident_date, created_at, filed_at, review_status, risk_category, incident_type, store_id, stores(name), detachment_id, detachments(name)')
    .eq('guard_id', guardId)
    .is('deleted_at', null)
    .order('incident_date', { ascending: false })
    .limit(200)

  if (!access.isAdmin) {
    // Match by EITHER store or detachment — covers UIRs filed against a
    // detachment with store_id NULL.
    // Ordinary assignments by id + a head SA's whole client on client_id (buildSaScopeOr);
    // empty scope → zero-uuid sentinel.
    uirQuery = uirQuery.or(buildSaScopeOr(access))
  }

  const { data: uirData } = await uirQuery

  // Missed-days calendar: `section` (default McDonald's) and `month` (default: the month of the queue's default window, so on the 1st it opens
  // the month that just ended, never a blank new one).
  const sp = (await searchParams) ?? {}
  const one = (v: string | string[] | undefined) => (Array.isArray(v) ? v[0] : v)
  const rawSection = one(sp.section)
  const sectionKey: UirSectionKey = rawSection && Object.hasOwn(UIR_SECTIONS, rawSection) ? (rawSection as UirSectionKey) : 'mcdonalds'
  const section = UIR_SECTIONS[sectionKey]
  const defaultWindow = noUirWindow(undefined, undefined, getRequestTodayPHT(), Number(phtNowLocal(getRequestNow()).slice(11, 13)))
  const month = parseHistoryMonth(one(sp.month), defaultWindow.to) ?? defaultWindow.from.slice(0, 7)
  const calendar = await loadGuardCalendar(supabase, access, section, guardId, month, defaultWindow.to)
  const calHref = (key: UirSectionKey, m: string) => `?section=${key}&month=${m}`

  type UirRow = {
    id: string
    uir_ref: string | null
    incident_date: string | null
    created_at: string | null
    filed_at: string | null
    review_status: string | null
    risk_category: string | null
    incident_type: string | null
    store_id: string | null
    stores: { name: string } | null
    detachment_id: string | null
    detachments: { name: string } | null
  }

  const uirs = ((uirData ?? []) as unknown as UirRow[])

  const totalUirs = uirs.length
  const approvedCount = uirs.filter((u) => u.review_status === 'approved').length
  const pendingCount = uirs.filter((u) => u.review_status === 'pending').length
  const revisionOrRejectedCount = uirs.filter(
    (u) => u.review_status === 'for_revision' || u.review_status === 'rejected'
  ).length

  const stats = [
    { label: 'Total UIRs', value: totalUirs, color: 'text-gray-900' },
    { label: 'Approved', value: approvedCount, color: 'text-green-600' },
    { label: 'Pending', value: pendingCount, color: 'text-gray-600' },
    { label: 'For Revision / Rejected', value: revisionOrRejectedCount, color: 'text-amber-600' },
  ]

  const guardName = guardData?.full_name ?? 'Unknown Guard'
  const guardCode = guardData?.guard_code ?? null

  return (
    <div className={cn(WIDE_PAGE, 'py-6 space-y-6')}>
      <BreadcrumbName value={guardId} label={guardData?.full_name} />
      {/* Header */}
      <div className="flex items-start justify-between gap-4">
        <div>
          <h1 className="text-2xl font-bold text-gray-900">
            {guardName}
            {guardCode && (
              <span className="ml-2 text-base font-normal text-gray-500">({guardCode})</span>
            )}
          </h1>
          <p className="text-sm text-gray-500 mt-0.5">UIR submission history</p>
        </div>
        <BackLink href="/dashboard/reports/securityassistant/uir/compliance">Back to Compliance</BackLink>
      </div>

      {/* Summary stats */}
      <div className="grid grid-cols-2 sm:grid-cols-4 gap-3">
        {stats.map((s, i) => (
          <Card key={`${i}:${s.label}`}>
            <CardContent className="p-4">
              <p className="text-xs text-gray-500">{s.label}</p>
              <p className={`text-3xl font-bold mt-1 ${s.color}`}>{s.value}</p>
            </CardContent>
          </Card>
        ))}
      </div>

      {/* Missed UIR days: one guard, one month, in one client section */}
      <section aria-label="Missed UIR days" className="bg-white border border-gray-200 rounded-xl p-4 space-y-3">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <h2 className="text-sm font-semibold text-gray-900">All {section.label} sites, {monthName(month)}</h2>
          <nav aria-label="Section" className="flex flex-wrap gap-2 text-xs">
            {Object.values(UIR_SECTIONS).map((s) => (
              <Link key={s.key} href={calHref(s.key, month)} aria-current={s.key === sectionKey ? 'page' : undefined}
                className={cn(TAP_MD, 'inline-flex items-center rounded border px-2', s.key === sectionKey ? 'bg-gray-900 text-white border-gray-900' : 'text-blue-600 border-gray-300')}>
                {s.label}
              </Link>
            ))}
          </nav>
        </div>
        {calendar.kind === 'note' ? (
          <p className="text-sm text-gray-600">{calendar.text}</p>
        ) : calendar.kind === 'error' ? (
          <p role="alert" className="text-sm text-amber-800">{CALENDAR_FAILED_TEXT}</p>
        ) : (
          <>
            <div className="flex items-center gap-3 text-xs">
              <Link href={calHref(sectionKey, shiftHistoryMonth(month, -1))} className={cn(TAP_MD, 'inline-flex items-center text-blue-600')}>← Previous month</Link>
              {`${shiftHistoryMonth(month, 1)}-01` <= calendar.lastCountable ? (
                <Link href={calHref(sectionKey, shiftHistoryMonth(month, 1))} className={cn(TAP_MD, 'inline-flex items-center text-blue-600')}>Next month →</Link>
              ) : null}
            </div>
            <p className="text-sm text-gray-800">
              {calendar.shortDays === 0
                ? `No short days in ${monthName(month)}`
                : `${calendar.shortDays} short days in ${monthName(month)}: ${calendar.none} with none, ${calendar.one} with one`}
            </p>
            <MissedDaysMonthGrid from={calendar.from} to={calendar.to} lastCountable={calendar.lastCountable} days={calendar.cells} mode="guard"
              hrefFor={(d) => `/dashboard/reports/securityassistant/uir/guards/${guardId}/day/${d}`} />
            <p className="text-[11px] text-gray-500">{CALENDAR_LEGEND}. Covered-site days open view-only.</p>
          </>
        )}
      </section>

      {/* AI grammar coaching — staff only; renders nothing for an empty / denied result */}
      <Suspense fallback={null}>
        <GuardCoachingSection guardId={guardId} />
      </Suspense>

      {/* UIRs table */}
      <div className="bg-white border border-gray-200 rounded-xl overflow-x-auto">
        <Table>
          <TableHeader>
            <TableRow className="bg-gray-50 text-xs text-gray-600">
              <TableHead className="font-medium">#</TableHead>
              <TableHead className="font-medium">Incident Date</TableHead>
              <TableHead className="font-medium">UIR Ref</TableHead>
              <TableHead className="font-medium">Detachment</TableHead>
              <TableHead className="font-medium">Risk</TableHead>
              <TableHead className="font-medium">Status</TableHead>
              <TableHead className="font-medium">View</TableHead>
            </TableRow>
          </TableHeader>
          <TableBody>
            {uirs.length === 0 ? (
              <TableRow>
                <TableCell colSpan={7} className="px-4 py-10 text-center text-sm text-gray-400">
                  No UIRs found for this guard.
                </TableCell>
              </TableRow>
            ) : (
              uirs.map((u, i) => (
                <TableRow key={u.id} className="hover:bg-gray-50">
                  <TableCell className="text-gray-400 text-xs">{i + 1}</TableCell>
                  <TableCell className="text-gray-600 text-xs whitespace-nowrap">
                    {u.incident_date
                      ? new Date(u.incident_date).toLocaleDateString('en-PH', {
                          dateStyle: 'medium', timeZone: 'Asia/Manila',
                        })
                      : '—'}
                    <FiledLateChip incidentAt={u.incident_date} filedAt={u.filed_at} createdAt={u.created_at} className="ml-1" />
                  </TableCell>
                  <TableCell className="text-gray-700 text-xs font-mono">
                    {u.uir_ref ?? '—'}
                  </TableCell>
                  <TableCell className="text-gray-600 text-xs">
                    {u.detachments?.name ?? u.stores?.name ?? '—'}
                  </TableCell>
                  <TableCell>
                    {u.risk_category ? (
                      <span className="text-xs capitalize text-gray-700">{u.risk_category}</span>
                    ) : (
                      <span className="text-gray-400 text-xs">—</span>
                    )}
                  </TableCell>
                  <TableCell>
                    {u.review_status ? (
                      <ReportStatusBadge value={u.review_status} />
                    ) : (
                      <span className="text-gray-400 text-xs">—</span>
                    )}
                  </TableCell>
                  <TableCell>
                    {/* Same shape as UirComplianceDashboard's View column and the same
                        answer: no card view at any width and a `<TableRow>` with no
                        handler, so this link is the only way into the UIR. `TAP_MD` +
                        the inline-box triple — 14.13 → 44px at 390, byte-identical at
                        1024 (`e2e/tap-targets/density-exemption-probe.mjs`). */}
                    <Link
                      href={`/dashboard/reports/securityassistant/uir/${u.id}`}
                      className={`text-xs text-blue-600 hover:text-blue-700 font-medium inline-flex items-center md:inline ${TAP_MD}`}
                    >
                      View →
                    </Link>
                  </TableCell>
                </TableRow>
              ))
            )}
          </TableBody>
        </Table>
      </div>
    </div>
  )
}
