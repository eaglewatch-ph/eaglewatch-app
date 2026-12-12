'use client'

// Email Activity Log table island. Mirrors AuditLogTableClient: a ResponsiveTable
// with Cards/Table toggle, show/hide column controls, density, and CSV export.
// Receives already-resolved plain rows from the server page (no functions cross
// the RSC boundary). localStorage keys: email-log:column-prefs, email-log:density.

import Link from 'next/link'
import { Suspense, useEffect, useState } from 'react'
import { useDisplayPrefs } from '@/components/settings/DisplayPrefsProvider'
import ColumnControls, { type ColumnPrefs } from '@/components/admin/queue-page/ColumnControls'
import ResponsiveTable, { type RTColumn } from '@/components/cards/responsive-table'
import ViewToggle from '@/components/ui/ViewToggle'
import CardColumnsControl from '@/components/admin/CardColumnsControl'
import { useTableView } from '@/lib/use-table-view'
import { useCardColumns } from '@/lib/use-card-columns'
import ExportCsvButton from '@/components/admin/queue-page/ExportCsvButton'
import { densityPadY } from '@/lib/ui/density'
import { TAP_MD } from '@/lib/ui/tap-target'
import { cn } from '@/lib/utils'
import { emailLogReasonLabel } from '@/lib/notifications/email-log-display'

export type EmailLogRow = {
  id: string
  created_at: string
  fmtTime: string
  to_email: string
  cc_count: number
  bcc_count: number
  subject: string | null
  source: string | null
  kind: string | null
  kindLabel: string      // resolved server-side (label or raw key or '—')
  status: string         // 'sent' | 'failed' | 'suppressed'
  reason: string | null
  error: string | null
  href: string | null        // resolved deep-link to the source record, or null
  isTest: boolean            // diagnostic/test send → chip + hide-toggle
  // Webhook-reported delivery rollup, worst-first ("1 bounced · 2 delivered").
  // null = no events for this message → render '—'. Absence is NOT non-delivery:
  // old rows predate the webhook and suppressed rows never had a message id.
  delivery: { worst: string; text: string } | null
}

const STATUS_CLASSES: Record<string, string> = {
  sent:       'bg-green-100 text-green-700',
  failed:     'bg-red-100 text-red-700',
  suppressed: 'bg-amber-100 text-amber-700',
}

// Same palette as DeliveryBadge on the Critical Incident card — one visual
// language for delivery across the app.
const DELIVERY_CLASSES: Record<string, string> = {
  bounced:    'bg-red-50 text-red-700 border-red-200',
  complained: 'bg-red-50 text-red-700 border-red-200',
  failed:     'bg-red-50 text-red-700 border-red-200',
  delayed:    'bg-amber-50 text-amber-700 border-amber-200',
  delivered:  'bg-emerald-50 text-emerald-700 border-emerald-200',
  sent:       'bg-gray-50 text-gray-600 border-gray-200',
}

