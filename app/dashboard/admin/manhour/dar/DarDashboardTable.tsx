// app/dashboard/admin/manhour/dar/DarDashboardTable.tsx
'use client';

import type { ReactNode } from 'react';
import Link from 'next/link';
import { Checkbox } from '@/components/ui/checkbox';
import type { DarDashboardRow, DarStatus } from '@/lib/dar/list-dar-rows';
import type { MismatchKind } from '@/lib/dar/pool-mismatch';
import { readinessLabel } from '@/lib/dar/readiness';
import { daysWithoutLabel, daysWithoutTone, type DaysWithoutTone } from '@/lib/dar/days-without';
import { classifyHoursOwnership } from '@/lib/dar/hours-ownership';
import { DarRowActions } from './DarRowActions';
import { useDisplayPrefs } from '@/components/settings/DisplayPrefsProvider';
import { densityPadY } from '@/lib/ui/density';
import { TAP_MD, TAP_ICON_MD, TAP_SLOP_FIXED_MD } from '@/lib/ui/tap-target';
import { cn } from '@/lib/utils';
import GroupChip from '@/components/store-groups/GroupChip';
import ResponsiveTable, { type RTColumn } from '@/components/cards/responsive-table';
import type { CardCols } from '@/lib/use-card-columns';

const MISMATCH_TONE: Record<MismatchKind, string> = {
  match:      'bg-emerald-50 text-emerald-700 border-emerald-200',
  overshoot:  'bg-pink-50 text-pink-800 border-pink-200',
  shortfall:  'bg-amber-50 text-amber-800 border-amber-200',
};

function MismatchChip({ shift, kind }: { shift: 'DS' | 'NS'; kind: MismatchKind | null }) {
  if (!kind) return <span className="text-zinc-400">—</span>;
  return (
    <span
      className={`inline-block text-[10px] font-medium px-1.5 py-0.5 rounded border ${MISMATCH_TONE[kind]}`}
      title={`${shift}: ${kind}`}
    >
      {shift}: {kind === 'match' ? '✓' : kind === 'overshoot' ? '↑' : '↓'}
    </span>
  );
}

function CompletionChip({ pct, mode }: { pct: number; mode: 'submitted' | 'draft' | 'mixed' | null }) {
  const isFull = pct >= 100;
  const submittedFull = isFull && mode === 'submitted';
  const draftFull = isFull && (mode === 'draft' || mode === 'mixed');
  const tone = submittedFull
    ? 'bg-emerald-100 text-emerald-800'
    : draftFull
      ? 'bg-amber-100 text-amber-800'
      : pct >= 80
        ? 'bg-zinc-100 text-zinc-700'
        : 'bg-rose-50 text-rose-700';
  const suffix = submittedFull ? ' / submitted' : draftFull ? ' / draft' : '';
  return (
    <span className={`inline-block text-[10px] font-semibold px-1.5 py-0.5 rounded ${tone}`}>
      {pct.toFixed(0)}%{suffix}
    </span>
  );
}

function ReadinessChip({ row }: { row: DarDashboardRow }) {
  const label = readinessLabel(row.readiness);
  const tone =
    row.readiness.state === 'ready'              ? 'bg-emerald-50 text-emerald-800 border-emerald-200'
    : row.readiness.state === 'not_ready'         ? 'bg-amber-50 text-amber-800 border-amber-200'
    : row.readiness.state === 'awaiting_approval' ? 'bg-sky-50 text-sky-800 border-sky-200'
    : 'bg-rose-50 text-rose-800 border-rose-200';
  return (
    <span className={`inline-block rounded border px-1.5 py-0.5 text-[10px] font-medium ${tone}`}>
      {label}
    </span>
  );
}

/** "Hours: DAR from Oct 1" etc. — who fills payroll hours at this site. Shown for enrolled sites
 *  AND for a site switched off today whose DAR still owns today's hours. The label follows
 *  EFFECTIVE ownership (dar_hours_owned_today from SQL), not the column alone. */
