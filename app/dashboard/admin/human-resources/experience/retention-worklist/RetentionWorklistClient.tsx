'use client'
// app/dashboard/admin/human-resources/experience/retention-worklist/RetentionWorklistClient.tsx
// Two views over one dataset, toggled locally (same posture as the backfill
// worklist's kind switcher — `?scope=all` deep-links the initial view, but
// switching never re-runs the server round-trip):
//   Watched sites — one section per seed site, its supervisors named, its
//   first-90-day guards listed highest-risk-first. Kept even when empty:
//   "nothing to check right now" is part of the answer for a site on watch.
//   All sites — the company-wide flat list (a new hire outside the seed sites
//   can still walk), paged in clamped LOCAL state like Awol90Table.
import { useState } from 'react'
import Link from 'next/link'
import { Download } from 'lucide-react'
import ResponsiveTable, { type RTColumn } from '@/components/cards/responsive-table'
import { PhtDate } from '@/components/datetime/PhtDate'
import { Button } from '@/components/ui/button'
import { EmptyState } from '@/components/ui/empty-state'
import { Panel } from '@/components/ui/panel'
import { StatusChip } from '@/components/ui/status-chip'
import { cn } from '@/lib/utils'
import { TAP_MD } from '@/lib/ui/tap-target'
import { employeeStatusText } from '@/lib/employees'
import { AWOL_EXIT_REASON } from '@/lib/experience/awol90'
import { EARLY_EXIT_DAYS } from '@/lib/experience/early-attrition'
import { CHECK_IN_CRITICAL_DAYS, type RetentionGuardRow } from '@/lib/experience/retention-worklist'
import type { RetentionSite } from './data'

const PER_PAGE = 25
const EXPERIENCE_PATH = '/dashboard/admin/human-resources/experience'
const EXPORT_BASE = `${EXPERIENCE_PATH}/retention-worklist/export`
type Scope = 'high-churn' | 'all'

const profileHref = (id: string) => `/dashboard/admin/human-resources/employees/${id}`

// Criticality is carried by TEXT and an icon (the chip), not color alone (WCAG 1.4.1).
const criticalChip = (r: RetentionGuardRow) => (r.critical ? <StatusChip tone="danger">Critical</StatusChip> : null)
const watchedChip = (r: RetentionGuardRow) => (r.highChurn ? <StatusChip tone="warning" icon="attention">Watched site</StatusChip> : null)

/** Shared guard columns; the flat view appends site/supervisor columns. */
const baseColumns: RTColumn<RetentionGuardRow>[] = [
  { id: 'name', label: 'Name', card: 'name', thClassName: 'min-w-44', render: r => <Link href={profileHref(r.id)} className={cn(TAP_MD, 'inline-flex min-w-0 items-center break-words font-medium text-link hover:underline md:inline')}>{r.name}</Link> },
  { id: 'code', label: 'Code', card: 'code', tdClassName: 'whitespace-nowrap', render: r => r.code ?? '—', cardRender: r => r.code },
  { id: 'status', label: 'Status', render: r => employeeStatusText(r.status) },
  // cardLabel '': the card's fact line already says when they were hired.
  { id: 'hireDate', label: 'Hired', cardLabel: '', render: r => <PhtDate ymd={r.hireDate} className="tabular-nums" /> },
  {
    id: 'daysOnPost', label: `Day of ${EARLY_EXIT_DAYS}`, align: 'right', card: 'fact',
    render: r => (
      <span className="inline-flex items-center justify-end gap-2 whitespace-nowrap font-medium tabular-nums">
        Day {r.daysOnPost}
        {criticalChip(r)}
      </span>
    ),
    cardRender: r => <>Day {r.daysOnPost} of {EARLY_EXIT_DAYS} · hired <PhtDate ymd={r.hireDate} /></>,
  },
  // The Critical chip on the phone card's front (the table shows it beside the day).
  { id: 'critical', label: 'Critical', card: 'chip', tableHidden: true, render: criticalChip },
  { id: 'window', label: 'Watch window', render: r => r.window },
]

const flatColumns: RTColumn<RetentionGuardRow>[] = [
  ...baseColumns,
  {
    id: 'detachment', label: 'Detachment',
    render: r => (
      <span className="inline-flex flex-wrap items-center gap-2 break-words">
        {r.detachment}
        {watchedChip(r)}
      </span>
    ),
    cardRender: r => <span className="break-words">{r.detachment}</span>,
  },
  { id: 'watched', label: 'Watched site', card: 'chip', tableHidden: true, render: watchedChip },
  { id: 'client', label: 'Client', render: r => r.client ?? '—' },
  { id: 'supervisors', label: 'Supervisors', render: r => r.supervisors.length ? r.supervisors.join(', ') : '—' },
]

