// app/dashboard/admin/training/refreshers/refresher-lens-config.tsx
//
// Configuration of the Refreshers list: the state sections, the tiles and the columns (ResponsiveTable columns: the table shows them all with the
// state and the actions pinned right; the phone card takes name / code / chips / fact / main action from the tagged ones and puts the rest in
// Details). The column render functions are built inside RefresherLensClient, so they never cross an RSC boundary; `StatePill` alone is also
// rendered by the server (Expiring Files), so nothing here may use hooks.

import Link from 'next/link'
import type { RTColumn } from '@/components/cards/responsive-table'
import type { MobileSortOption } from '@/components/tables/MobileSortSelect'
import type { MetricCardSpec } from '@/components/admin/queue-page/types'
import type { RefresherDueRow } from '@/lib/training/recert-admin'
import type { RecertState } from '@/types/training'
import { StatusChip, type StatusTone } from '@/components/ui/status-chip'
import { CertificateLink } from '@/components/training/CertificateLink'
import { PhtDate } from '@/components/datetime/PhtDate'
import { formatTimestampDatePHT } from '@/lib/datetime/pht'
import { TAP_MD } from '@/lib/ui/tap-target'
import { cn } from '@/lib/utils'
import { GuardName, sortHead, type SortOpts } from '../../deployment/accessibility/accessibility-columns'
import { NudgeButton, type NudgeState } from '../dashboard/row-nudge'

// ---------------------------------------------------------------------------
// Overdue-age helper — pure, edge-safe, hydration-stable.
// Uses a server-provided PHT `today` (YYYY-MM-DD) anchored to noon UTC so that
// SSR and client hydration always compute the same value even across a day
// boundary. Returns null when the row is not overdue.
// The aging-bucket THRESHOLDS (≤30 / 31–60 / 61–90 / >90) match the Analytics
// tab's buildRecertAnalytics exactly. The reference instant differs by design:
// this lens (a Client Component) anchors to noon-PHT-today for hydration
// stability, whereas the once-rendered Analytics Server Component uses the exact
// wall-clock now — so a guard within ~12h of a 30/60/90-day boundary can land one
// bucket apart between the two. Overdue-vs-not classification is unaffected; only
// the sub-bucket can differ.
// ---------------------------------------------------------------------------
export function daysOverdue(dueAt: string, today: string): number | null {
  const due = new Date(dueAt).getTime()
  const now = new Date(today + 'T12:00:00Z').getTime() // noon-UTC anchor, hydration-stable // tz-ok
  if (due >= now) return null
  return Math.floor((now - due) / 86_400_000)
}

type SectionState = Exclude<RecertState, 'none'>

/** The sections, in order. `days` is the "due soon" window set in the training settings. */
export function refresherSections(days: number): { id: SectionState; label: string; definition: string; empty: string }[] {
  return [
    { id: 'overdue', label: 'Overdue', definition: 'Past the due date: the module has to be passed again.', empty: 'Nothing is overdue.' },
    { id: 'due_soon', label: 'Due soon', definition: `Due within ${days} days.`, empty: 'Nothing is due soon.' },
    { id: 'up_to_date', label: 'Up to date', definition: 'Passed, and the next due date is further off.', empty: 'No certification is up to date.' },
  ]
}

const STATE_CHIP: Record<string, { tone: StatusTone; icon?: 'attention'; label: string }> = {
  overdue: { tone: 'danger', label: 'Overdue' },
  due_soon: { tone: 'warning', icon: 'attention', label: 'Due soon' },
  up_to_date: { tone: 'success', label: 'Up to date' },
}

export function StatePill({ state }: { state: string }) {
  const c = STATE_CHIP[state] ?? STATE_CHIP.up_to_date
  return <StatusChip tone={c.tone} icon={c.icon}>{STATE_CHIP[state]?.label ?? state}</StatusChip>
}

function enforcementChip(r: RefresherDueRow) {
  if (!r.retroEnforced) return null
  return r.wouldLock ? <StatusChip tone="danger">Would lock</StatusChip> : <StatusChip tone="warning">Enforced</StatusChip>
}

const cadenceNote = (r: RefresherDueRow) =>
  r.cadenceSource === 'client' ? 'client schedule' : r.cadenceSource === 'detachment' ? 'site schedule' : null

/** The tiles: distinct overdue people, distinct due-soon people, and the certifications (one per person per module). */
export function buildRefresherMetrics(rows: RefresherDueRow[], days: number, audience: 'guards' | 'office'): MetricCardSpec[] {
  const people = audience === 'office' ? 'office staff' : 'guards'
  const distinct = (state: SectionState) => new Set(rows.filter((r) => r.recertState === state).map((r) => r.employeeId)).size
  const overdue = distinct('overdue')
  return [
    { label: `Overdue ${people}`, value: overdue, tone: overdue > 0 ? 'red' : 'neutral', hint: 'With a module past its due date' },
    { label: 'Due soon', value: distinct('due_soon'), tone: 'yellow', hint: `${people === 'guards' ? 'Guards' : 'Office staff'} with a module due within ${days} days` },
    { label: 'Certifications tracked', value: rows.length, tone: 'neutral', hint: 'One per person for each repeating module' },
  ]
}

/** The phone's Sort list: the same columns the table headers sort. Keys are the `?sort=` keys the headers write. */
export function refresherSortOptions(audience: 'guards' | 'office'): MobileSortOption[] {
  const office = audience === 'office'
  return [
    { key: 'fullName', label: office ? 'Name' : 'Guard', kind: 'text' },
    { key: 'moduleTitle', label: 'Module', kind: 'text' },
    ...(office ? [] : [{ key: 'detachmentName', label: 'Detachment', kind: 'text' as const }, { key: 'clientName', label: 'Client', kind: 'text' as const }]),
    { key: 'completedAt', label: 'Last certified', kind: 'date' },
    { key: 'dueAt', label: 'Next due', kind: 'date' },
  ]
}

