'use client'
import Link from 'next/link'
import { useMemo, useState } from 'react'
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from '@/components/ui/table'
import MobileCard from '@/components/cards/MobileCard'
import AssignOwnerDialog from '@/components/reports/AssignOwnerDialog'
import { ChartCard } from '@/components/stats/ChartCard'
import { TAP_MD, TAP_ROW_MD } from '@/lib/ui/tap-target'
import { cn } from '@/lib/utils'
import { ageTone, fmtInt, NBSP, BLOCKER_LABEL } from '@/lib/ci-stats/format'
import { ownerLabel } from '@/lib/critical-incidents/owner'
import type { CiCase } from '@/lib/ci-stats/types'
import type { AssignableUser } from '@/app/dashboard/reports/securityassistant/critical-incident/assign-actions'
import { CritChip } from './CritChip'
import { RiskSwatch } from './RiskSwatch'

const BASE = '/dashboard/reports/securityassistant/critical-incident'
// BLOCKER_LABEL now lives in lib/ci-stats/format.ts (D18c — a server-context
// cron route needs it and cannot import a runtime value from a 'use client'
// module). Re-exported here since this file is still its main JSX consumer.
export { BLOCKER_LABEL }
type Props = {
  cases: CiCase[]; resolveDays: number; viewerId: string; isAdmin: boolean; isSa: boolean; ownFiledIds: ReadonlySet<string>; users: AssignableUser[]
  onAssign: (ids: string[], userId: string | null) => Promise<{ ok: true; updated: number } | { error: string }>
  onViewAll?: (id: string) => void; showTable: boolean; onToggleTable: (id: string) => void
}
type SortKey = 'age' | 'crit' | 'site' | 'owner'
const SORT_LABEL: Record<SortKey, string> = { age: 'age', crit: 'criticality', site: 'site', owner: 'owner' }

