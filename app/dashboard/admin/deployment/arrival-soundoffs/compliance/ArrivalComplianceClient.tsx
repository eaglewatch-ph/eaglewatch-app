'use client'
// app/dashboard/admin/deployment/arrival-soundoffs/compliance/ArrivalComplianceClient.tsx
import { cn } from '@/lib/utils'
import { WIDE_PAGE } from '@/lib/ui/page-width'
import { useState } from 'react'
import { useSafeRefresh } from '@/lib/ui/safe-refresh'
import Link from 'next/link'
import EscalateArrivalModal, { type EscalateTarget } from './EscalateArrivalModal'
import ResponsiveTable, { type RTColumn } from '@/components/cards/responsive-table'
import SectionPanel from '@/components/admin/list/SectionPanel'
import { Button } from '@/components/ui/button'
import { EmptyState } from '@/components/ui/empty-state'
import { PageHeading } from '@/components/ui/page-heading'
import { StatusChip } from '@/components/ui/status-chip'
import { TAP_MD } from '@/lib/ui/tap-target'

export type ChronicRow = {
  guardId: string
  guardName: string
  guardCode: string | null
  detachmentId: string | null
  detachmentName: string | null
  missedCount: number
  lateCount: number
  lastMissedLabel: string
  recentMissedLabels: string[]
  windowDays: number
  missed: { movementId: string; effectiveDate: string; dateLabel: string; shift: 'DS' | 'NS' | null; deadline: string }[]
  late: { effectiveDate: string; dateLabel: string; shift: 'DS' | 'NS' | null; minutesLate: number }[]
}

export type DetRow = {
  detachmentId: string
  detachmentName: string
  totalObligations: number
  missedCount: number
  lateCount: number
  missedPct: number
  latePct: number
  chronicGuardCount: number
}

export type RecentRow = {
  id: string
  guardId: string
  guardName: string
  detachmentName: string
  blotter: string | null
  missedCount: number
  filedAtLabel: string
}

type Props = {
  windowDays: number
  missedThreshold: number
  chronicRows: ChronicRow[]
  detRows: DetRow[]
  recentRows: RecentRow[]
  /** Deployment section EDIT (the server action refuses a view-only admin): false hides File discipline case. */
  canEdit: boolean
}

function guardDisciplineHref(guardId: string): string {
  return `/dashboard/admin/human-resources/employees/${guardId}?tab=discipline-information`
}