export type RefresherColumnOpts = SortOpts & {
  audience: 'guards' | 'office'
  /** Which names link to their record: only for a viewer who can open that section (others would bounce). */
  links: { employees: boolean; detachments: boolean }
  /** The server's PHT day, for "Overdue by". */
  today: string
  canNudge: boolean
  nudged: Record<string, NudgeState>
  onNudge: (employeeId: string) => void
}

const canNudgeRow = (r: RefresherDueRow, o: RefresherColumnOpts) => o.canNudge && r.recertState !== 'up_to_date'

const certificate = (r: RefresherDueRow) => <CertificateLink scope="module" id={r.moduleId} previewAs={r.employeeId} subjectName={r.moduleTitle} />

export function refresherColumnsFor(o: RefresherColumnOpts): RTColumn<RefresherDueRow>[] {
  const office = o.audience === 'office'
  const name = (r: RefresherDueRow) => <GuardName name={r.fullName} employeeId={r.employeeId} canView={o.links.employees} className="break-words font-medium" />
  const nudge = (r: RefresherDueRow) => <NudgeButton state={o.nudged[r.employeeId]} onClick={() => o.onNudge(r.employeeId)} />
  const text = (value: string | null) => (value ? <span className="break-words">{value}</span> : <span className="text-muted-foreground">—</span>)
  const date = (instant: string) => <PhtDate instant={instant} className="whitespace-nowrap tabular-nums" />
  return [
    {
      id: 'guard', card: 'name', ...sortHead(office ? 'Name' : 'Guard', 'fullName', o),
      render: (r) => (
        <div className="min-w-[11rem] break-words">
          <div>{name(r)}</div>
          {!office && <div className="font-mono text-xs text-muted-foreground">{r.guardCode ?? '—'}</div>}
        </div>
      ),
      cardRender: name,
    },
    // Card-only: the table's Guard cell already shows the code. An office record has none.
    ...(office ? [] : [{ id: 'guard_code', label: 'Guard code', card: 'code' as const, tableHidden: true, render: (r: RefresherDueRow) => r.guardCode }]),
    {
      id: 'module', card: 'fact', tdClassName: 'min-w-[10rem]', ...sortHead('Module', 'moduleTitle', o),
      render: (r) => <span className="break-words">{r.moduleTitle}</span>,
      cardRender: (r) => `${r.moduleTitle} · next due ${formatTimestampDatePHT(r.dueAt)}${cadenceNote(r) ? ` (${cadenceNote(r)})` : ''}`,
    },
    // What is due and by how much comes before the site details: it must show on a laptop without scrolling sideways.
    {
      id: 'due', ...sortHead('Next due', 'dueAt', o), cardLabel: '', // on the phone it sits in the fact line
      render: (r) => (
        <div>
          {date(r.dueAt)}
          {cadenceNote(r) && <div className="text-xs text-muted-foreground">{cadenceNote(r)}</div>}
        </div>
      ),
    },
    {
      id: 'overdue_by', label: 'Overdue by',
      render: (r) => {
        const days = daysOverdue(r.dueAt, o.today)
        return days === null ? <span className="text-muted-foreground">—</span> : <span className="whitespace-nowrap tabular-nums">{days} {days === 1 ? 'day' : 'days'}</span>
      },
    },
    ...(office
      ? [{ id: 'position', label: 'Position', render: (r: RefresherDueRow) => text(r.position) }]
      : [
          {
            id: 'detachment', tdClassName: 'min-w-[12rem]', ...sortHead('Detachment', 'detachmentName', o),
            render: (r: RefresherDueRow) => (r.detachmentName && r.detachmentId && o.links.detachments
              ? <Link href={`/dashboard/admin/clients/detachments/${r.detachmentId}`} className={cn(TAP_MD, 'inline-flex items-center break-words text-link hover:underline md:inline')}>{r.detachmentName}</Link>
              : text(r.detachmentName)),
          },
          { id: 'client', tdClassName: 'min-w-[9rem]', ...sortHead('Client', 'clientName', o), render: (r: RefresherDueRow) => text(r.clientName) },
        ]),
    // On the phone the certificate sits here when Nudge takes the card's main action.
    {
      id: 'completed', ...sortHead('Last certified', 'completedAt', o),
      render: (r) => date(r.completedAt),
      cardRender: (r) => (canNudgeRow(r, o) ? <span className="inline-flex flex-wrap items-center gap-2">{date(r.completedAt)}{certificate(r)}</span> : date(r.completedAt)),
    },
    // Card-only: on the table the state chip sits in the pinned last cell.
    { id: 'state_chip', label: 'State', card: 'chip', tableHidden: true, render: (r) => <StatePill state={r.recertState} /> },
    {
      id: 'enforcement', label: 'Enforcement', card: 'chip',
      render: (r) => enforcementChip(r) ?? <span className="text-muted-foreground">—</span>,
      cardRender: enforcementChip,
    },
    {
      id: 'actions', label: 'State and actions', card: 'mainAction', pinEnd: '15rem', align: 'right', thClassName: 'px-2', tdClassName: 'px-2',
      render: (r) => (
        <div className="flex flex-col items-end gap-1.5">
          <StatePill state={r.recertState} />
          <div className="flex flex-wrap justify-end gap-2">{certificate(r)}{canNudgeRow(r, o) && nudge(r)}</div>
        </div>
      ),
      cardRender: (r) => (canNudgeRow(r, o) ? nudge(r) : certificate(r)),
    },
  ]
}
