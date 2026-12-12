'use client'
// app/dashboard/admin/human-resources/experience/retention-worklist/RetentionWorklistClient.tsx
// Two views over one dataset, toggled locally (same posture as the backfill
// worklist's kind switcher — `?scope=all` deep-links the initial view, but
// switching never re-runs the server round-trip):
//   High-churn sites — one section per seed site, its supervisors named, its
//   first-90-day guards listed highest-risk-first. Kept even when empty:
//   "nothing to check right now" is part of the answer for a site on watch.
//   All sites — the company-wide flat list (a new hire outside the seed sites
//   can still walk), paged in clamped LOCAL state like Awol90Table.
import { useState } from 'react'
import Link from 'next/link'
import { Download } from 'lucide-react'
import ResponsiveTable, { type RTColumn } from '@/components/cards/responsive-table'
import { cn } from '@/lib/utils'
import { TAP_MD } from '@/lib/ui/tap-target'
import { employeeStatusText } from '@/lib/employees'
import { AWOL_EXIT_REASON } from '@/lib/experience/awol90'
import type { RetentionGuardRow } from '@/lib/experience/retention-worklist'
import type { RetentionSite } from './data'

const PER_PAGE = 25
const EXPERIENCE_PATH = '/dashboard/admin/human-resources/experience'
const EXPORT_BASE = `${EXPERIENCE_PATH}/retention-worklist/export`
type Scope = 'high-churn' | 'all'

const profileHref = (id: string) => `/dashboard/admin/human-resources/employees/${id}`

function fmtDate(iso: string): string {
  return new Date(iso + 'T12:00:00Z').toLocaleDateString('en-PH', {
    year: 'numeric', month: 'short', day: 'numeric', timeZone: 'UTC',
  })
}

function statusLabel(status: string): string {
  return employeeStatusText(status)
}

function DayCell({ r }: { r: RetentionGuardRow }) {
  // Criticality is carried by TEXT (the pill), not color alone — color-blind
  // and screen-reader users must get the same per-row signal (WCAG 1.4.1);
  // the red styling is reinforcement.
  return (
    <span className={r.critical ? 'font-semibold text-red-600' : 'font-medium text-gray-700'}>
      Day {r.daysOnPost}
      {r.critical && (
        <span className="ml-1.5 rounded-full bg-red-100 px-1.5 py-0.5 text-[10px] font-medium text-red-700">critical</span>
      )}
    </span>
  )
}

/** Shared guard columns; the flat view appends site/supervisor columns. */
const baseColumns: RTColumn<RetentionGuardRow>[] = [
  { id: 'name', label: 'Name', card: 'primary', render: r => <Link href={profileHref(r.id)} className={cn('text-blue-600 hover:underline inline-flex items-center', TAP_MD)}>{r.name}</Link> },
  { id: 'code', label: 'Code', render: r => r.code ?? '—' },
  { id: 'status', label: 'Status', render: r => statusLabel(r.status) },
  { id: 'hireDate', label: 'Hired', render: r => fmtDate(r.hireDate) },
  { id: 'daysOnPost', label: 'Day of 90', align: 'right', render: r => <DayCell r={r} /> },
  { id: 'window', label: 'Watch window', render: r => r.window },
]

const flatColumns: RTColumn<RetentionGuardRow>[] = [
  ...baseColumns,
  {
    id: 'detachment', label: 'Detachment',
    render: r => (
      <span>
        {r.detachment}
        {r.highChurn && (
          <span className="ml-1.5 rounded-full bg-amber-100 px-1.5 py-0.5 text-[10px] font-medium text-amber-800">high churn</span>
        )}
      </span>
    ),
  },
  { id: 'client', label: 'Client', render: r => r.client ?? '—' },
  { id: 'supervisors', label: 'Supervisors', render: r => r.supervisors.length ? r.supervisors.join(', ') : '—' },
]

function CsvLink({ href, what, children }: { href: string; what: string; children?: React.ReactNode }) {
  // Multiple CSV links per page — distinct accessible names (WCAG 2.4.4).
  return (
    <a href={href} download aria-label={`Download ${what} CSV`}
      className={cn('inline-flex shrink-0 items-center gap-1.5 rounded-md border border-gray-300 bg-white px-2.5 py-1 text-xs font-medium text-gray-700 hover:bg-gray-50', TAP_MD)}>
      <Download className="size-3.5" aria-hidden />{children ?? 'CSV'}
    </a>
  )
}

