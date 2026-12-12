// app/dashboard/admin/manhour/manpower-deviation/undertime-config.tsx
//
// Server-safe configuration for ?type=undertime. Mirrors extension-config.tsx
// shape — same Guard / Detachment / Date / Shift / Hours / Status columns,
// the Hours column shows actualHours with a red (-shortage) suffix.
// Underlying DB column is `shortage_hours` (not the plan's `hours_short`).

import type {
  ColumnDef,
  MobileFieldsConfig,
  FilterBarConfig,
  MetricCardSpec,
} from '@/components/admin/queue-page/types'
import StatusPill from '@/components/admin/queue-page/StatusPill'
import GuardThumbnail from '@/components/admin/queue-page/GuardThumbnail'
import { CardField, CardFields } from '@/components/cards/CardFields'
import Link from 'next/link'
import { formatHM } from '@/lib/format/duration'
import { cn } from '@/lib/utils'
import { TAP_MD } from '@/lib/ui/tap-target'
import { DEVIATION_STATUS_LABELS, type DeviationStatus } from './_shared/status'
import { DRIFT_PILL_ID } from './_shared/status'
import { DriftBadge } from './_shared/drift-badge'

export type UndertimeRow = {
  id: string
  guardId: string
  guardName: string
  guardPhotoUrl: string | null
  detachmentId: string
  detachmentName: string
  workDate: string         // yyyy-mm-dd
  shift: string            // 'DS' | 'NS' | ''
  prescribedHours: number
  actualHours: number
  shortageHours: number    // shortage_hours from DB
  reason: string | null
  reliefArrived: boolean
  reviewStatus: DeviationStatus
  reviewedAt: string | null
  reviewerNotes: string | null
  reviewerName: string | null
  auditNotes: string | null
  auditedAt: string | null
  auditedByName: string | null
  /** Pre-formatted time-range subtitle. */
  subtitle?: string
  /** Shift start time as decimal hours (e.g. 7 for 7:00AM). */
  shiftStartHours?: number
  /** Scheduled shift end time as decimal hours (e.g. 19 for 7:00PM). */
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

// Card-style merged column matching the Extensions / dashboard urgent
// list pattern.
export const undertimeColumns: ColumnDef<UndertimeRow>[] = [
  {
    id: 'card', label: '',
    render: (r) => (
      <div className="flex items-start gap-3 min-w-0">
        <GuardThumbnail id={r.guardId} fullName={r.guardName} photoUrl={r.guardPhotoUrl} size={32} />
        <div className="min-w-0 flex-1">
          <div className="flex items-center gap-2 min-w-0">
            <Link
              href={`/dashboard/admin/human-resources/employees/${r.guardId}`}
              className={cn('inline-flex items-center font-medium truncate hover:underline', TAP_MD)}
              onClick={(e) => e.stopPropagation()}
            >
              {r.detachmentName} · {r.guardName}
            </Link>
            {r.shift && (
              <span className="text-xs px-1.5 py-0.5 rounded bg-muted text-muted-foreground font-medium shrink-0">
                {r.shift}
              </span>
            )}
            {r.driftStatus === 'drift' && <DriftBadge />}
          </div>
          {r.subtitle && (
            <div className="text-xs text-muted-foreground truncate mt-0.5">{r.subtitle}</div>
          )}
          {r.reason && (
            <div className="text-xs text-muted-foreground italic truncate mt-0.5">{r.reason}</div>
          )}
        </div>
        <StatusPill tone={STATUS_TONE[r.reviewStatus]} label={DEVIATION_STATUS_LABELS[r.reviewStatus]} />
      </div>
    ),
  },
]

export const undertimeMobileFields: MobileFieldsConfig<UndertimeRow> = {
  primary: (r) => (
    <div className="flex items-center gap-2 min-w-0">
      <GuardThumbnail id={r.guardId} fullName={r.guardName} photoUrl={r.guardPhotoUrl} size={28} />
      <span className="truncate">{r.guardName}</span>
    </div>
  ),
  secondary: (r) => <StatusPill tone={STATUS_TONE[r.reviewStatus]} label={DEVIATION_STATUS_LABELS[r.reviewStatus]} />,
  // Aligned label/value grid via the shared CardFields (parity with the
  // movement / guard-request / roster mobile cards). primary owns the guard
  // name, so the body carries Detachment / Date / Shift / Hours.
  body: (r) => (
    <CardFields>
      <CardField label="Detachment">{r.detachmentName}</CardField>
      <CardField label="Date" valueClassName="tabular-nums">{r.workDate}</CardField>
      {r.shift && <CardField label="Shift">{r.shift}</CardField>}
      <CardField label="Hours">
        <span>{formatHM(r.actualHours * 60)}</span>
        <span className="ml-1 font-medium text-red-700">(-{formatHM(r.shortageHours * 60)})</span>
      </CardField>
    </CardFields>
  ),
  footer: (r) =>
    r.reason
      ? <span className="italic text-gray-600">{r.reason}</span>
      : <span className="text-gray-400">No reason given</span>,
}

export function buildUndertimeFilterConfig(driftCount: number): FilterBarConfig {
  return {
    typePills: driftCount > 0
      ? [{ id: DRIFT_PILL_ID, label: 'Drifting', color: 'amber', count: driftCount }]
      : [],
    search: { placeholder: 'Search guard, detachment…', defaultValue: '' },
    detachmentPicker: { detLabel: 'Detachment', detSubLabel: 'Filter by detachment', clearable: true },
  }
}

/** Static fallback for consumers that don't supply a drift count. */
export const undertimeFilterConfig: FilterBarConfig = {
  typePills: [],
  search: { placeholder: 'Search guard, detachment…', defaultValue: '' },
  detachmentPicker: { detLabel: 'Detachment', detSubLabel: 'Filter by detachment', clearable: true },
}

export function buildUndertimeMetrics(args: {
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
      hint: 'Days since the shift',
    },
    {
      label: 'Approved this week',
      value: args.approvedThisWeek,
      tone: 'neutral',
    },
  ]
}
