// app/dashboard/admin/manhour/manpower-deviation/unmanned-config.tsx
//
// Server-safe configuration for ?type=unmanned. Differs from Extensions /
// Undertime in that the "subject" of the row is a (detachment, shift) post,
// not a guard. Pending rows are materialized from live-computed gaps by the
// page loader using lib/unmanned/compute-gaps + lib/unmanned/materialize.
//
// expectedCount / actualCount come from the unmanned_post_reviews snapshot
// columns added in 20260522_010000_unmanned_post_reviews_snapshot_counts.
// gap = expectedCount - actualCount (a headcount count — the plan's
// "gap_minutes" was a misnomer; the legacy stacked view uses headcount).

import type {
  ColumnDef,
  MobileFieldsConfig,
  FilterBarConfig,
  MetricCardSpec,
} from '@/components/admin/queue-page/types'
import StatusPill from '@/components/admin/queue-page/StatusPill'
import { CardField, CardFields } from '@/components/cards/CardFields'
import Link from 'next/link'
import { DEVIATION_STATUS_LABELS, type DeviationStatus } from './_shared/status'
import { DRIFT_PILL_ID } from './_shared/status'
import { DriftBadge } from './_shared/drift-badge'

export type UnmannedRow = {
  id: string
  detachmentId: string
  detachmentName: string
  clientName: string       // 'McDonalds' | 'Planet Sports' | '' — for display only
  workDate: string         // yyyy-mm-dd
  shift: 'DS' | 'NS'
  expectedCount: number
  actualCount: number
  reviewStatus: DeviationStatus
  reviewedAt: string | null
  reviewerNotes: string | null
  reviewerName: string | null
  auditNotes: string | null
  auditedAt: string | null
  auditedByName: string | null
  /** Pre-formatted time-range subtitle (date + shift window). */
  subtitle?: string
  /** Shift start time as decimal hours (e.g. 6 for 6:00AM). */
  shiftStartHours?: number
  /** Scheduled shift end time as decimal hours. */
  scheduledEndHours?: number
  /** Duty-window ↔ IDOF drift flag for this row's detachment.
   *  'drift' = detachment's explicit window disagrees with IDOF hours.
   *  null = not drifting (or not comparable). Plain data — safe across RSC boundary. */
  driftStatus: 'drift' | null
}

const STATUS_TONE: Record<DeviationStatus, 'pending' | 'approved' | 'cancelled' | 'info'> = {
  pending:          'pending',
  approved:         'approved',
  denied:           'cancelled',
  audited_approved: 'info',
  voided:           'cancelled',
}

// Card-style merged column matching the dashboard urgent list pattern.
// Unmanned doesn't have a guard subject so the primary line is
// 'Detachment · Shift'; coverage badge sits inline.
export const unmannedColumns: ColumnDef<UnmannedRow>[] = [
  {
    id: 'card', label: '',
    render: (r) => {
      const gap = r.expectedCount - r.actualCount
      return (
        <div className="flex items-start gap-3 min-w-0">
          <div className="min-w-0 flex-1">
            <div className="flex items-center gap-2 min-w-0">
              <span className="font-medium truncate">
                {r.detachmentName} · {r.shift}
              </span>
              <span className="text-xs px-1.5 py-0.5 rounded bg-red-500/15 text-red-700 dark:text-red-300 font-mono tabular-nums shrink-0">
                {r.actualCount}/{r.expectedCount} (-{gap})
              </span>
              {r.driftStatus === 'drift' && <DriftBadge />}
            </div>
            {r.subtitle && (
              <div className="text-xs text-muted-foreground truncate mt-0.5">{r.subtitle}</div>
            )}
            {r.reviewerNotes && (
              <div className="text-xs text-muted-foreground italic truncate mt-0.5">{r.reviewerNotes}</div>
            )}
            {/* Task 4.3 — Unmanned × drift hint: highest-signal placement when the
                unmanned flag may be a paperwork mismatch rather than a real shortage. */}
            {r.driftStatus === 'drift' && (
              <div className="mt-2 flex items-start gap-2 rounded-md bg-amber-50 border border-amber-300 px-3 py-2 text-xs text-amber-800">
                <span className="shrink-0">⚠</span>
                <span>
                  This detachment&apos;s duty window doesn&apos;t match its authorized IDOF — the unmanned flag may be a paperwork mismatch, not a real shortage.{' '}
                  {/* tap-ok: genuine inline prose link — "Resolve drift →" continues the sentence inside this warning banner's <span>; TAP_MD/inline-flex would blockify it off the running text and break the wrap of this two-line amber banner. */}
                  <Link
                    href={`/dashboard/admin/clients/detachments/${r.detachmentId}`}
                    className="font-medium underline hover:text-amber-900"
                    onClick={(e) => e.stopPropagation()}
                  >
                    Resolve drift →
                  </Link>
                </span>
              </div>
            )}
          </div>
          <StatusPill tone={STATUS_TONE[r.reviewStatus]} label={DEVIATION_STATUS_LABELS[r.reviewStatus]} />
        </div>
      )
    },
  },
]

