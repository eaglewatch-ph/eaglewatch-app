'use client'

// The Security Assistants roster: one grouped table from `md` (region rows; a person's cells span their city lines), one ListCard per
// person per region below it. The page resolves everything a row shows; this file only lays it out.

import { Fragment } from 'react'
import Link from 'next/link'
import { PhoneNumber } from '@/components/PhoneNumber'
import { Button } from '@/components/ui/button'
import { EmptyState } from '@/components/ui/empty-state'
import { ListCard } from '@/components/ui/list-card'
import { ScrollHintRow } from '@/components/ui/ScrollHintRow'
import { StatusChip } from '@/components/ui/status-chip'
import type { DemandSection } from '@/lib/demand/city-rules'
import { TAP_MD } from '@/lib/ui/tap-target'
import { useUrlParams } from '@/lib/use-url-params'
import { cn } from '@/lib/utils'
import type { EmployeeStatus } from '@/types/master-lists'
import {
  contactDetail, dash, day, detachmentLinks, GRID_FRAME, HeaderCell, nameLink, PIN_END_TD, PIN_END_TH, PIN_START_TD, PIN_START_TH,
  RegionRow, siteContacts, statusPill, TD, TD_MONEY, TD_TEXT, THEAD,
} from '../supervisors/roster-parts'
import { SupervisorMenu, type ClusterDetachment } from '../supervisors/SupervisorRowActions'

export type SaRosterRow = {
  id: string
  employeeId: string
  name: string | null
  code: string | null
  status: EmployeeStatus
  noticeNumber: number | null
  nonConfirming: boolean
  contact: string | null
  position: string
  section: DemandSection
  /** One line per city the person covers in this region. */
  cities: { city: string; detachments: ClusterDetachment[]; siteContacts: string[] }[]
  licenseType: string | null
  licenseExpiry: string | null
  screeningStart: string | null
  screeningDate: string | null
  promotionOrder: string | null
  trainings: number
  allowance: { client: string | null; agency: string | null; total: string | null }
}

const COLUMN_COUNT = 17

const positionChip = (r: SaRosterRow) => <StatusChip tone="neutral">{r.position}</StatusChip>

function rowActions(r: SaRosterRow) {
  return {
    main: (
      <Button asChild variant="outline" className={TAP_MD}>
        {/* tap-ok: the Button around it is the 44 px tap target and the link fills it */}
        <Link href={`/dashboard/admin/human-resources/employees/${r.employeeId}`} aria-label={`Open profile of ${r.name ?? 'security assistant'}`}>
          Open profile
        </Link>
      </Button>
    ),
    menu: (
      <SupervisorMenu
        employeeId={r.employeeId}
        personName={r.name}
        personContact={r.contact}
        cluster={r.cities.flatMap((c) => c.detachments)}
        fallback="security assistant"
        linePrefix="SA: "
      />
    ),
  }
}