export default function ArrivalComplianceClient({ windowDays, missedThreshold, chronicRows, detRows, recentRows, canEdit }: Props) {
  const safeRefresh = useSafeRefresh()
  const [target, setTarget] = useState<EscalateTarget | null>(null)

  const detColumns: RTColumn<DetRow>[] = [
    { id: 'detachment', label: 'Detachment', card: 'name', render: (d) => <span className="font-medium">{d.detachmentName}</span> },
    { id: 'obligations', label: 'Obligations', align: 'right', cardLabel: 'Obligations', render: (d) => <span className="tabular-nums">{d.totalObligations}</span> },
    { id: 'missed', label: 'Missed', align: 'right', cardLabel: 'Missed', render: (d) => <span className="tabular-nums">{d.missedCount}</span> },
    {
      id: 'missedPct', label: 'Missed %', align: 'right', cardLabel: 'Missed %', card: 'chip',
      render: (d) => <span className={cn('tabular-nums font-medium', d.missedPct >= 25 && 'text-danger-fg')}>{d.missedPct}%</span>,
      cardRender: (d) => <StatusChip tone={d.missedPct >= 25 ? 'danger' : 'neutral'}>Missed {d.missedPct}%</StatusChip>,
    },
    { id: 'latePct', label: 'Late %', align: 'right', cardLabel: 'Late %', render: (d) => <span className="tabular-nums">{d.latePct}%</span> },
    { id: 'chronic', label: 'Late too often', align: 'right', cardLabel: 'Guards late too often', render: (d) => <span className="tabular-nums">{d.chronicGuardCount || '—'}</span> },
  ]

  const chronicColumns: RTColumn<ChronicRow>[] = [
    {
      id: 'guard', label: 'Guard', cardLabel: 'Guard', card: 'name', thClassName: 'min-w-44',
      render: (r) => (
        <>
          {r.guardCode && <div className="font-mono text-xs tabular-nums text-muted-foreground">{r.guardCode}</div>}
          <Link href={guardDisciplineHref(r.guardId)} className={cn(TAP_MD, 'inline-flex items-center md:inline font-medium text-link hover:underline')}>{r.guardName}</Link>
        </>
      ),
      cardRender: (r) => (
        <Link href={guardDisciplineHref(r.guardId)} className={cn(TAP_MD, 'inline-flex items-center md:inline font-medium text-link hover:underline')}>{r.guardName}</Link>
      ),
    },
    { id: 'guard_code', label: 'Guard code', card: 'code', tableHidden: true, render: (r) => r.guardCode },
    { id: 'detachment', label: 'Detachment', cardLabel: 'Detachment', render: (r) => <span>{r.detachmentName ?? '—'}</span> },
    {
      id: 'missed', label: 'Missed', align: 'right', cardLabel: 'Missed', card: 'chip',
      render: (r) => <span className="tabular-nums font-semibold text-danger-fg">{r.missedCount}</span>,
      cardRender: (r) => <StatusChip tone="danger">Missed {r.missedCount}</StatusChip>,
    },
    { id: 'late', label: 'Late', align: 'right', cardLabel: 'Late', render: (r) => <span className="tabular-nums">{r.lateCount || '—'}</span> },
    {
      id: 'lastMissed', label: 'Last missed', cardLabel: 'Last missed', card: 'fact',
      render: (r) => <span className="whitespace-nowrap">{r.lastMissedLabel}</span>,
      cardRender: (r) => `Last missed ${r.lastMissedLabel}`,
    },
    { id: 'recent', label: 'Recent missed dates', cardLabel: 'Recent missed dates', render: (r) => <span className="text-xs text-muted-foreground">{r.recentMissedLabels.join(' · ')}</span> },
    // The server action refuses a view-only admin, so only an editor gets the button.
    ...(canEdit ? [{
      id: 'action', label: 'Action', align: 'right', card: 'mainAction', pinEnd: '12rem', thClassName: 'px-2', tdClassName: 'px-2',
      render: (r: ChronicRow) => r.detachmentId ? (
        <Button
          type="button"
          className={TAP_MD}
          aria-label={`File discipline case for ${r.guardName}`}
          onClick={() => setTarget({ guardId: r.guardId, guardName: r.guardName, detachmentId: r.detachmentId!, detachmentName: r.detachmentName, windowDays: r.windowDays, missed: r.missed, late: r.late })}
        >
          File discipline case
        </Button>
      ) : null,
    } satisfies RTColumn<ChronicRow>] : []),
  ]

  const recentColumns: RTColumn<RecentRow>[] = [
    {
      id: 'guard', label: 'Guard', cardLabel: 'Guard', card: 'name',
      render: (r) => <Link href={guardDisciplineHref(r.guardId)} className={cn(TAP_MD, 'inline-flex items-center md:inline font-medium text-link hover:underline')}>{r.guardName}</Link>,
    },
    { id: 'detachment', label: 'Detachment', cardLabel: 'Detachment', render: (r) => <span>{r.detachmentName}</span> },
    {
      id: 'missed', label: 'Missed', align: 'right', cardLabel: 'Missed', card: 'chip',
      render: (r) => <span className="tabular-nums">{r.missedCount}</span>,
      cardRender: (r) => <StatusChip tone="neutral">Missed {r.missedCount}</StatusChip>,
    },
    {
      id: 'filed', label: 'Filed', cardLabel: 'Filed', card: 'fact',
      render: (r) => <span className="whitespace-nowrap">{r.filedAtLabel}</span>,
      cardRender: (r) => `Filed ${r.filedAtLabel}`,
    },
    {
      id: 'case', label: 'Case', align: 'right', card: 'mainAction', pinEnd: '11rem', thClassName: 'px-2', tdClassName: 'px-2',
      render: (r) => (
        <Button asChild variant="outline" className={TAP_MD}>
          <Link href={guardDisciplineHref(r.guardId)} className={TAP_MD} aria-label={`Open case${r.blotter ? ` ${r.blotter}` : ''} for ${r.guardName}`}>
            {r.blotter ? `Open ${r.blotter}` : 'Open case'}
          </Link>
        </Button>
      ),
    },
  ]

  return (
    <div className={cn(WIDE_PAGE, 'py-6 space-y-6')}>
      <PageHeading
        title="Arrival compliance"
        caption={`Last ${windowDays} days. A guard shows under "Late too often" after ${missedThreshold} or more missed arrivals.`}
      />

      <SectionPanel title="By detachment" count={detRows.length} definition="Worst first.">
        <ResponsiveTable
          columns={detColumns}
          rows={detRows}
          rowKey={(d) => d.detachmentId}
          cardVariant="list"
          rowPadClass="py-3"
          tableMinWidth="640px"
          emptyState={<EmptyState kind="nothing-yet" message="No finished arrival checks in this period." />}
        />
      </SectionPanel>

      <SectionPanel title="Late too often" count={chronicRows.length} definition="Guards with missed arrivals that no discipline case covers yet.">
        <ResponsiveTable
          columns={chronicColumns}
          rows={chronicRows}
          rowKey={(r) => `${r.guardId}|${r.detachmentId ?? ''}`}
          cardVariant="list"
          rowPadClass="py-3"
          tableMinWidth="1000px"
          emptyState={<EmptyState kind="nothing-yet" message="No guard has enough unfiled missed arrivals for a new case." />}
        />
      </SectionPanel>

      {recentRows.length > 0 && (
        <SectionPanel title="Recently filed" count={recentRows.length} definition="Discipline cases filed in this period.">
          <ResponsiveTable
            columns={recentColumns}
            rows={recentRows}
            rowKey={(r) => r.id}
            cardVariant="list"
            rowPadClass="py-3"
            tableMinWidth="720px"
          />
        </SectionPanel>
      )}

      {target && (
        <EscalateArrivalModal
          target={target}
          onClose={() => setTarget(null)}
          onFiled={() => { setTarget(null); void safeRefresh() }}
        />
      )}
    </div>
  )
}
