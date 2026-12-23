'use client'

// The Supervisors roster: one grouped table from `md` (region rows, city and cluster rowspans), one ListCard per row below it.
// The page resolves everything a row shows; this file only lays it out.

import { Fragment, type ReactNode } from 'react'
import Link from 'next/link'
import { Phone } from 'lucide-react'
import DerivedCell from '@/app/dashboard/admin/clients/detachments/[id]/supervisors-tab/DerivedCell'
import { PhtDate } from '@/components/datetime/PhtDate'
import { PhoneNumber } from '@/components/PhoneNumber'
import EmployeeStatusPill from '@/components/status/EmployeeStatusPill'
import { EmptyState } from '@/components/ui/empty-state'
import { ListCard } from '@/components/ui/list-card'
import { ScrollHintRow } from '@/components/ui/ScrollHintRow'
import { StatusChip } from '@/components/ui/status-chip'
import type { DemandSection } from '@/lib/demand/city-rules'
import { TAP_MD } from '@/lib/ui/tap-target'
import { useUrlParams } from '@/lib/use-url-params'
import { cn } from '@/lib/utils'
import type { EmployeeStatus } from '@/types/master-lists'
import { SupervisorMainAction, SupervisorMenu, type ClusterDetachment } from './SupervisorRowActions'

export type RosterAllowance = {
  standard: string | null
  client: string | null
  agency: string | null
  total: string | null
  excess: { sign: -1 | 0 | 1; text: string } | null
  /** `tone` null = not graded. */
  health: { tone: 'success' | 'warning' | 'danger' | null; label: string; title: string }
  /** Pooled rows only: what the row itself does not say. */
  standardNote: string | null
  totalNote: string | null
}

export type RosterRow = {
  id: string
  employeeId: string
  name: string | null
  code: string | null
  typeLabel: string
  status: EmployeeStatus
  noticeNumber: number | null
  nonConfirming: boolean
  contact: string | null
  position: string | null
  support: boolean
  section: DemandSection
  city: string
  clusterKey: string
  /** The cluster's detachments: the Detachment cell and the row menu's fields. */
  detachments: ClusterDetachment[]
  siteContacts: string[]
  licenseType: string | null
  licenseExpiry: string | null
  screeningStart: string | null
  screeningDate: string | null
  startDate: string | null
  tenure: string | null
  promotionOrder: string | null
  trainings: number
  allowance: RosterAllowance
}

const COLUMN_COUNT = 20

// Pinned cells: opaque, with a soft shadow on the side the other columns scroll under.
const PIN_START_TD = 'sticky left-0 z-[1] bg-inherit shadow-[6px_0_6px_-6px_rgba(0,0,0,0.12)]'
const PIN_START_TH = 'sticky left-0 z-10 !shadow-[inset_0_-1px_0_hsl(var(--border)),6px_0_6px_-6px_rgba(0,0,0,0.12)]'
const PIN_END_TD = 'sticky right-0 z-[1] bg-inherit shadow-[-6px_0_6px_-6px_rgba(0,0,0,0.12)]'
const PIN_END_TH = 'sticky right-0 z-10 !shadow-[inset_0_-1px_0_hsl(var(--border)),-6px_0_6px_-6px_rgba(0,0,0,0.12)]'
const TD = 'px-3 py-1.5'
const TD_TEXT = 'px-3 py-1.5 text-xs whitespace-nowrap tabular-nums'
const TD_MONEY = 'px-3 py-1.5 text-right text-xs whitespace-nowrap tabular-nums'

const dash = <span className="text-muted-foreground">—</span>

const day = (ymd: string | null): ReactNode => (ymd ? <PhtDate ymd={ymd} /> : null)

function startDate(r: RosterRow): ReactNode {
  if (!r.startDate) return null
  return (
    <>
      <PhtDate ymd={r.startDate} />
      {r.tenure && <span className="text-muted-foreground"> · {r.tenure}</span>}
    </>
  )
}

function nameLink(r: RosterRow): ReactNode {
  return (
    <span className="inline-flex flex-wrap items-center gap-2">
      <Link
        href={`/dashboard/admin/human-resources/employees/${r.employeeId}`}
        className={cn(TAP_MD, 'inline-flex items-center break-words font-medium hover:underline')}
      >
        {r.name ?? '—'}
      </Link>
      {r.nonConfirming && <StatusChip tone="warning" icon="attention">Non-confirming</StatusChip>}
    </span>
  )
}