const ALL_COLUMNS: RTColumn<EmailLogRow>[] = [
  { id: 'time', label: 'Time', thClassName: 'w-[160px]', tdClassName: 'align-top', card: 'secondary',
    render: (r) => <span className="whitespace-nowrap text-xs text-gray-700 tabular-nums">{r.fmtTime}</span>,
    cardRender: (r) => <span className="text-[11px] tabular-nums">{r.fmtTime}</span> },
  { id: 'status', label: 'Status', thClassName: 'w-[110px]', tdClassName: 'align-top', card: 'primary',
    render: (r) => (
      <span className={`inline-flex items-center rounded-full px-2 py-0.5 text-[11px] font-medium ${STATUS_CLASSES[r.status] ?? 'bg-gray-100 text-gray-600'}`}>
        {r.status}{r.reason ? ` · ${emailLogReasonLabel(r.reason)}` : ''}
      </span>
    ) },
  { id: 'delivery', label: 'Delivery', thClassName: 'w-[150px]', tdClassName: 'align-top', card: 'field', cardLabel: 'Delivery',
    render: (r) => r.delivery ? (
      <span title={r.delivery.text}
        className={`inline-flex items-center rounded-full border px-1.5 py-0.5 text-[10px] font-medium whitespace-nowrap ${DELIVERY_CLASSES[r.delivery.worst] ?? 'bg-gray-50 text-gray-600 border-gray-200'}`}>
        {r.delivery.text}
      </span>
    ) : <span className="text-gray-300">—</span> },
  { id: 'recipient', label: 'Recipient', thClassName: 'w-[220px]', tdClassName: 'align-top', card: 'field', cardLabel: 'Recipient',
    render: (r) => (
      <span className="text-xs text-gray-700 break-all">
        {r.to_email}{(r.cc_count + r.bcc_count) > 0 ? <span className="text-gray-400"> (+{r.cc_count + r.bcc_count})</span> : null}
      </span>
    ) },
  { id: 'kind', label: 'Type', thClassName: 'w-[220px]', tdClassName: 'align-top', card: 'field', cardLabel: 'Type',
    render: (r) => (
      <span className="inline-flex items-center gap-1.5 text-xs text-gray-700">
        {r.href
          ? <Link href={r.href} className={cn(TAP_MD, 'text-blue-600 hover:underline inline-flex items-center gap-0.5')}>{r.kindLabel}<span aria-hidden className="text-[10px]">↗</span></Link>
          : <span>{r.kindLabel}</span>}
        {r.isTest && (
          <span className="rounded bg-gray-100 text-gray-500 px-1 py-0.5 text-[10px] font-medium uppercase tracking-wide">Test</span>
        )}
      </span>
    ) },
  { id: 'subject', label: 'Subject', tdClassName: 'align-top', card: 'field', cardLabel: 'Subject',
    render: (r) => <span className="text-xs text-gray-600 break-words">{r.subject ?? '—'}</span> },
  { id: 'error', label: 'Reason / Error', tdClassName: 'align-top', card: 'footer',
    render: (r) => r.error ? <span className="text-[11px] text-red-600 break-words font-mono">{r.error}</span> : <span className="text-gray-300">—</span> },
]

const COLUMNS = ALL_COLUMNS.map((c) => ({ id: c.id, label: c.label as string }))
const LS_KEY = 'email-log:column-prefs'
const LS_DENSITY_KEY = 'email-log:density'
const DEFAULT_PREFS: ColumnPrefs = { hidden: [], order: [] }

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

export default function EmailLogTableClient({ rows }: { rows: EmailLogRow[] }) {
  const { tableDensity } = useDisplayPrefs()
  const [prefs, setPrefs] = useState<ColumnPrefs>(DEFAULT_PREFS)
  const [dense, setDense] = useState(tableDensity === 'compact')
  const [view, setView] = useTableView('ewEmailLog')
  const [cardCols, setCardCols] = useCardColumns('ewEmailLogCols')
  const [hideTest, setHideTest] = useState(false)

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
  const shownRows = hideTest ? rows.filter((r) => !r.isTest) : rows
  // When the hide-toggle conceals every row on this page, say so — don't imply the
  // server-side filters matched nothing (the count + pagination still reflect the full set).
  const emptyState = hideTest && rows.length > 0
    ? 'All rows on this page are test sends. Uncheck "Hide test sends" to view them.'
    : 'No emails match the current filters.'

  return (
    <div className="space-y-2">
      <div className="flex flex-wrap items-center justify-end gap-2">
        <Suspense fallback={null}>
          <ExportCsvButton exportPath="/dashboard/admin/notifications/email-log/export" label="Export CSV" />
        </Suspense>
        <label className={cn(TAP_MD, 'inline-flex items-center gap-1.5 text-xs text-gray-600 select-none cursor-pointer')}>
          {/* tap-ok: wrapping <label> above carries TAP_MD — a native checkbox is a replaced element and generates no ::before for a slop */}
          <input type="checkbox" checked={hideTest} onChange={(e) => setHideTest(e.target.checked)} className="rounded border-gray-300" />
          Hide test sends <span className="text-gray-400">(page only)</span>
        </label>
        <ColumnControls columns={COLUMNS} value={prefs} onChange={savePrefs} dense={dense} onDenseChange={saveDense} defaultPrefs={DEFAULT_PREFS} />
        {view === 'cards' && <CardColumnsControl value={cardCols} onChange={setCardCols} />}
        <ViewToggle view={view} onChange={setView} />
      </div>

      <ResponsiveTable
        columns={visibleColumns}
        rows={shownRows}
        rowKey={(r) => r.id}
        view={view}
        cardColumns={cardCols}
        rowPadClass={py}
        emptyState={emptyState}
      />
    </div>
  )
}