function HoursOwnerTag({ row, today }: { row: DarDashboardRow; today: string }) {
  if (!row.is_dar_enabled && !row.dar_hours_owned_today) return null;
  const own = classifyHoursOwnership({
    ownedToday: row.dar_hours_owned_today,
    ownsHoursFrom: row.dar_owns_hours_from,
    today,
  });
  const tone = own.tone === 'indigo'
    ? 'bg-indigo-50 text-indigo-800 border-indigo-200'
    : 'bg-zinc-50 text-zinc-600 border-zinc-200';
  return (
    <div className="mt-0.5">
      <span className={`inline-block rounded border px-1.5 py-0.5 text-[10px] font-medium ${tone}`}>{own.tag}</span>
    </div>
  );
}

function PoolIntegrityChip({ days }: { days: number }) {
  if (days === 0) {
    return <span className="inline-block text-[10px] text-emerald-700">✓ 0 days</span>;
  }
  return (
    <span className="inline-block text-[10px] font-medium text-rose-700">
      {days} {days === 1 ? 'day' : 'days'} mismatched
    </span>
  );
}

const DAYS_WITHOUT_TONE: Record<DaysWithoutTone, string> = {
  none:  'text-zinc-600',
  plain: 'text-zinc-800',
  amber: 'bg-amber-100 text-amber-800 font-medium px-1.5 py-0.5 rounded',
  red:   'bg-red-100 text-red-800 font-semibold px-1.5 py-0.5 rounded',
};

/** "Days without DAR": consecutive PHT days, up to the last one whose alert deadline passed, with no
 *  filing. A site with no verdict ("—": not enrolled, sub-detachment, future date) is plain grey. */
function DaysWithoutChip({ row }: { row: DarDashboardRow }) {
  const label = daysWithoutLabel(row);
  if (row.days_without_state === 'unavailable') {
    return (
      <span className="inline-block text-zinc-500 font-medium" role="img" aria-label="Couldn't load — refresh" title="Couldn't load — refresh">
        {label}
      </span>
    );
  }
  if (row.days_without_state === 'not_counted') return <span className="text-zinc-400">{label}</span>;
  const tone = daysWithoutTone(row);
  // Severity is colour-only otherwise: say it in words for screen readers.
  const severity = tone === 'red' ? 'critical' : tone === 'amber' ? 'warning' : null;
  return (
    <span className={cn('inline-block text-xs', DAYS_WITHOUT_TONE[tone])} data-tone={tone}>
      {label}
      {severity && <span className="sr-only"> ({severity})</span>}
    </span>
  );
}

const STATUS_CHIP_CLASSES: Record<DarStatus, string> = {
  submitted:         'bg-emerald-100 text-emerald-800',
  draft:             'bg-amber-100 text-amber-800',
  not_started:       'bg-rose-100 text-rose-800',
  overshoot_blocked: 'bg-pink-100 text-pink-900',
  past_deadline:     'bg-orange-100 text-orange-900',
};

const STATUS_LABELS: Record<DarStatus, string> = {
  submitted:         'Submitted',
  draft:             'Draft',
  not_started:       'Not started',
  overshoot_blocked: 'Overshoot',
  past_deadline:     'Past deadline',
};