function SaRosterGrid({ rows }: { rows: SaRosterRow[] }) {
  return (
    <ScrollHintRow className={GRID_FRAME}>
      <table className="w-full text-sm">
        <thead className={THEAD}>
          <tr className="h-9">
            <HeaderCell>City</HeaderCell>
            <HeaderCell>Detachment</HeaderCell>
            <HeaderCell>Code</HeaderCell>
            <HeaderCell className={PIN_START_TH}>Name</HeaderCell>
            <HeaderCell>Position</HeaderCell>
            <HeaderCell>Status</HeaderCell>
            <HeaderCell>Contact</HeaderCell>
            <th scope="colgroup" colSpan={2} className="text-left">License</th>
            <th scope="colgroup" colSpan={3} className="text-left">Screening</th>
            <th scope="colgroup" colSpan={3} className="text-left">Allowance</th>
            <HeaderCell className="text-right">Trainings</HeaderCell>
            <HeaderCell className={cn('w-px text-right', PIN_END_TH)}>Action</HeaderCell>
          </tr>
          <tr className="h-9">
            <HeaderCell rowSpan={1}>Type</HeaderCell>
            <HeaderCell rowSpan={1}>Expiry</HeaderCell>
            <HeaderCell rowSpan={1}>Screening start</HeaderCell>
            <HeaderCell rowSpan={1}>Screening date</HeaderCell>
            <HeaderCell rowSpan={1}>Promotion order</HeaderCell>
            <HeaderCell rowSpan={1} className="text-right">Client subsidized</HeaderCell>
            <HeaderCell rowSpan={1} className="text-right">Agency subsidized</HeaderCell>
            <HeaderCell rowSpan={1} className="text-right" title="Client + Agency">Total actual</HeaderCell>
          </tr>
        </thead>
        <tbody>
          {rows.map((r, idx) => {
            const actions = rowActions(r)
            const span = r.cities.length
            return (
              <Fragment key={r.id}>
                {r.section !== rows[idx - 1]?.section && <RegionRow section={r.section} colSpan={COLUMN_COUNT} />}
                {r.cities.map((c, line) => (
                  <tr key={c.city} className={cn('bg-card hover:bg-muted', line === 0 ? 'border-t-2' : 'border-t')}>
                    <td className={cn(TD, 'border-r bg-muted align-middle font-bold whitespace-nowrap')}>{c.city}</td>
                    <td className={cn(TD, 'min-w-44 border-r bg-card align-middle')}>
                      <div className="flex flex-col items-start gap-0.5">
                        {detachmentLinks(c.detachments)}
                        {siteContacts(c.siteContacts)}
                      </div>
                    </td>
                    {line === 0 && (
                      <>
                        <td rowSpan={span} className={cn(TD_TEXT, 'font-mono')} translate="no">{r.code ?? dash}</td>
                        <td rowSpan={span} className={cn(TD, 'min-w-44', PIN_START_TD)}>{nameLink(r)}</td>
                        <td rowSpan={span} className={cn(TD, 'whitespace-nowrap')}>{positionChip(r)}</td>
                        <td rowSpan={span} className={cn(TD, 'whitespace-nowrap')}>{statusPill(r)}</td>
                        <td rowSpan={span} className={TD_TEXT}><PhoneNumber value={r.contact} /></td>
                        <td rowSpan={span} className={TD_TEXT}>{r.licenseType ?? dash}</td>
                        <td rowSpan={span} className={TD_TEXT}>{day(r.licenseExpiry) ?? dash}</td>
                        <td rowSpan={span} className={TD_TEXT}>{day(r.screeningStart) ?? dash}</td>
                        <td rowSpan={span} className={TD_TEXT}>{day(r.screeningDate) ?? dash}</td>
                        <td rowSpan={span} className={TD_TEXT}>{day(r.promotionOrder) ?? dash}</td>
                        <td rowSpan={span} className={TD_MONEY}>{r.allowance.client ?? dash}</td>
                        <td rowSpan={span} className={TD_MONEY}>{r.allowance.agency ?? dash}</td>
                        <td rowSpan={span} className={cn(TD_MONEY, 'font-semibold')}>{r.allowance.total ?? dash}</td>
                        <td rowSpan={span} className={TD_MONEY}>{r.trainings}</td>
                        <td rowSpan={span} className={cn(TD, 'text-right whitespace-nowrap', PIN_END_TD)}>
                          <div className="flex items-center justify-end gap-2">
                            {actions.main}
                            {actions.menu}
                          </div>
                        </td>
                      </>
                    )}
                  </tr>
                ))}
              </Fragment>
            )
          })}
        </tbody>
      </table>
    </ScrollHintRow>
  )
}

function SaRosterCards({ rows }: { rows: SaRosterRow[] }) {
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
                <span className="flex flex-col gap-1">
                  {r.cities.map((c) => (
                    <span key={c.city} className="flex flex-wrap items-center gap-x-2">
                      <span>{c.city} ·</span>
                      {detachmentLinks(c.detachments)}
                    </span>
                  ))}
                </span>
              }
              mainAction={actions.main}
              menu={actions.menu}
              details={[
                { id: 'contact', label: 'Contact', value: contactDetail(r.contact) },
                ...r.cities.filter((c) => c.siteContacts.length > 0).map((c) => ({
                  id: `site-contacts-${c.city}`,
                  label: r.cities.length > 1 ? `Site contacts, ${c.city}` : 'Site contacts',
                  value: siteContacts(c.siteContacts),
                })),
                { id: 'license-type', label: 'License type', value: r.licenseType },
                { id: 'license-expiry', label: 'License expiry', value: day(r.licenseExpiry) },
                { id: 'screening-start', label: 'Screening start', value: day(r.screeningStart) },
                { id: 'screening-date', label: 'Screening date', value: day(r.screeningDate) },
                { id: 'promotion-order', label: 'Promotion order', value: day(r.promotionOrder) },
                { id: 'client', label: 'Client subsidized', value: r.allowance.client },
                { id: 'agency', label: 'Agency subsidized', value: r.allowance.agency },
                { id: 'total', label: 'Total actual', value: r.allowance.total },
                { id: 'trainings', label: 'Trainings', value: r.trainings },
              ]}
            />
          </Fragment>
        )
      })}
    </div>
  )
}

export default function SaRosterTable({ rows, hasFilters }: { rows: SaRosterRow[]; hasFilters: boolean }) {
  const { writeParams } = useUrlParams()

  if (rows.length === 0) {
    return (
      <div className="rounded-lg border bg-card">
        {hasFilters ? (
          <EmptyState
            kind="no-match"
            message="No security assistants match the current filters."
            onClearFilters={() => writeParams((sp) => {
              for (const key of ['det', 'code', 'status', 'q', 'city', 'page']) sp.delete(key)
            })}
          />
        ) : (
          <EmptyState kind="nothing-yet" message="No security assistants are assigned to a detachment yet." />
        )}
      </div>
    )
  }

  return (
    <>
      <div className="hidden md:block"><SaRosterGrid rows={rows} /></div>
      <div className="md:hidden"><SaRosterCards rows={rows} /></div>
    </>
  )
}
