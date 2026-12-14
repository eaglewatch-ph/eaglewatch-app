'use client'

import { useState } from 'react'
import { PhtDate } from '@/components/datetime/PhtDate'
import { PhtDateTime } from '@/components/datetime/PhtDateTime'
import ResponsiveTable, { type RTColumn } from '@/components/cards/responsive-table'
import { StatusChip } from '@/components/ui/status-chip'
import { cn } from '@/lib/utils'
import { TAP_MD } from '@/lib/ui/tap-target'
import { LICENSE_HISTORY_EMPTY, licenseChange, licenseHistoryTitle, licenseWriterLabel } from '@/lib/doc201/license-history'
import type { LicenseHistory as LicenseHistoryData, LicenseHistoryRow } from './queries'

function ChangeText({ row }: { row: LicenseHistoryRow }) {
  const c = licenseChange(row.oldExpiry, row.newExpiry)
  switch (c.kind) {
    case 'changed':
      return <><PhtDate ymd={c.from} className="text-muted-foreground" /> → <PhtDate ymd={c.to} className="font-medium text-foreground" /></>
    case 'set':
      return <>set to <PhtDate ymd={c.to} className="font-medium text-foreground" /></>
    case 'cleared':
      return <>cleared</>
    default:
      return <>—</>
  }
}

const COLUMNS: RTColumn<LicenseHistoryRow>[] = [
  { id: 'when', label: 'When', card: 'name', tdClassName: 'whitespace-nowrap', render: (r) => <PhtDateTime value={r.changedAt} preset="medium" /> },
  { id: 'change', label: 'Change', card: 'fact', tdClassName: 'tabular-nums', render: (r) => <ChangeText row={r} /> },
  {
    id: 'how',
    label: 'How',
    render: (r) => (
      <>
        {licenseWriterLabel(r.writer)}
        {r.ledgerConflicted && <StatusChip tone="warning" icon="attention" className="ml-2">Conflicting record</StatusChip>}
      </>
    ),
  },
]
// ResponsiveTable's thead is uppercase; headers here are sentence case, so every column opts out through thClassName.
const SENTENCE_CASE_COLUMNS = COLUMNS.map((c) => ({ ...c, thClassName: cn('normal-case tracking-normal', c.thClassName) }))

/**
 * The licence's own change log (doc201_license_changes) for one employee: every set, change and clearing with the path that made it.
 * Independent of a Security License record. Plain-data props only; a failed read says so with the loader's fixed text.
 */
export default function LicenseHistory({ history }: { history: LicenseHistoryData }) {
  const [open, setOpen] = useState(false)

  if (!history.ok) {
    return (
      <section aria-label="Licence history" className="bg-card border rounded-xl overflow-hidden">
        <h2 className="px-4 py-3 text-sm font-semibold text-foreground">Licence history</h2>
        <p role="status" className="px-4 pb-3 text-xs text-warning-fg">{history.error}</p>
      </section>
    )
  }

  return (
    <section aria-label="Licence history" className="bg-card border rounded-xl overflow-hidden">
      <button
        type="button"
        onClick={() => setOpen((s) => !s)}
        className={cn(TAP_MD, 'w-full px-4 py-3 bg-muted/50 border-b flex items-center justify-between text-left')}
        aria-expanded={open}
      >
        <h2 className="text-sm font-semibold text-foreground">{licenseHistoryTitle(history.rows.length)}</h2>
        <span className="text-xs text-muted-foreground">{open ? 'Hide' : 'Show'}</span>
      </button>
      {open && (
        <div data-testid="license-history-body">
          {history.rows.length === 0 ? (
            <p className="px-4 py-6 text-center text-sm text-muted-foreground">{LICENSE_HISTORY_EMPTY}</p>
          ) : (
            <div className="p-4">
              <ResponsiveTable columns={SENTENCE_CASE_COLUMNS} rows={history.rows} rowKey={(r) => r.id} cardVariant="list" />
            </div>
          )}
          {history.since && (
            <p className="border-t px-4 py-2 text-xs text-muted-foreground" data-testid="license-history-since">
              History since <PhtDate instant={history.since} />
            </p>
          )}
        </div>
      )}
    </section>
  )
}