function positionChip(r: RosterRow): ReactNode {
  if (!r.position) return <span className="text-xs text-muted-foreground">{r.typeLabel}</span>
  return <StatusChip tone={r.support ? 'info' : 'neutral'}>{r.position}</StatusChip>
}

const statusPill = (r: RosterRow) => <EmployeeStatusPill status={r.status} noticeSequence={r.noticeNumber ?? undefined} />

function detachmentLinks(r: RosterRow): ReactNode {
  return r.detachments.map((d) => (
    <Link
      key={d.id}
      href={`/dashboard/admin/clients/detachments/${d.id}`}
      className={cn(TAP_MD, 'inline-flex items-center break-words text-xs font-semibold text-link hover:underline')}
    >
      {d.name}
    </Link>
  ))
}

function siteContacts(r: RosterRow): ReactNode {
  if (r.siteContacts.length === 0) return null
  return (
    <span className="flex flex-col gap-0.5 text-xs text-muted-foreground">
      {r.siteContacts.map((c) => (
        <span key={c} className="flex items-center gap-1">
          <Phone className="size-3 shrink-0" aria-hidden="true" />
          <span className="tabular-nums">{c}</span>
          <span className="sr-only">Site contact number</span>
        </span>
      ))}
    </span>
  )
}

function standardCell({ allowance: a }: RosterRow): ReactNode {
  return (
    <span className="inline-flex flex-wrap items-center justify-end gap-2">
      <span title={a.health.title}>
        {a.health.tone
          ? <StatusChip tone={a.health.tone} icon="attention">{a.health.label}</StatusChip>
          : <span className="text-xs text-muted-foreground">{a.health.label}</span>}
      </span>
      {a.standard === null ? null : a.standardNote
        ? <DerivedCell display={<span className="font-semibold">{a.standard}</span>} tooltip={a.standardNote} />
        : <span className="font-semibold">{a.standard}</span>}
    </span>
  )
}

function totalCell({ allowance: a }: RosterRow): ReactNode {
  if (a.total === null) return null
  const value = <span className="font-semibold">{a.total}</span>
  return a.totalNote ? <DerivedCell display={value} tooltip={a.totalNote} /> : value
}

function excessCell({ allowance: a }: RosterRow): ReactNode {
  if (!a.excess) return null
  return (
    <span className={cn('font-semibold', a.excess.sign < 0 && 'text-danger-fg', a.excess.sign > 0 && 'text-success-fg')}>
      {a.excess.text}
    </span>
  )
}

function rowActions(r: RosterRow) {
  return {
    main: <SupervisorMainAction employeeId={r.employeeId} supervisorName={r.name} />,
    menu: <SupervisorMenu employeeId={r.employeeId} supervisorName={r.name} supervisorContact={r.contact} cluster={r.detachments} />,
  }
}

/** Row index → how many rows its rowspan cell covers, for each run of equal `key`. */
function spans(rows: RosterRow[], key: (r: RosterRow) => string): Map<number, number> {
  const out = new Map<number, number>()
  let i = 0
  while (i < rows.length) {
    let j = i + 1
    while (j < rows.length && key(rows[j]) === key(rows[i])) j++
    out.set(i, j - i)
    i = j
  }
  return out
}

function HeaderCell({ children, rowSpan = 2, className, title }: { children: ReactNode; rowSpan?: number; className?: string; title?: string }) {
  return (
    <th scope="col" rowSpan={rowSpan} title={title} className={cn('text-left', className)}>
      {children}
    </th>
  )
}

