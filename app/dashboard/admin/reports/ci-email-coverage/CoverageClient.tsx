'use client'

import { useId, useMemo, useState } from 'react'
import { formatTimestampDatePHT } from '@/lib/datetime/pht'
import {
  filterClientRows, filterSiteRows,
  type ClientCoverageRow, type SiteCoverageRow, type CoverageStats, type CoverageFilter,
} from '@/lib/reports/ci-coverage'
import { ClientEmailEditor, SiteEmailEditor } from './CoverageEditors'
import { cn } from '@/lib/utils'
import { TAP_MD, TAP_SELECT_MD } from '@/lib/ui/tap-target'

const PER_PAGE = 50

function fmtDate(iso: string | null): string {
  if (!iso) return '—'
  return formatTimestampDatePHT(iso, { month: 'short' })
}

function StatTile({ label, value, sub, tone }: { label: string; value: string; sub: string; tone: 'ok' | 'warn' | 'bad' }) {
  const toneCls = tone === 'ok' ? 'text-emerald-700' : tone === 'warn' ? 'text-amber-700' : 'text-red-700'
  return (
    <div className="rounded-lg border border-gray-200 bg-white px-4 py-3">
      <p className="text-xs font-medium text-gray-500">{label}</p>
      <p className={`text-2xl font-bold ${toneCls}`}>{value}</p>
      <p className="text-xs text-gray-400">{sub}</p>
    </div>
  )
}

function Dot({ ok }: { ok: boolean }) {
  // role="img" + aria-label on the dot itself (AllowanceStatusBadge pattern) —
  // a plain <span> has no implicit accessible name, so without this the
  // covered/missing state is color-only.
  return (
    <span
      className={`inline-block h-2.5 w-2.5 rounded-full ${ok ? 'bg-emerald-500' : 'bg-red-500'}`}
      aria-label={ok ? 'covered' : 'missing'}
      role="img"
    />
  )
}

function CoveragePills({ value, onChange }: { value: CoverageFilter; onChange: (v: CoverageFilter) => void }) {
  return (
    <div className="flex gap-1">
      {(['missing', 'covered', 'all'] as const).map((v) => (
        <button key={v} type="button" onClick={() => onChange(v)} aria-pressed={value === v}
          className={cn(`rounded-full px-3 py-1 text-xs font-medium border ${value === v ? 'bg-blue-600 text-white border-blue-600' : 'bg-white text-gray-600 border-gray-300 hover:bg-gray-50'}`, TAP_MD)}>
          {v === 'missing' ? 'Missing' : v === 'covered' ? 'Covered' : 'All'}
        </button>
      ))}
    </div>
  )
}

function Pager({ page, setPage, total }: { page: number; setPage: (n: number) => void; total: number }) {
  const pages = Math.max(1, Math.ceil(total / PER_PAGE))
  if (pages === 1) return null
  return (
    <div className="flex items-center justify-between text-xs text-gray-500 pt-2">
      <span>Page {page + 1} of {pages} · {total} rows</span>
      <div className="flex gap-2">
        <button type="button" disabled={page === 0} onClick={() => setPage(page - 1)} className={cn('rounded border px-2 py-1 disabled:opacity-40', TAP_MD)}>‹ Prev</button>
        <button type="button" disabled={page >= pages - 1} onClick={() => setPage(page + 1)} className={cn('rounded border px-2 py-1 disabled:opacity-40', TAP_MD)}>Next ›</button>
      </div>
    </div>
  )
}