function CsvButton({ href, what, children }: { href: string; what: string; children: React.ReactNode }) {
  // Multiple CSV links per page — distinct accessible names (WCAG 2.4.4).
  return (
    <Button asChild variant="outline" className={TAP_MD}>
      {/* tap-ok: <Button asChild> merges TAP_MD onto this <a> via Radix Slot */}
      <a href={href} download aria-label={`Download ${what} CSV`}>
        <Download aria-hidden="true" />{children}
      </a>
    </Button>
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
    <section aria-label={site.unit.label}>
      <Panel
        as="div"
        title={site.unit.label}
        actions={
          <Link href={`${EXPERIENCE_PATH}?${sp.toString()}`}
            className={cn(TAP_MD, 'inline-flex items-center text-sm font-medium text-link hover:underline')}>
            {site.unit.earlyAwol} early AWOL{site.unit.earlyAwol === 1 ? '' : 's'} · {site.unit.hires} hire{site.unit.hires === 1 ? '' : 's'} (12 mo)
          </Link>
        }
      >
        <div className="mb-3 flex flex-wrap items-center gap-x-4 gap-y-1 text-sm text-muted-foreground">
          {site.client ? <span className="break-words">{site.client}</span> : null}
          {site.supervisors.length > 0
            ? <span className="break-words">Supervisor{site.supervisors.length === 1 ? '' : 's'}: {site.supervisors.join(', ')}</span>
            : <StatusChip tone="warning" icon="attention">No active supervisor assigned</StatusChip>}
        </div>
        {site.rows.length > 0
          ? (
            <>
              <p className="mb-2 text-sm text-muted-foreground">
                {site.rows.length} guard{site.rows.length === 1 ? '' : 's'} in their first {EARLY_EXIT_DAYS} days
                {critical > 0 && <> — <span className="font-medium text-danger-fg">{critical} in the critical first {CHECK_IN_CRITICAL_DAYS}</span></>}
              </p>
              <ResponsiveTable columns={baseColumns} rows={site.rows} rowKey={r => r.id} cardVariant="list" />
            </>
          )
          : (
            <EmptyState kind="nothing-yet" message={`No guards currently inside their first ${EARLY_EXIT_DAYS} days — nothing to check right now.`} />
          )}
      </Panel>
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
    { key: 'high-churn', label: 'Watched sites', count: watched.length },
    { key: 'all', label: 'All sites', count: rows.length },
  ]

  return (
    <div className="space-y-4">
      <div className="flex flex-wrap items-center justify-between gap-2">
        {/* Scope switcher — the worklist proper vs the company-wide net */}
        <div className="flex flex-wrap gap-2" role="group" aria-label="Worklist scope">
          {SCOPES.map(s => (
            <Button
              key={s.key}
              type="button"
              size="sm"
              variant={scope === s.key ? 'default' : 'outline'}
              aria-pressed={scope === s.key}
              onClick={() => { setScope(s.key); setPage(1) }}
              className={TAP_MD}
            >
              {s.label} · {s.count} guard{s.count === 1 ? '' : 's'}
            </Button>
          ))}
        </div>
        <div className="flex flex-wrap items-center gap-2">
          {scope === 'high-churn' && <CsvButton href={`${EXPORT_BASE}?type=sites`} what="site summary">Sites CSV</CsvButton>}
          <CsvButton
            href={scope === 'all' ? `${EXPORT_BASE}?scope=all` : EXPORT_BASE}
            what={scope === 'all' ? 'all-sites guard list' : 'watched-sites guard list'}
          >
            Guards CSV
          </CsvButton>
        </div>
      </div>

      {scope === 'high-churn'
        ? (
          sites.length > 0
            ? sites.map(site => (
              <SiteSection key={site.unit.id} site={site} trailing12From={trailing12From} today={today} />
            ))
            : (
              <Panel>
                <EmptyState
                  kind="nothing-yet"
                  message={<>No site has enough early AWOLs in the last 12 months to be on watch — switch to
                    &ldquo;All sites&rdquo; to see every guard in their first {EARLY_EXIT_DAYS} days.</>}
                />
              </Panel>
            )
        )
        : (
          <div className="space-y-3">
            <ResponsiveTable columns={flatColumns} rows={slice} page={page} rowKey={r => r.id} cardVariant="list"
              emptyState={<EmptyState kind="nothing-yet" message={`No guards are currently inside their first ${EARLY_EXIT_DAYS} days.`} />} />
            <div className="flex flex-wrap items-center justify-between gap-2 px-1 text-sm text-muted-foreground">
              <span>{rows.length} total</span>
              <span className="flex items-center gap-2">
                <Button type="button" size="sm" variant="outline" disabled={page <= 1} onClick={() => setPage(page - 1)} className={TAP_MD}>Prev</Button>
                <span>Page {page} / {pages}</span>
                <Button type="button" size="sm" variant="outline" disabled={page >= pages} onClick={() => setPage(page + 1)} className={TAP_MD}>Next</Button>
              </span>
            </div>
          </div>
        )}
    </div>
  )
}