function RosterGrid({ rows }: { rows: RosterRow[] }) {
  const clusterSpans = spans(rows, (r) => r.clusterKey)
  // Per region: the same city name (or none) at the end of one region and the start of the next must not span the region row between them.
  const citySpans = spans(rows, (r) => `${r.section}|${r.city}`)
  return (
    <ScrollHintRow className="max-h-[75dvh] overflow-y-auto overscroll-contain rounded-lg border bg-card">
      <table className="w-full text-sm">
        {/* Two 36 px header rows: the region rows stick exactly under them (top-[72px]). */}
        <thead className="sticky top-0 z-30 text-xs text-muted-foreground [&_th]:bg-muted [&_th]:px-3 [&_th]:font-semibold [&_th]:whitespace-nowrap [&_th]:shadow-[inset_0_-1px_0_hsl(var(--border))]">
          <tr className="h-9">
            <HeaderCell>City</HeaderCell>
            <HeaderCell>Detachment</HeaderCell>
            <HeaderCell>Code</HeaderCell>
            <HeaderCell className={PIN_START_TH}>Name</HeaderCell>
            <HeaderCell>Position</HeaderCell>
            <HeaderCell>Status</HeaderCell>
            <HeaderCell>Contact</HeaderCell>
            <th scope="colgroup" colSpan={2} className="text-left">License</th>
            <th scope="colgroup" colSpan={4} className="text-left">Screening and dates</th>
            <th scope="colgroup" colSpan={5} className="text-left">Allowance</th>
            <HeaderCell className="text-right">Trainings</HeaderCell>
            <HeaderCell className={cn('w-px text-right', PIN_END_TH)}>Action</HeaderCell>
          </tr>
          <tr className="h-9">
            <HeaderCell rowSpan={1}>Type</HeaderCell>
            <HeaderCell rowSpan={1}>Expiry</HeaderCell>
            <HeaderCell rowSpan={1}>Screening start</HeaderCell>
            <HeaderCell rowSpan={1}>Screening date</HeaderCell>
            <HeaderCell rowSpan={1}>Start date</HeaderCell>
            <HeaderCell rowSpan={1}>Promotion order</HeaderCell>
            <HeaderCell rowSpan={1} className="text-right" title="Standard for the detachment, or for the group of detachments on the row">Standard</HeaderCell>
            <HeaderCell rowSpan={1} className="text-right">Client subsidized</HeaderCell>
            <HeaderCell rowSpan={1} className="text-right">Agency subsidized</HeaderCell>
            <HeaderCell rowSpan={1} className="text-right" title="Client + Agency">Total actual</HeaderCell>
            <HeaderCell rowSpan={1} className="text-right" title="Total Actual − Standard">Excess / lacking</HeaderCell>
          </tr>
        </thead>
        <tbody>
          {rows.map((r, idx) => {
            const isClusterStart = clusterSpans.has(idx)
            const actions = rowActions(r)
            return (
              <Fragment key={r.id}>
                {r.section !== rows[idx - 1]?.section && (
                  <tr>
                    <th scope="colgroup" colSpan={COLUMN_COUNT} className="sticky top-[72px] z-20 border-y-2 bg-muted px-3 py-1.5 text-left text-xs font-bold">
                      <span className="sticky left-3 inline-block">{r.section}</span>
                    </th>
                  </tr>
                )}
                <tr className={cn('bg-card hover:bg-muted', isClusterStart ? 'border-t-2' : 'border-t')}>
                  {citySpans.has(idx) && (
                    <td rowSpan={citySpans.get(idx)} className={cn(TD, 'border-r bg-muted align-middle font-bold whitespace-nowrap')}>
                      {r.city || '—'}
                    </td>
                  )}
                  {isClusterStart && (
                    <td rowSpan={clusterSpans.get(idx)} className={cn(TD, 'min-w-44 border-r bg-card align-middle')}>
                      <div className="flex flex-col items-start gap-0.5">
                        {detachmentLinks(r)}
                        {siteContacts(r)}
                      </div>
                    </td>
                  )}
                  <td className={cn(TD_TEXT, 'font-mono')} translate="no">{r.code ?? dash}</td>
                  <td className={cn(TD, 'min-w-44', PIN_START_TD)}>{nameLink(r)}</td>
                  <td className={cn(TD, 'whitespace-nowrap')}>{positionChip(r)}</td>
                  <td className={cn(TD, 'whitespace-nowrap')}>{statusPill(r)}</td>
                  <td className={TD_TEXT}><PhoneNumber value={r.contact} /></td>
                  <td className={TD_TEXT}>{r.licenseType ?? dash}</td>
                  <td className={TD_TEXT}>{day(r.licenseExpiry) ?? dash}</td>
                  <td className={TD_TEXT}>{day(r.screeningStart) ?? dash}</td>
                  <td className={TD_TEXT}>{day(r.screeningDate) ?? dash}</td>
                  <td className={TD_TEXT}>{startDate(r) ?? dash}</td>
                  <td className={TD_TEXT}>{day(r.promotionOrder) ?? dash}</td>
                  <td className={TD_MONEY}>{standardCell(r)}</td>
                  <td className={TD_MONEY}>{r.allowance.client ?? dash}</td>
                  <td className={TD_MONEY}>{r.allowance.agency ?? dash}</td>
                  <td className={TD_MONEY}>{totalCell(r) ?? dash}</td>
                  <td className={TD_MONEY}>{excessCell(r) ?? dash}</td>
                  <td className={TD_MONEY}>{r.trainings}</td>
                  <td className={cn(TD, 'text-right whitespace-nowrap', PIN_END_TD)}>
                    <div className="flex items-center justify-end gap-2">
                      {actions.main}
                      {actions.menu}
                    </div>
                  </td>
                </tr>
              </Fragment>
            )
          })}
        </tbody>
      </table>
    </ScrollHintRow>
  )
}