function SiteSection({ site, trailing12From, today }: {
  site: RetentionSite; trailing12From: string; today: string
}) {
  // The site's 12-month early-AWOL leavers on the Experience Lost table —
  // the same composition the deep-dive's bars drill to.
  const sp = new URLSearchParams({
    detachment: site.unit.id, reason: AWOL_EXIT_REASON, tenure: 'lt90',
    from: trailing12From, to: today,
  })
  const critical = site.rows.filter(r => r.critical).length
  return (
    <section aria-label={site.unit.label} className="rounded-lg border bg-white p-4">
      <div className="mb-1 flex flex-wrap items-start justify-between gap-2">
        <div>
          <h3 className="text-sm font-semibold text-gray-800">{site.unit.label}</h3>
          <p className="text-xs text-gray-500">
            {site.client ? <>{site.client} · </> : null}
            {site.supervisors.length > 0
              ? <>Supervisor{site.supervisors.length === 1 ? '' : 's'}: {site.supervisors.join(', ')}</>
              : <span className="text-amber-700">No active supervisor assigned</span>}
          </p>
        </div>
        <Link href={`${EXPERIENCE_PATH}?${sp.toString()}`}
          className={cn('shrink-0 text-xs font-medium text-blue-600 hover:underline inline-flex items-center', TAP_MD)}>
          {site.unit.earlyAwol} early AWOL{site.unit.earlyAwol === 1 ? '' : 's'} · {site.unit.hires} hire{site.unit.hires === 1 ? '' : 's'} (12 mo)
        </Link>
      </div>
      {site.rows.length > 0
        ? (
          <>
            <p className="mb-2 text-xs text-gray-500">
              {site.rows.length} guard{site.rows.length === 1 ? '' : 's'} in their first 90 days
              {critical > 0 && <> — <span className="font-medium text-red-600">{critical} in the critical first 30</span></>}
            </p>
            <ResponsiveTable columns={baseColumns} rows={site.rows} rowKey={r => r.id} />
          </>
        )
        : (
          <p className="py-4 text-center text-sm text-gray-400">
            No guards currently inside their first 90 days — nothing to check right now.
          </p>
        )}
    </section>
  )
}

export function RetentionWorklistClient({ sites, rows, initialScope, trailing12From, today }: {
  sites: RetentionSite[]
  rows: RetentionGuardRow[]
  initialScope: Scope
  trailing12From: string
  today: string
}) {
  const [scope, setScope] = useState<Scope>(initialScope)
  const [rawPage, setPage] = useState(1)

  const watched = rows.filter(r => r.highChurn)
  const pages = Math.max(1, Math.ceil(rows.length / PER_PAGE))
  const page = Math.min(Math.max(1, rawPage), pages)
  const slice = rows.slice((page - 1) * PER_PAGE, page * PER_PAGE)

  const SCOPES: { key: Scope; label: string; count: number }[] = [
    { key: 'high-churn', label: 'High-churn sites', count: watched.length },
    { key: 'all', label: 'All sites', count: rows.length },
  ]

  return (
    <div className="space-y-4">
      <div className="flex flex-wrap items-center justify-between gap-2">
        {/* Scope switcher — the worklist proper vs the company-wide net */}
        <div className="flex flex-wrap gap-2" role="group" aria-label="Worklist scope">
          {SCOPES.map(s => (
            <button
              key={s.key}
              type="button"
              aria-pressed={scope === s.key}
              onClick={() => { setScope(s.key); setPage(1) }}
              className={cn(
                `rounded-lg border px-3 py-2 text-left text-sm ${
                  scope === s.key
                    ? 'border-indigo-500 bg-indigo-50 text-indigo-800'
                    : 'border-gray-200 bg-white text-gray-600 hover:border-gray-300'
                }`,
                TAP_MD,
              )}
            >
              <span className="font-medium">{s.label}</span>
              <span className="ml-2 text-xs text-gray-500">{s.count} guard{s.count === 1 ? '' : 's'}</span>
            </button>
          ))}
        </div>
        <div className="flex items-center gap-2">
          {scope === 'high-churn' && <CsvLink href={`${EXPORT_BASE}?type=sites`} what="site summary">Sites CSV</CsvLink>}
          <CsvLink
            href={scope === 'all' ? `${EXPORT_BASE}?scope=all` : EXPORT_BASE}
            what={scope === 'all' ? 'all-sites guard list' : 'high-churn guard list'}
          >
            Guards CSV
          </CsvLink>
        </div>
      </div>

      {scope === 'high-churn'
        ? (
          sites.length > 0
            ? sites.map(site => (
              <SiteSection key={site.unit.id} site={site} trailing12From={trailing12From} today={today} />
            ))
            : (
              <p className="rounded-lg border bg-white py-8 text-center text-sm text-gray-400">
                No site has enough early AWOLs in the last 12 months to be on watch — switch to
                &ldquo;All sites&rdquo; to see every guard in their first 90 days.
              </p>
            )
        )
        : (
          <div className="rounded-lg border bg-white p-4">
            <ResponsiveTable columns={flatColumns} rows={slice} rowKey={r => r.id}
              emptyState={<p className="py-6 text-center text-sm text-gray-400">No guards are currently inside their first 90 days.</p>} />
            <div className="flex items-center justify-between px-1 pt-2 text-sm text-gray-600">
              <span>{rows.length} total</span>
              <span className="flex items-center gap-2">
                <button disabled={page <= 1} onClick={() => setPage(page - 1)}
                  className={cn('rounded border px-2 py-1 disabled:opacity-40', TAP_MD)}>Prev</button>
                <span>Page {page} / {pages}</span>
                <button disabled={page >= pages} onClick={() => setPage(page + 1)}
                  className={cn('rounded border px-2 py-1 disabled:opacity-40', TAP_MD)}>Next</button>
              </span>
            </div>
          </div>
        )}
    </div>
  )
}