export default function CoverageClient({ clientRows, siteRows, stats, canWrite, initialClientId }: {
  clientRows: ClientCoverageRow[]
  siteRows: SiteCoverageRow[]
  stats: CoverageStats
  canWrite: boolean
  initialClientId: string | null
}) {
  const initialClient = initialClientId ? clientRows.find((r) => r.id === initialClientId) : undefined
  const [tab, setTab] = useState<'companies' | 'sites'>('companies')
  const [cov, setCov] = useState<CoverageFilter>(initialClient?.covered ? 'all' : 'missing')
  const [q, setQ] = useState(initialClient?.name ?? '')
  const [clientFilter, setClientFilter] = useState('')
  const [page, setPage] = useState(0)
  const [expanded, setExpanded] = useState<string | null>(initialClient?.id ?? null)

  const filteredClients = useMemo(() => filterClientRows(clientRows, { cov, q }), [clientRows, cov, q])
  const filteredSites = useMemo(() => filterSiteRows(siteRows, { cov, q, client: clientFilter }), [siteRows, cov, q, clientFilter])
  // Single source of truth for "how many rows is the active tab showing" —
  // both the clamp below and <Pager> read this, so they can't disagree.
  const total = tab === 'companies' ? filteredClients.length : filteredSites.length
  // Clamp instead of reset-via-effect: `page` only goes stale when the
  // clientRows/siteRows PROPS shrink out from under it (an edit landing via
  // the safe refresh — Task 6). Clamping at render keeps the user near where
  // they were (e.g. still on page 2 of a now-shorter list) instead of
  // bouncing them back to page 1, and guarantees `pageRows`/<Pager> never see
  // a page number that produces an empty slice with no Prev/Next escape.
  const pages = Math.max(1, Math.ceil(total / PER_PAGE))
  const clampedPage = Math.min(page, pages - 1)

  const resetPage = () => setPage(0)
  // clientRows.id and siteRows.id come from different tables (clients vs
  // detachments), so a UUID collision between them is not a real risk — but
  // `expanded` is a single string shared across both tabs' row lists, and
  // switching tabs is the one moment it's cheap to keep it tidy: clear it so
  // a row never appears pre-expanded in a tab the user didn't open it from.
  const switchTab = (t: 'companies' | 'sites') => {
    setTab(t)
    setPage(0)
    setExpanded(null)
  }
  const exportHref = `/dashboard/admin/reports/ci-email-coverage/export?tab=${tab}&cov=${cov}&q=${encodeURIComponent(q)}&client=${clientFilter}`
  const clientOptions = useMemo(
    () => [...clientRows].sort((a, b) => a.name.localeCompare(b.name)),
    [clientRows],
  )

  return (
    <div className="space-y-4">
      <div className="grid grid-cols-1 sm:grid-cols-3 gap-3">
        <StatTile label="Companies set up" value={`${stats.clientsCovered} of ${stats.clientsTotal}`}
          sub="have at least one CI email address" tone={stats.clientsCovered === stats.clientsTotal ? 'ok' : 'bad'} />
        <StatTile label="Sites that can reach a client" value={`${stats.sitesReachable} of ${stats.sitesTotal}`}
          sub="resolve to at least one client To address" tone={stats.sitesReachable === stats.sitesTotal ? 'ok' : 'bad'} />
        <StatTile label="Incidents with nobody on file" value={`${stats.incidentsAtUncovered}`}
          sub={`of ${stats.incidentsTotal} filed at active sites`} tone={stats.incidentsAtUncovered === 0 ? 'ok' : 'warn'} />
      </div>

      <div className="flex flex-wrap items-center gap-2">
        <div className="flex rounded-lg border border-gray-300 overflow-hidden">
          {(['companies', 'sites'] as const).map((t) => (
            <button key={t} type="button" onClick={() => switchTab(t)}
              className={cn(`px-3 py-1.5 text-sm font-medium ${tab === t ? 'bg-blue-600 text-white' : 'bg-white text-gray-600 hover:bg-gray-50'}`, TAP_MD)}>
              {t === 'companies' ? `Companies (${filteredClients.length})` : `Sites (${filteredSites.length})`}
            </button>
          ))}
        </div>
        <CoveragePills value={cov} onChange={(v) => { setCov(v); resetPage() }} />
        <input type="search" value={q} onChange={(e) => { setQ(e.target.value); resetPage() }}
          placeholder={tab === 'companies' ? 'Search companies…' : 'Search sites or clients…'}
          className={cn('rounded-lg border-gray-300 text-base md:text-sm px-3 py-1.5 w-56', TAP_MD)} />
        {tab === 'sites' && (
          <select value={clientFilter} onChange={(e) => { setClientFilter(e.target.value); resetPage() }}
            className={cn('rounded-lg border-gray-300 text-base md:text-sm px-2 py-1.5', TAP_SELECT_MD)} aria-label="Filter by client">
            <option value="">All clients</option>
            {clientOptions.map((c) => <option key={c.id} value={c.id}>{c.name}</option>)}
          </select>
        )}
        <a href={exportHref} download
          className={cn('ml-auto inline-flex items-center rounded-lg border border-gray-300 px-3 py-1.5 text-sm text-gray-700 hover:bg-gray-50', TAP_MD)}>
          Export CSV
        </a>
      </div>

      {tab === 'companies' ? (
        <div className="space-y-1.5">
          {filteredClients.slice(clampedPage * PER_PAGE, (clampedPage + 1) * PER_PAGE).map((r) => (
            <ClientRow key={r.id} row={r} canWrite={canWrite}
              expanded={expanded === r.id} onToggle={() => setExpanded(expanded === r.id ? null : r.id)} />
          ))}
          {filteredClients.length === 0 && <p className="text-sm text-gray-400 py-6 text-center">No companies match.</p>}
        </div>
      ) : (
        <div className="space-y-1.5">
          {filteredSites.slice(clampedPage * PER_PAGE, (clampedPage + 1) * PER_PAGE).map((r) => (
            <SiteRow key={r.id} row={r} canWrite={canWrite}
              expanded={expanded === r.id} onToggle={() => setExpanded(expanded === r.id ? null : r.id)} />
          ))}
          {filteredSites.length === 0 && <p className="text-sm text-gray-400 py-6 text-center">No sites match.</p>}
        </div>
      )}
      <Pager page={clampedPage} setPage={setPage} total={total} />
    </div>
  )
}