function RosterCards({ rows }: { rows: RosterRow[] }) {
  return (
    <div className="space-y-2">
      {rows.map((r, idx) => {
        const actions = rowActions(r)
        return (
          <Fragment key={r.id}>
            {r.section !== rows[idx - 1]?.section && <h2 className="pt-2 text-base font-semibold">{r.section}</h2>}
            <ListCard
              name={nameLink(r)}
              code={r.code}
              chips={[statusPill(r), positionChip(r)]}
              fact={
                <span className="flex flex-wrap items-center gap-x-2">
                  <span>{r.city || '—'} ·</span>
                  {detachmentLinks(r)}
                </span>
              }
              mainAction={actions.main}
              menu={actions.menu}
              details={[
                { id: 'contact', label: 'Contact', value: r.contact ? <PhoneNumber value={r.contact} compact className="[&_a]:inline-flex [&_a]:min-h-[44px] [&_a]:items-center" /> : null },
                ...(r.siteContacts.length > 0 ? [{ id: 'site-contacts', label: 'Site contacts', value: siteContacts(r) }] : []),
                { id: 'license-type', label: 'License type', value: r.licenseType },
                { id: 'license-expiry', label: 'License expiry', value: day(r.licenseExpiry) },
                { id: 'screening-start', label: 'Screening start', value: day(r.screeningStart) },
                { id: 'screening-date', label: 'Screening date', value: day(r.screeningDate) },
                { id: 'start-date', label: 'Start date', value: startDate(r) },
                { id: 'promotion-order', label: 'Promotion order', value: day(r.promotionOrder) },
                { id: 'standard', label: 'Standard allowance', value: standardCell(r) },
                { id: 'client', label: 'Client subsidized', value: r.allowance.client },
                { id: 'agency', label: 'Agency subsidized', value: r.allowance.agency },
                { id: 'total', label: 'Total actual', value: totalCell(r) },
                { id: 'excess', label: 'Excess / lacking', value: excessCell(r) },
                { id: 'trainings', label: 'Trainings', value: r.trainings },
              ]}
            />
          </Fragment>
        )
      })}
    </div>
  )
}

export default function RosterTable({ rows, hasFilters }: { rows: RosterRow[]; hasFilters: boolean }) {
  const { writeParams } = useUrlParams()

  if (rows.length === 0) {
    return (
      <div className="rounded-lg border bg-card">
        {hasFilters ? (
          <EmptyState
            kind="no-match"
            message="No supervisors match the current filters."
            onClearFilters={() => writeParams((sp) => {
              for (const key of ['det', 'code', 'status', 'q', 'city', 'kind', 'page']) sp.delete(key)
            })}
          />
        ) : (
          <EmptyState kind="nothing-yet" message="No supervisors are assigned to a detachment yet." />
        )}
      </div>
    )
  }

  return (
    <>
      <div className="hidden md:block"><RosterGrid rows={rows} /></div>
      <div className="md:hidden"><RosterCards rows={rows} /></div>
    </>
  )
}