export const unmannedMobileFields: MobileFieldsConfig<UnmannedRow> = {
  primary: (r) => (
    <div className="flex items-center gap-2 min-w-0">
      <span className="truncate font-medium text-gray-900">{r.detachmentName}</span>
      <span className="text-xs text-gray-500">· {r.shift}</span>
    </div>
  ),
  secondary: (r) => <StatusPill tone={STATUS_TONE[r.reviewStatus]} label={DEVIATION_STATUS_LABELS[r.reviewStatus]} />,
  // Aligned label/value grid via the shared CardFields (parity with the
  // movement / guard-request / roster mobile cards). primary already owns
  // detachment · shift, so the body carries Client / Date / Manning.
  body: (r) => {
    const gap = r.expectedCount - r.actualCount
    return (
      <CardFields>
        {r.clientName && <CardField label="Client">{r.clientName}</CardField>}
        <CardField label="Date" valueClassName="tabular-nums">{r.workDate}</CardField>
        <CardField label="Manning">
          <span className="font-mono">{r.actualCount}/{r.expectedCount}</span>
          <span className="ml-1.5 rounded border border-red-200 bg-red-50 px-1.5 py-0.5 text-[11px] text-red-700">
            -{gap} unmanned
          </span>
        </CardField>
      </CardFields>
    )
  },
  footer: (r) =>
    r.reviewerNotes
      ? <span className="italic text-gray-600">{r.reviewerNotes}</span>
      : <span className="text-gray-400">No reviewer note</span>,
}

export function buildUnmannedFilterConfig(driftCount: number): FilterBarConfig {
  return {
    typePills: driftCount > 0
      ? [{ id: DRIFT_PILL_ID, label: 'Drifting', color: 'amber', count: driftCount }]
      : [],
    search: { placeholder: 'Search detachment…', defaultValue: '' },
    detachmentPicker: { detLabel: 'Detachment', detSubLabel: 'Filter by detachment', clearable: true },
  }
}

/** Static fallback for consumers that don't supply a drift count. */
export const unmannedFilterConfig: FilterBarConfig = {
  typePills: [],
  search: { placeholder: 'Search detachment…', defaultValue: '' },
  detachmentPicker: { detLabel: 'Detachment', detSubLabel: 'Filter by detachment', clearable: true },
}

export function buildUnmannedMetrics(args: {
  pendingCount: number
  oldestPendingDays: number | null
  approvedThisWeek: number
}): MetricCardSpec[] {
  const oldestTone: 'neutral' | 'yellow' | 'red' =
    (args.oldestPendingDays ?? 0) >= 3 ? 'red' :
    (args.oldestPendingDays ?? 0) >= 1 ? 'yellow' : 'neutral'
  return [
    {
      label: 'Pending',
      value: args.pendingCount,
      tone: args.pendingCount >= 5 ? 'yellow' : 'neutral',
    },
    {
      label: 'Oldest pending',
      value: args.oldestPendingDays != null ? `${args.oldestPendingDays}d` : '—',
      tone: oldestTone,
      hint: 'Days since gap',
    },
    {
      label: 'Approved this week',
      value: args.approvedThisWeek,
      tone: 'neutral',
    },
  ]
}