function ClientRow({ row, canWrite, expanded, onToggle }: {
  row: ClientCoverageRow; canWrite: boolean; expanded: boolean; onToggle: () => void
}) {
  // Stable id for aria-controls / id linkage on the disclosure toggle
  // (RemediationClient's map-picker toggle pattern).
  const panelId = useId()
  return (
    <div className="rounded-lg border border-gray-200 bg-white">
      <button type="button" onClick={onToggle} aria-expanded={expanded} aria-controls={panelId}
        className={cn('w-full flex items-center gap-3 px-3 py-2.5 text-left hover:bg-gray-50', TAP_MD)}>
        <Dot ok={row.covered} />
        <span className="font-medium text-gray-900 flex-1 truncate">{row.name}</span>
        {row.invalid.length > 0 && <span className="text-xs text-amber-700">⚠ {row.invalid.length} invalid</span>}
        <span className="text-xs text-gray-500 w-28 text-right hidden sm:inline">
          {row.activeSites} site{row.activeSites === 1 ? '' : 's'}{row.uncoveredSites > 0 ? ` · ${row.uncoveredSites} missing` : ''}
        </span>
        <span className="text-xs text-gray-500 w-32 text-right hidden md:inline">
          {row.incidents > 0 ? `${row.incidents} incident${row.incidents === 1 ? '' : 's'}` : 'no incidents'}
        </span>
        <span className="text-xs text-gray-400 w-24 text-right hidden lg:inline">{fmtDate(row.lastIncidentAt)}</span>
        <span className="text-gray-400 text-xs">{expanded ? '▲' : '▼'}</span>
      </button>
      {!expanded && (
        <p className="px-3 pb-2 -mt-1 text-xs text-gray-500 truncate">
          {row.covered
            ? [row.recipients.length && `To: ${row.recipients.join(', ')}`,
               row.cc.length && `CC: ${row.cc.join(', ')}`,
               row.bcc.length && `BCC: ${row.bcc.join(', ')}`].filter(Boolean).join(' · ')
            : 'No emails set up'}
        </p>
      )}
      {expanded && (
        <div id={panelId} className="border-t border-gray-100 px-3 py-3">
          <ClientEmailEditor row={row} canWrite={canWrite} />
        </div>
      )}
    </div>
  )
}

function SiteRow({ row, canWrite, expanded, onToggle }: {
  row: SiteCoverageRow; canWrite: boolean; expanded: boolean; onToggle: () => void
}) {
  // Stable id for aria-controls / id linkage on the disclosure toggle
  // (RemediationClient's map-picker toggle pattern).
  const panelId = useId()
  return (
    <div className="rounded-lg border border-gray-200 bg-white">
      <button type="button" onClick={onToggle} aria-expanded={expanded} aria-controls={panelId}
        className={cn('w-full flex items-center gap-3 px-3 py-2.5 text-left hover:bg-gray-50', TAP_MD)}>
        <Dot ok={row.toReachable} />
        <span className="flex-1 min-w-0">
          <span className="font-medium text-gray-900 block truncate">{row.name}</span>
          <span className="text-xs text-gray-500 block truncate">{row.clientName ?? 'No client on record'}</span>
        </span>
        <span className="text-xs text-gray-500 w-48 text-right hidden sm:inline truncate">
          {row.toReachable
            ? row.inherited ? `inherits from ${row.clientName}` : row.ownRecipients.join(', ')
            : 'no recipients'}
        </span>
        <span className="text-xs text-gray-500 w-24 text-right hidden md:inline">
          {row.incidents > 0 ? `${row.incidents} incident${row.incidents === 1 ? '' : 's'}` : '—'}
        </span>
        <span className="text-gray-400 text-xs">{expanded ? '▲' : '▼'}</span>
      </button>
      {expanded && (
        <div id={panelId} className="border-t border-gray-100 px-3 py-3">
          <SiteEmailEditor row={row} canWrite={canWrite} />
        </div>
      )}
    </div>
  )
}