export function DarDashboardTable({
  rows,
  view,
  cardColumns,
  selected,
  onToggleOne,
  onToggleAll,
  onOpenAudit,
  today,
  emptyState,
}: {
  rows: DarDashboardRow[];
  view?: 'cards' | 'table';
  cardColumns?: CardCols;
  selected: Set<string>;
  onToggleOne: (id: string) => void;
  onToggleAll: () => void;
  onOpenAudit: (row: DarDashboardRow) => void;
  // Server-computed todayPHT(), threaded down to DarRowActions.
  today: string;
  /** Shown when `rows` is empty; defaults to the generic filtered-out message. */
  emptyState?: ReactNode;
}) {
  const { tableDensity } = useDisplayPrefs();
  const padY = densityPadY(tableDensity, 'py-2');

  const allSelected = rows.length > 0 && rows.every((r) => !r.is_dar_enabled || selected.has(r.detachment_id));
  const enrolledCount = rows.filter((r) => r.is_dar_enabled).length;

  // A real 44x44 <label> box rather than a hit slop on the 16px glyph: in the
  // card view the box sits at the top of the card (`mt-0.5`), where a slop
  // would poke ~22px above it and take taps meant for the card before —
  // measured on the queue card list in #1004. TAP_ICON_MD reverts from `md` up,
  // so the `w-8` select column is unchanged on desktop.
  const checkboxFor = (r: DarDashboardRow, className?: string) => (
    <label className={cn(TAP_ICON_MD, 'inline-flex items-center justify-center', className)}>
      {/* tap-ok: the 44px box is the wrapping <label>, not the 16px glyph */}
      <Checkbox
        checked={selected.has(r.detachment_id)}
        onCheckedChange={() => onToggleOne(r.detachment_id)}
        disabled={!r.is_dar_enabled}
      />
    </label>
  );

  const cutoffLabel = (r: DarDashboardRow) =>
    r.payroll_period ? `${r.payroll_period.start_date.slice(5)} – ${r.payroll_period.end_date.slice(5)}` : null;

  const columns: RTColumn<DarDashboardRow>[] = [
    {
      id: 'select',
      label: (
        <label className={cn(TAP_ICON_MD, 'inline-flex items-center justify-center')}>
          {/* tap-ok: the 44px box is the wrapping <label>, not the 16px glyph */}
          <Checkbox checked={allSelected} onCheckedChange={onToggleAll} aria-label="Select all enrolled rows" />
        </label>
      ),
      thClassName: 'w-8',
      card: 'avatar',
      render: (r) => checkboxFor(r),
      cardRender: (r) => checkboxFor(r, 'mt-0.5 flex-shrink-0 items-start'),
    },
    {
      id: 'detachment',
      label: 'Detachment',
      card: 'primary',
      render: (r) => (
        <>
          <div className="font-medium text-zinc-900">{r.detachment_name}<GroupChip label={r.group_label} /></div>
          {r.client_label && <div className="text-[10px] text-zinc-500">{r.client_label}</div>}
          <HoursOwnerTag row={r} today={today} />
        </>
      ),
      cardRender: (r) => (
        <div className="min-w-0">
          <Link
            href={`/dashboard/admin/clients/detachments/${r.detachment_id}`}
            className={cn(TAP_MD, 'inline-flex items-center md:inline font-medium text-blue-700 hover:text-blue-900 hover:underline')}
          >
            {r.detachment_name}
          </Link>
          <GroupChip label={r.group_label} />
          {(r.client_label || r.batch_number !== null) && (
            <div className="text-[10px] text-zinc-500">
              {r.client_label}
              {r.client_label && r.batch_number !== null ? ' · ' : ''}
              {r.batch_number !== null ? `B${r.batch_number}` : ''}
            </div>
          )}
          <HoursOwnerTag row={r} today={today} />
          {r.is_dar_enabled && r.submitted_at && r.submitted_by_name && (
            <div className="text-[10px] text-zinc-500 mt-0.5">
              {new Date(r.submitted_at).toLocaleTimeString('en-PH', { hour: '2-digit', minute: '2-digit', timeZone: 'Asia/Manila' })} · {r.submitted_by_name}
            </div>
          )}
        </div>
      ),
    },
    {
      id: 'batch',
      label: 'Batch',
      card: 'hidden',
      render: (r) => (r.batch_number ? <span className="text-xs">B{r.batch_number}</span> : '—'),
    },
    {
      id: 'cutoff',
      label: 'Cut-off',
      thClassName: 'col-payroll',
      tdClassName: 'text-xs col-payroll',
      cardLabel: 'Cut-off',
      render: (r) => cutoffLabel(r) ?? '—',
      cardRender: (r) =>
        !r.is_dar_enabled ? null : cutoffLabel(r)
          ? <span className="tabular-nums">{cutoffLabel(r)}</span>
          : <span className="text-zinc-400">—</span>,
    },
    {
      id: 'dmc',
      label: 'DMC deadline',
      thClassName: 'col-payroll',
      tdClassName: 'text-xs col-payroll',
      cardLabel: 'DMC due',
      render: (r) => <span className={r.dmc_overdue ? 'text-rose-700 font-medium' : ''}>{r.dmc_deadline_label}</span>,
      cardRender: (r) =>
        !r.is_dar_enabled ? null : <span className={r.dmc_overdue ? 'text-rose-700 font-medium' : ''}>{r.dmc_deadline_label}</span>,
    },
    {
      id: 'nextSalary',
      label: 'Next salary',
      thClassName: 'col-payroll',
      tdClassName: 'text-xs col-payroll',
      cardLabel: 'Next salary',
      render: (r) => r.payroll_release_label,
      cardRender: (r) => (!r.is_dar_enabled ? null : r.payroll_release_label),
    },
    {
      id: 'dar',
      label: 'DAR',
      card: 'secondary',
      render: (r) =>
        r.is_dar_enabled ? (
          <>
            <span className={`inline-block text-[10px] font-semibold px-2 py-0.5 rounded-full ${STATUS_CHIP_CLASSES[r.dar_status]}`}>
              {STATUS_LABELS[r.dar_status]}
            </span>
            {r.submitted_at && r.submitted_by_name && (
              <span className="col-submitted">
                <div className="text-[10px] text-zinc-500 mt-0.5">
                  {new Date(r.submitted_at).toLocaleTimeString('en-PH', { hour: '2-digit', minute: '2-digit', timeZone: 'Asia/Manila' })} · {r.submitted_by_name}
                </div>
              </span>
            )}
          </>
        ) : (
          <span className="inline-block text-[10px] font-semibold px-2 py-0.5 rounded-full bg-zinc-200 text-zinc-600">Not enrolled</span>
        ),
      cardRender: (r) =>
        r.is_dar_enabled ? (
          <span className={`inline-block text-[10px] font-semibold px-2 py-0.5 rounded-full ${STATUS_CHIP_CLASSES[r.dar_status]}`}>
            {STATUS_LABELS[r.dar_status]}
          </span>
        ) : (
          <span className="inline-block text-[10px] font-semibold px-2 py-0.5 rounded-full bg-zinc-200 text-zinc-600">Not enrolled</span>
        ),
    },
    {
      id: 'mismatch',
      label: 'Mismatch',
      thTitle: 'Structural per-shift mismatch between active post pool and IDOF authorized count',
      thClassName: 'col-mismatch',
      tdClassName: 'text-xs col-mismatch',
      cardLabel: 'Mismatch',
      render: (r) =>
        r.is_dar_enabled ? (
          <span className="inline-flex gap-1">
            <MismatchChip shift="DS" kind={r.mismatch_ds} />
            <MismatchChip shift="NS" kind={r.mismatch_ns} />
          </span>
        ) : '—',
      cardRender: (r) =>
        !r.is_dar_enabled ? null : (
          <span className="inline-flex gap-1">
            <MismatchChip shift="DS" kind={r.mismatch_ds} />
            <MismatchChip shift="NS" kind={r.mismatch_ns} />
          </span>
        ),
    },
    {
      id: 'completion',
      label: 'Completion',
      thTitle: "Today's submitted rows ÷ eligible rows (or draft if any cell still draft)",
      tdClassName: 'text-xs',
      cardLabel: 'Completion',
      render: (r) =>
        r.is_dar_enabled && r.completion_pct !== null ? <CompletionChip pct={r.completion_pct} mode={r.completion_mode} /> : '—',
      cardRender: (r) =>
        !r.is_dar_enabled ? null : r.completion_pct !== null
          ? <CompletionChip pct={r.completion_pct} mode={r.completion_mode} />
          : <span className="text-zinc-400">—</span>,
    },
    {
      id: 'pool',
      label: 'Pool integrity',
      thTitle: "Days in the filter range where the post pool didn't match IDOF authorized",
      tdClassName: 'text-xs',
      cardLabel: 'Pool',
      render: (r) =>
        r.is_dar_enabled && !r.never_filed && r.pool_integrity_days !== null ? <PoolIntegrityChip days={r.pool_integrity_days} /> : '—',
      cardRender: (r) =>
        !r.is_dar_enabled ? null : !r.never_filed && r.pool_integrity_days !== null
          ? <PoolIntegrityChip days={r.pool_integrity_days} />
          : <span className="text-zinc-400">—</span>,
    },
    {
      id: 'daysWithout',
      label: 'Days without DAR',
      thTitle: 'Consecutive days, ending at the last day whose alert deadline has passed, with no submitted or amended DAR',
      thClassName: 'col-days-without',
      tdClassName: 'text-xs col-days-without',
      cardLabel: 'Days without DAR',
      render: (r) => <DaysWithoutChip row={r} />,
      cardRender: (r) => (!r.is_dar_enabled ? null : <DaysWithoutChip row={r} />),
    },
    {
      id: 'posts',
      label: 'Posts',
      thClassName: 'col-posts',
      tdClassName: 'text-xs col-posts',
      cardLabel: 'Posts',
      render: (r) =>
        r.is_dar_enabled
          ? `${r.posts_in_roster}/${r.total_active_posts}${r.hidden_posts_count > 0 ? ` · ${r.hidden_posts_count} hidden` : ''}`
          : '—',
      cardRender: (r) =>
        !r.is_dar_enabled ? null
          : `${r.posts_in_roster}/${r.total_active_posts}${r.hidden_posts_count > 0 ? ` · ${r.hidden_posts_count} hidden` : ''}`,
    },
    {
      id: 'sups',
      label: 'Sups',
      thTitle: 'Assigned supervisors · how many of them can actually sign in · active coverage grants',
      thClassName: 'col-sups',
      tdClassName: 'text-xs col-sups',
      cardLabel: 'Sups',
      render: (r) =>
        r.is_dar_enabled ? (
          <>
            <span>{r.readiness.assigned} assigned · {r.can_open_count} can open · {r.active_coverage_count}c</span>
            {r.supervisor_warning && <div className="text-[10px] text-rose-600 font-medium">⚠ nobody can open</div>}
          </>
        ) : '—',
      cardRender: (r) =>
        !r.is_dar_enabled ? null : (
          <span>
            {r.readiness.assigned} assigned · {r.can_open_count} can open · {r.active_coverage_count}c
            {r.supervisor_warning && <span className="ml-1.5 text-[10px] font-medium text-rose-600">⚠ nobody can open</span>}
          </span>
        ),
    },
    {
      id: 'readiness',
      label: 'Readiness',
      thTitle: 'Can this site be encoded at all: active posts, someone who can sign in, and duty windows set',
      thClassName: 'col-readiness',
      tdClassName: 'text-xs col-readiness',
      cardLabel: 'Readiness',
      render: (r) => (r.is_dar_enabled ? <ReadinessChip row={r} /> : '—'),
      cardRender: (r) => (!r.is_dar_enabled ? null : <ReadinessChip row={r} />),
    },
    {
      id: 'actions',
      label: '',
      align: 'right',
      card: 'footer',
      render: (r) => <DarRowActions row={r} today={today} onOpenAudit={() => onOpenAudit(r)} />,
    },
  ];

  return (
    <ResponsiveTable
      columns={columns}
      rows={rows}
      view={view}
      cardColumns={cardColumns}
      rowKey={(r) => r.detachment_id}
      rowPadClass={padY}
      rowClassName={(r) => (!r.is_dar_enabled ? 'bg-zinc-50 opacity-70' : '')}
      cardsHeader={
        <label className={cn(TAP_MD, 'flex items-center gap-2 px-1 text-xs text-zinc-600')}>
          <Checkbox className={TAP_SLOP_FIXED_MD} checked={allSelected} onCheckedChange={onToggleAll} />
          <span>Select all enrolled ({enrolledCount})</span>
        </label>
      }
      emptyState={emptyState ?? "No rows match the current filters."}
    />
  );
}
