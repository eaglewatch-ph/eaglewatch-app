'use client'

// AuditLogTableClient.tsx
//
// Client shell for the Audit Log table — manages column-pref localStorage
// state (which columns are shown / compact-rows density), renders ColumnControls
// popover, and renders through the shared ResponsiveTable primitive with a
// Cards/Table view toggle + 1/2/3-column card-grid control.

import { Suspense, useEffect, useState } from 'react'
import { useDisplayPrefs } from '@/components/settings/DisplayPrefsProvider'
import ColumnControls, { type ColumnPrefs } from '@/components/admin/queue-page/ColumnControls'
import ResponsiveTable, { type RTColumn } from '@/components/cards/responsive-table'
import ViewToggle from '@/components/ui/ViewToggle'
import CardColumnsControl from '@/components/admin/CardColumnsControl'
import { useTableView } from '@/lib/use-table-view'
import { useCardColumns } from '@/lib/use-card-columns'
import ActorPill from './ActorPill'
import MetadataCell from './MetadataCell'
import ExportCsvButton from '@/components/admin/queue-page/ExportCsvButton'
import { densityPadY } from '@/lib/ui/density'

export type AuditRow = {
  id: string
  created_at: string
  actor_id: string | null
  actor_email: string | null
  actor_role: string
  action: string
  resource_type: string | null
  resource_id: string | null
  ip: string | null
  user_agent: string | null
  metadata: Record<string, unknown> | null
  // pre-formatted by the server
  fmtTime: string
}

// Single source of truth for both the table cells and the card slots. The ids
// MUST stay time/action/actor/resource/ip/ua/metadata so the existing hidden-
// prefs filter + ColumnControls popover keep working.
const ALL_COLUMNS: RTColumn<AuditRow>[] = [
  { id: 'time', label: 'Time', thClassName: 'w-[160px]', tdClassName: 'align-top', card: 'secondary',
    render: (r) => <span className="whitespace-nowrap text-xs text-gray-700 tabular-nums">{r.fmtTime}</span>,
    cardRender: (r) => <span className="text-[11px] tabular-nums">{r.fmtTime}</span> },
  { id: 'action', label: 'Action', tdClassName: 'align-top', card: 'primary',
    render: (r) => <code className="text-xs font-mono bg-gray-100 text-gray-800 px-1.5 py-0.5 rounded">{r.action}</code> },
  { id: 'actor', label: 'Actor', thClassName: 'w-[200px]', tdClassName: 'align-top', card: 'field', cardLabel: 'Actor',
    render: (r) => (
      <div className="flex flex-col gap-1">
        <ActorPill role={r.actor_role} />
        {r.actor_email && <span className="text-[11px] text-gray-600 truncate">{r.actor_email}</span>}
      </div>
    ) },
  { id: 'resource', label: 'Resource', thClassName: 'w-[260px]', tdClassName: 'align-top text-xs text-gray-700', card: 'field', cardLabel: 'Resource',
    render: (r) => (r.resource_type || r.resource_id)
      ? <code className="font-mono text-[11px] break-all">{r.resource_type ?? '—'}{r.resource_id ? `:${r.resource_id}` : ''}</code>
      : <span className="text-gray-300">—</span> },
  { id: 'ip', label: 'IP', thClassName: 'w-[140px]', tdClassName: 'align-top', card: 'field', cardLabel: 'IP',
    render: (r) => <span className="text-xs text-gray-600 font-mono whitespace-nowrap">{r.ip ?? '—'}</span> },
  { id: 'ua', label: 'User Agent', thClassName: 'w-[200px]', tdClassName: 'align-top', card: 'field', cardLabel: 'User Agent',
    render: (r) => <span className="block max-w-[200px] truncate text-xs text-gray-500" title={r.user_agent ?? undefined}>{r.user_agent ?? '—'}</span> },
  { id: 'metadata', label: 'Metadata', tdClassName: 'align-top', card: 'footer',
    render: (r) => <MetadataCell value={r.metadata ?? {}} /> },
]

// Label list for the ColumnControls popover (string labels only).
const COLUMNS = ALL_COLUMNS.map((c) => ({ id: c.id, label: c.label as string }))

const LS_KEY = 'audit-log:column-prefs'
const LS_DENSITY_KEY = 'audit-log:density'
const DEFAULT_PREFS: ColumnPrefs = { hidden: ['ua'], order: [] }

function loadPrefs(): ColumnPrefs {
  try {
    const raw = localStorage.getItem(LS_KEY)
    if (raw) {
      const parsed = JSON.parse(raw)
      return {
        hidden: Array.isArray(parsed?.hidden) ? parsed.hidden : DEFAULT_PREFS.hidden,
        order:  Array.isArray(parsed.order) ? parsed.order.filter((x: unknown) => typeof x === 'string') : [],
      }
    }
  } catch { /* ignore */ }
  return DEFAULT_PREFS
}

export default function AuditLogTableClient({ rows }: { rows: AuditRow[] }) {
  const { tableDensity } = useDisplayPrefs()
  const [prefs, setPrefs] = useState<ColumnPrefs>(DEFAULT_PREFS)
  const [dense, setDense] = useState(tableDensity === 'compact')
  const [view, setView] = useTableView('ewAuditLog')
  const [cardCols, setCardCols] = useCardColumns('ewAuditLogCols')

  // Load from localStorage after mount so SSR matches first client render.
  useEffect(() => {
    setPrefs(loadPrefs())
    try {
      const raw = localStorage.getItem(LS_DENSITY_KEY)
      if (raw === 'compact') setDense(true)
      else if (raw === 'comfortable') setDense(false)
    } catch { /* ignore */ }
  }, [])

  function savePrefs(next: ColumnPrefs) {
    setPrefs(next)
    try { localStorage.setItem(LS_KEY, JSON.stringify(next)) } catch { /* ignore */ }
  }

  function saveDense(next: boolean) {
    setDense(next)
    try { localStorage.setItem(LS_DENSITY_KEY, next ? 'compact' : 'comfortable') } catch { /* ignore */ }
  }

  const hidden = new Set(prefs.hidden)
  const py = densityPadY(dense, 'py-2')
  const visibleColumns = ALL_COLUMNS.filter((c) => !hidden.has(c.id))

  return (
    <div className="space-y-2">
      {/* Controls bar */}
      <div className="flex flex-wrap items-center justify-end gap-2">
        <Suspense fallback={null}>
          <ExportCsvButton exportPath="/dashboard/admin/audit-log/export" label="Export CSV" />
        </Suspense>
        <ColumnControls columns={COLUMNS} value={prefs} onChange={savePrefs} dense={dense} onDenseChange={saveDense} defaultPrefs={DEFAULT_PREFS} />
        {view === 'cards' && <CardColumnsControl value={cardCols} onChange={setCardCols} />}
        <ViewToggle view={view} onChange={setView} />
      </div>

      <ResponsiveTable
        columns={visibleColumns}
        rows={rows}
        rowKey={(r) => r.id}
        view={view}
        cardColumns={cardCols}
        rowPadClass={py}
        emptyState="No audit log entries match the current filters."
      />
    </div>
  )
}