export function CaseBoard({ cases, resolveDays, viewerId, isAdmin, isSa, ownFiledIds, users, onAssign, onViewAll, showTable, onToggleTable }: Props) {
  const [sort, setSort] = useState<{ key: SortKey; dir: 'asc' | 'desc' }>({ key: 'age', dir: 'desc' })
  // criticality is contractually 1-10 (never 0), so `?? 0` parks untriaged cases
  // below every real score rather than interleaving with them; site/owner fall back
  // to '' and so sort first ascending. Both lean on that range staying 1-10.
  const rows = useMemo(() => [...cases].sort((a, b) => {
    const m = sort.dir === 'asc' ? 1 : -1
    if (sort.key === 'age') return m * (a.age_days - b.age_days)
    if (sort.key === 'crit') return m * ((a.criticality ?? 0) - (b.criticality ?? 0))
    if (sort.key === 'site') return m * (a.site ?? '').localeCompare(b.site ?? '')
    return m * (a.owner_name ?? '').localeCompare(b.owner_name ?? '')
  }), [cases, sort])
  // Computed over `cases`, NOT `rows[0]`: the summary used to name whatever happened to
  // sort first, so it went stale the moment the reader re-sorted by criticality or site.
  // The card title is "Open cases" for the same reason — "oldest first" is only true at
  // the default sort.
  const oldest = cases.reduce((m, c) => Math.max(m, c.age_days), 0)
  const table = { columns: ['Ref', 'Age (d)', 'Crit', 'Code', 'Type', 'Site', 'Owner', 'Blockers'], rows: rows.map((c) => [c.ref, c.age_days, c.criticality, c.risk, c.type, c.site, ownerLabel({ assignedTo: c.owner_id, ownerName: c.owner_name }, viewerId), c.blockers.map((b) => BLOCKER_LABEL[b]).join('; ')]) }
  const th = (key: SortKey, label: string) => (
    <TableHead aria-sort={sort.key === key ? (sort.dir === 'asc' ? 'ascending' : 'descending') : 'none'}>
      <button type="button" onClick={() => setSort((s) => ({ key, dir: s.key === key && s.dir === 'desc' ? 'asc' : 'desc' }))} className={cn(TAP_MD, 'inline-flex items-center font-medium hover:underline')}>{label}</button>
    </TableHead>
  )
  const assign = (c: CiCase) => (
    // isSa comes from the viewer, NOT from !isAdmin: D16 admits pure supervisors
    // to this page and assignIncident() refuses them, so deriving it produced a
    // "Take this case" button that could only fail. Was: this board only renders on the Stats page, gated
    // SA/admin-only at the route (requireSaOrAdmin) — a non-admin viewer here
    // is always an SA, never a supervisor.
    // submittedBy comes from the viewer's own-filed set (the board rows carry no filer): an SA can only take a case they filed (RLS).
    <AssignOwnerDialog variant="compact" ids={[c.id]} assignedTo={c.owner_id} viewerId={viewerId} isAdmin={isAdmin} isSa={isSa}
      submittedBy={ownFiledIds.has(c.id) ? viewerId : null} users={users} onAssign={onAssign} />
  )
  return (
    // `fmtInt`, not a hand-rolled `.toLocaleString('en-PH')`, for BOTH the hint and the
    // summary below — same count, one formatter, so they can't read four digits
    // differently ("1234" vs "1,234").
    <ChartCard id="board" title="Open cases" tag="internal" hint={<span>{fmtInt(cases.length)} open · past target = {resolveDays}{NBSP}d · sorted by {SORT_LABEL[sort.key]}</span>}
      table={table} showTable={showTable} onToggleTable={onToggleTable} onViewAll={onViewAll} state={cases.length ? 'ready' : 'empty'} emptyText="No open cases match these filters."
      summary={`${fmtInt(cases.length)} open cases; the oldest is ${oldest} days old. Sorted by ${SORT_LABEL[sort.key]}, ${sort.dir === 'desc' ? 'highest first' : 'lowest first'}.`}>
      {/* desktop */}
      <div className="-mx-1 hidden overflow-x-auto md:block">
        <Table>
          <TableHeader><TableRow>{th('age', 'Ref / Age')}{th('crit', 'Crit')}<TableHead>Code</TableHead><TableHead>Type</TableHead>{th('site', 'Site')}{th('owner', 'Owner')}<TableHead>Blockers</TableHead><TableHead className="text-right">Actions</TableHead></TableRow></TableHeader>
          <TableBody>
            {rows.map((c) => (
              <TableRow key={c.id} className={TAP_ROW_MD}>
                <TableCell><span className="font-mono text-xs text-gray-500">{c.ref ?? '—'}</span><br /><span className={cn('text-sm tabular-nums', ageTone(c.age_days, resolveDays, c.past_target))}>{c.age_days}{NBSP}d</span></TableCell>
                <TableCell><CritChip value={c.criticality} /></TableCell>
                <TableCell><RiskSwatch risk={c.risk} /></TableCell>
                <TableCell className="max-w-[180px] truncate">{c.type ?? '—'}</TableCell>
                <TableCell className="max-w-[200px] truncate">{c.site ?? <span className="text-amber-700">No site</span>}</TableCell>
                <TableCell>{ownerLabel({ assignedTo: c.owner_id, ownerName: c.owner_name }, viewerId)}</TableCell>
                <TableCell><div className="flex flex-wrap gap-1">{c.blockers.map((b) => <span key={b} className="rounded bg-amber-50 px-1.5 py-0.5 text-[11px] font-medium text-amber-900 ring-1 ring-inset ring-amber-200">{BLOCKER_LABEL[b]}</span>)}</div></TableCell>
                <TableCell className="text-right"><div className="flex items-center justify-end gap-3">{assign(c)}<Link href={`${BASE}/${c.id}`} className={cn(TAP_MD, 'inline-flex items-center text-xs font-medium text-blue-700 hover:underline')}>Open</Link></div></TableCell>
              </TableRow>
            ))}
          </TableBody>
        </Table>
      </div>
      {/* phones */}
      <div className="grid gap-2 md:hidden">
        {rows.map((c) => (
          <MobileCard key={c.id} rowId={c.id}
            avatar={<CritChip value={c.criticality} />}
            primary={<span className="font-mono text-xs text-gray-500">{c.ref ?? '—'} · <span className={ageTone(c.age_days, resolveDays, c.past_target)}>{c.age_days}{NBSP}d</span></span>}
            secondary={<span><RiskSwatch risk={c.risk} /> {c.type ?? '—'} · {c.site ?? 'No site'}</span>}
            body={<div className="flex flex-wrap gap-1 text-[11px]">{c.blockers.map((b) => <span key={b} className="rounded bg-amber-50 px-1.5 py-0.5 text-amber-900 ring-1 ring-inset ring-amber-200">{BLOCKER_LABEL[b]}</span>)}</div>}
            footer={<span className="text-xs text-gray-600">Owner: {ownerLabel({ assignedTo: c.owner_id, ownerName: c.owner_name }, viewerId)}</span>}
            actions={<div className="flex items-center gap-3">{assign(c)}<Link href={`${BASE}/${c.id}`} className={cn(TAP_MD, 'inline-flex items-center text-xs font-medium text-blue-700')}>Open</Link></div>} />
        ))}
      </div>
    </ChartCard>
  )
}
