'use client'

import { useMemo, useState } from 'react'
import Link from 'next/link'
import { Button } from '@/components/ui/button'
import { cn } from '@/lib/utils'
import { TAP_MD, TAP_SELECT_MD } from '@/lib/ui/tap-target'
import { Input } from '@/components/ui/input'
import { EmptyState } from '@/components/ui/empty-state'
import { Panel } from '@/components/ui/panel'
import { StatusChip, type StatusTone } from '@/components/ui/status-chip'
import ResponsiveTable, { type RTColumn } from '@/components/cards/responsive-table'
import HardCopyReceiptDialog, { type ReceiptDialogTarget } from '@/components/doc201/HardCopyReceiptDialog'
import { PhtDate } from '@/components/datetime/PhtDate'
import {
  PAPER_LABEL, STATUS_LABEL, filterRows, leftFilters, leftHiddenReason, type LastDayStatus, type PaperState, type ResigningRow,
} from '@/lib/employees/resigning-guards-pure'

const selectCls = cn('rounded-md border bg-background px-2 text-sm', TAP_SELECT_MD)

const STATUS_TONE: Record<LastDayStatus, StatusTone> = { overdue: 'danger', today: 'warning', this_week: 'warning', upcoming: 'neutral' }
const PAPER_TONE: Record<PaperState, StatusTone> = { with_hr: 'success', collected: 'info', to_bring: 'info', not_with_hr: 'warning' }

function paperText(r: ResigningRow): string {
  return r.paper === 'collected' && r.paperBy ? `Collected by ${r.paperBy}` : PAPER_LABEL[r.paper]
}

function dayText(r: ResigningRow): string {
  return r.daysLeft < 0 ? `${-r.daysLeft} day${r.daysLeft === -1 ? '' : 's'} ago` : r.daysLeft === 0 ? 'today' : `in ${r.daysLeft} day${r.daysLeft === 1 ? '' : 's'}`
}

export default function ResigningGuardsClient({ rows, today, canEdit }: { rows: ResigningRow[]; today: string; canEdit: boolean }) {
  const [q, setQ] = useState('')
  const [siteId, setSiteId] = useState('')
  const [status, setStatus] = useState<LastDayStatus | ''>('')
  const [paper, setPaper] = useState<PaperState | ''>('')
  const [target, setTarget] = useState<ReceiptDialogTarget | null>(null)

  const sites = useMemo(() => {
    const m = new Map<string, string>()
    for (const r of rows) if (r.siteId) m.set(r.siteId, r.siteName)
    return [...m.entries()].sort((a, b) => a[1].localeCompare(b[1]))
  }, [rows])
  const filters = { q, siteId: siteId || null, status: status || null, paper: paper || null }
  const resigningBefore = rows.filter((r) => r.section === 'resigning')
  const leftBefore = rows.filter((r) => r.section === 'left')
  const resigning = filterRows(resigningBefore, filters)
  // "Left" is not narrowed by the filters that can never match it (the section says so); an empty Left blames a filter only when it alone empties it.
  const { applied: leftApplied, ignored: leftIgnored } = leftFilters(filters)
  const left = filterRows(leftBefore, leftApplied)
  const leftReason = leftHiddenReason(leftBefore, leftApplied)
  const clearFilters = () => { setQ(''); setSiteId(''); setStatus(''); setPaper('') }

  const columns = (showStatus: boolean): RTColumn<ResigningRow>[] => [
    {
      id: 'guard', label: 'Guard', card: 'name',
      render: (r) => (
        <>
          <Link className={cn('inline-block font-medium underline-offset-2 hover:underline', TAP_MD)} href={`/dashboard/admin/human-resources/employees/${r.employeeId}?tab=documents`}>{r.name}</Link>
          {r.guardCode && <div className="text-xs text-muted-foreground">{r.guardCode}</div>}
        </>
      ),
      cardRender: (r) => <Link className={cn('inline-block underline-offset-2 hover:underline', TAP_MD)} href={`/dashboard/admin/human-resources/employees/${r.employeeId}?tab=documents`}>{r.name}</Link>,
    },
    { id: 'code', label: 'Guard code', card: 'code', tableHidden: true, render: (r) => r.guardCode },
    {
      id: 'status', label: 'Status', card: 'chip', tableHidden: !showStatus,
      render: (r) => <StatusChip tone={STATUS_TONE[r.status]} icon="attention">{STATUS_LABEL[r.status]}</StatusChip>,
    },
    { id: 'paper', label: 'Original letter', card: 'chip', render: (r) => <StatusChip tone={PAPER_TONE[r.paper]}>{paperText(r)}</StatusChip> },
    {
      id: 'lastDay', label: 'Last working day', card: 'fact',
      render: (r) => <><PhtDate ymd={r.lastDay} /> <span className="text-xs text-muted-foreground">({dayText(r)})</span></>,
    },
    {
      id: 'site', label: 'Site',
      render: (r) => <>{r.siteName}{r.saNames.length > 0 && <div className="text-xs text-muted-foreground">SA: {r.saNames.join(', ')}</div>}</>,
    },
    {
      id: 'flag', label: 'To check',
      render: (r) => (r.flag ? <StatusChip tone="warning" icon="attention">{r.flag}</StatusChip> : null),
    },
    {
      id: 'action', label: <span className="sr-only">Action</span>, cardLabel: '', card: 'mainAction', align: 'right',
      render: (r) => (canEdit && r.paper !== 'with_hr' && r.copyRows.length > 0 ? (
        <Button size="sm" variant="outline" className={TAP_MD} onClick={() => setTarget({ guardName: r.name, docLabel: 'Resignation letter', rows: r.copyRows })}>Mark original received</Button>
      ) : null),
    },
  ]

  return (
    <div className="space-y-4">
      <div className="flex flex-wrap items-center gap-2">
        <Input className={cn('w-56', TAP_MD)} placeholder="Search name or code" value={q} onChange={(e) => setQ(e.target.value)} aria-label="Search guards" />
        <select className={selectCls} value={siteId} onChange={(e) => setSiteId(e.target.value)} aria-label="Site">
          <option value="">All sites</option>
          <option value="none">No site</option>
          {sites.map(([id, name]) => <option key={id} value={id}>{name}</option>)}
        </select>
        <select className={selectCls} value={status} onChange={(e) => setStatus(e.target.value as LastDayStatus | '')} aria-label="Last day">
          <option value="">Any last day</option>
          {(Object.keys(STATUS_LABEL) as LastDayStatus[]).map((s) => <option key={s} value={s}>{STATUS_LABEL[s]}</option>)}
        </select>
        <select className={selectCls} value={paper} onChange={(e) => setPaper(e.target.value as PaperState | '')} aria-label="Original letter">
          <option value="">Any paper state</option>
          {(Object.keys(PAPER_LABEL) as PaperState[]).map((p) => <option key={p} value={p}>{PAPER_LABEL[p]}</option>)}
        </select>
      </div>
      <Panel title={`Resigning (${resigning.length})`}>
        <ResponsiveTable
          columns={columns(true)}
          rows={resigning}
          rowKey={(r) => r.employeeId}
          cardVariant="list"
          emptyState={resigningBefore.length > 0
            ? <EmptyState kind="no-match" message="Nobody resigning matches these filters." onClearFilters={clearFilters} />
            : <EmptyState kind="nothing-yet" message="Nobody here." />}
        />
      </Panel>
      <Panel title={`Left in the last 60 days, original not with HR (${left.length})`}>
        {leftIgnored.length > 0 && <p className="mb-3 text-sm text-muted-foreground">Not filtered by: {leftIgnored.join(', ')}.</p>}
        <ResponsiveTable
          columns={columns(false)}
          rows={left}
          rowKey={(r) => r.employeeId}
          cardVariant="list"
          emptyState={leftBefore.length > 0
            ? <EmptyState kind="no-match" message={leftReason ?? 'Nobody who left matches these filters.'} onClearFilters={clearFilters} />
            : <EmptyState kind="nothing-yet" message="Nobody here." />}
        />
      </Panel>
      <HardCopyReceiptDialog target={target} today={today} onClose={() => setTarget(null)} />
    </div>
  )
}
