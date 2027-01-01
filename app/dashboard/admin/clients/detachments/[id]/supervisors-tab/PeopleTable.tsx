'use client'

// The Supervisors list of a detachment: one row per person, a card each on a phone. Nothing here belongs to the detachment
// form: every change is saved by its own action.

import { useState } from 'react'
import Link from 'next/link'
import { ChevronDown, Printer } from 'lucide-react'
import { Button } from '@/components/ui/button'
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger } from '@/components/ui/dropdown-menu'
import { ListCard } from '@/components/ui/list-card'
import { StatusChip } from '@/components/ui/status-chip'
import { PhtDate } from '@/components/datetime/PhtDate'
import { HeadSaChip } from '@/components/sa-home/HeadSaChip'
import EmployeeStatusPill from '@/components/status/EmployeeStatusPill'
import { useDrawerFocus } from '@/lib/hooks/use-drawer-focus'
import { POSITION_SHORT, type Position } from '@/lib/allowance/types'
import { sinceAge, tenureText } from '@/lib/employees/supervisor-periods'
import { formatTenure } from '@/lib/tenure'
import { TAP_ALWAYS, TAP_MD } from '@/lib/ui/tap-target'
import { cn } from '@/lib/utils'
import type { SupervisorOption, SupervisorsTabData } from './data'
import { HandledCell, RecordedCell, StandardCell } from './AllowanceCells'
import AllowanceFormulaModal from './AllowanceFormulaModal'
import AllowanceMathDrawer from './AllowanceMathDrawer'
import BulkPasteModal from './BulkPasteModal'
import CopyFromDetachmentMenu from './CopyFromDetachmentMenu'
import SupervisorPanel from './SupervisorPanel'
import PositionHistoryPanel from './PositionHistoryPanel'
import PromoteGuardModal from './PromoteGuardModal'
import SinceEditor from './SinceEditor'
import { SA, buildPersonRows, rowChip, shiftText, type PersonRow } from './supervisor-rows'

interface Props {
  detachmentId: string
  data: SupervisorsTabData
  /** Edit right on Clients. Without it the list is read-only. */
  canEdit: boolean
}

type Panel = { row: PersonRow | null; preset?: SupervisorOption }

const COLUMNS = ['Person', 'Position', 'Supervisor since', 'Tenure', 'In this position since', 'Guards handled', 'Standard allowance', 'Recorded allowance']

const guardCounts = (h: { ds_count: number; ns_count: number }) =>
  `${h.ds_count} day posts + ${h.ns_count} night posts = ${h.ds_count + h.ns_count} guards today`

function positionNote(row: PersonRow): string {
  if (row.position === SA) return 'Roving'
  const onOrder = row.label || (row.position ? POSITION_SHORT[row.position as Position] : '')
  return [shiftText(row.shift), onOrder && `on the order: ${onOrder}`].filter(Boolean).join(' · ')
}

function PoolNote({ row }: { row: PersonRow }) {
  const pool = row.computed?.pool
  if (pool?.kind !== 'sub-own-scope') return null
  return (
    <span className="block text-xs text-warning-fg">
      This sub&apos;s guards are also counted in {pool.mainName}&apos;s pool
      {pool.reason === 'has-override' ? ' (this row has its own override, so it is judged here)' : ''}.
    </span>
  )
}

export default function PeopleTable({ detachmentId, data, canEdit }: Props) {
  const rows = buildPersonRows(data)
  const [panel, setPanel] = useState<Panel | null>(null)
  const [promoting, setPromoting] = useState(false)
  const [drawerId, setDrawerId] = useState<string | null>(null)
  const [historyOf, setHistoryOf] = useState<PersonRow | null>(null)
  const [tool, setTool] = useState<'paste' | 'copy' | 'how' | null>(null)
  const drawerFocus = useDrawerFocus()
  const openDrawer = (employeeId: string) => { drawerFocus.captureTrigger(); setDrawerId(employeeId) }
  const drawerRow = drawerId ? data.rows.find((r) => r.employee_id === drawerId) : null

  const assigned = new Set(rows.map((r) => r.id))
  const posted = data.postedUnassigned.filter((p) => !assigned.has(p.id))
  const commanders = rows.filter((r) => r.position === 'Detachment Commander').length
  const scope = data.headcountScope
  // A sub-detachment sits under its main's commander.
  const commanderWarning = rows.length === 0 || scope?.kind === 'pool-sub' || commanders === 1 ? null
    : commanders === 0 ? 'This site has no Detachment Commander.'
    : `This site has ${commanders === 2 ? 'two' : commanders} Detachment Commanders.`
  const groups = [rows.filter((r) => r.position !== SA), rows.filter((r) => r.position === SA)]
  // A Security Assistant is not graded, and a row counted on a main carries no amount of its own to judge.
  const graded = data.rows.filter((r) => r.position !== SA && r.pool?.kind !== 'counted-on-main')
  const recorded = graded.filter((r) => r.total_actual !== null).length

  const head = (row: PersonRow) => {
    const chip = data.headChips[row.id]
    return <HeadSaChip clientNames={chip?.clientNames ?? []} inactive={chip?.inactive} />
  }
  const status = (row: PersonRow) =>
    row.status ? <EmployeeStatusPill status={row.status} noticeSequence={row.noticeSequence ?? undefined} /> : null
  const historyButton = (row: PersonRow) => (
    <button type="button" aria-label={`History of ${row.name}`} className={cn(TAP_MD, 'text-link underline')} onClick={() => setHistoryOf(row)}>History</button>
  )
  const since = (row: PersonRow) => (
    <SinceEditor detachmentId={detachmentId} employeeId={row.id} name={row.name} since={row.supervisorSince}
      sites={row.otherSites.length + 1} today={data.today} canEdit={canEdit} />
  )
  const nameLink = (row: PersonRow) => (
    <Link href={`/dashboard/admin/human-resources/employees/${row.id}`} className={cn(TAP_MD, 'inline-flex items-center font-medium text-link hover:underline')}>
      {row.name}
    </Link>
  )

  return (
    <section className="min-w-0 space-y-3">
      <div className="flex flex-wrap items-start justify-between gap-2">
        <div className="min-w-0">
          <h2 className="text-base font-semibold">Supervisors</h2>
          <p className="text-xs text-muted-foreground">
            {rows.length} {rows.length === 1 ? 'person' : 'people'}
            {data.headcount && <> · {guardCounts(scope?.kind === 'pool-main' ? scope.pooled : data.headcount)}</>}
            {scope?.kind === 'pool-main' && ` (pooled with ${scope.members.length - 1} sub-detachment${scope.members.length - 1 === 1 ? '' : 's'})`}
          </p>
          {graded.length > 0 && <p className="text-xs text-muted-foreground">{recorded} of {graded.length} allowances recorded</p>}
          {scope?.kind === 'pool-main' && (
            <>
              <p className="text-xs text-muted-foreground">
                {scope.members.map((m, i) => `${i === 0 ? 'This detachment' : m.name} ${m.ds_count} DS + ${m.ns_count} NS`).join(' · ')}
              </p>
              <p className="text-xs text-muted-foreground">
                Supervisors on this detachment are judged on the whole pool&apos;s permanent headcount. The same people on a
                sub-detachment read &ldquo;Counted on&rdquo; this detachment there.
              </p>
            </>
          )}
          {scope?.kind === 'pool-sub' && (
            <p className="text-xs text-muted-foreground">
              Part of{' '}
              <Link href={`/dashboard/admin/clients/detachments/${scope.mainId}?tab=supervisors`} className={cn(TAP_MD, 'inline-flex items-center text-link hover:underline')}>
                {scope.mainName}&apos;s pool →
              </Link>
            </p>
          )}
        </div>
        <div className="flex w-full flex-col gap-2 md:w-auto md:flex-row md:flex-wrap md:justify-end">
          {/* The order lists SAVED assignments, so with none saved it would only open an empty sheet. */}
          {rows.length > 0 && (
            <Button asChild variant="outline" className={TAP_MD}>
              <a href={`/dashboard/admin/clients/detachments/${detachmentId}/promotion-order?print=1`} target="_blank" rel="noreferrer" className={TAP_MD}>
                <Printer className="size-4" aria-hidden="true" />
                Print order
              </a>
            </Button>
          )}
          <DropdownMenu>
            <DropdownMenuTrigger asChild>
              <Button type="button" variant="outline" className={TAP_MD}>Allowance tools <ChevronDown className="size-4" aria-hidden="true" /></Button>
            </DropdownMenuTrigger>
            <DropdownMenuContent align="end">
              {canEdit && <DropdownMenuItem className={TAP_MD} onSelect={() => setTool('paste')}>Paste many allowances</DropdownMenuItem>}
              {canEdit && <DropdownMenuItem className={TAP_MD} onSelect={() => setTool('copy')}>Copy from another detachment</DropdownMenuItem>}
              <DropdownMenuItem className={TAP_MD} onSelect={() => setTool('how')}>How allowances are computed</DropdownMenuItem>
            </DropdownMenuContent>
          </DropdownMenu>
          {canEdit && <Button type="button" variant="outline" className={TAP_MD} onClick={() => setPromoting(true)}>+ Promote a guard</Button>}
          {canEdit && <Button type="button" className={cn(TAP_MD, 'order-first md:order-none')} onClick={() => setPanel({ row: null })}>+ Add supervisor</Button>}
        </div>
      </div>

      {posted.length > 0 && (
        <div data-testid="posted-unassigned" className="rounded-lg border bg-warning-bg p-3 text-sm text-warning-fg">
          {posted.length > 1 && <p className="font-semibold">{posted.length} people are posted here but not assigned.</p>}
          <ul className="space-y-2">
            {posted.map((p) => (
              <li key={p.id} className="flex flex-wrap items-center justify-between gap-2">
                <span className={cn('min-w-0 break-words', posted.length === 1 && 'font-semibold')}>
                  {posted.length === 1 ? `${p.full_name ?? '—'} is posted here but not assigned.` : p.full_name ?? '—'}
                </span>
                {canEdit && (
                  <Button type="button" variant="outline" size="sm" className={TAP_MD} aria-label={`Assign ${p.full_name ?? ''}`}
                    onClick={() => setPanel({ row: null, preset: p })}>
                    Assign
                  </Button>
                )}
              </li>
            ))}
          </ul>
          <p className="text-xs">Until then, this site does not show in their portal: no DAR, no inspections, no roster.</p>
        </div>
      )}

      {commanderWarning && <p className="rounded-lg border bg-warning-bg px-3 py-2 text-sm text-warning-fg">{commanderWarning}</p>}

      {rows.length === 0 ? (
        <p className="rounded-lg border bg-card p-4 text-center text-sm text-muted-foreground">No supervisors assigned.</p>
      ) : (
        <>
          <div className="hidden overflow-x-auto rounded-lg border bg-card md:block">
            <table className="w-full text-sm">
              <thead className="bg-muted text-xs text-muted-foreground">
                <tr>
                  {COLUMNS.map((label, i) => (
                    <th key={label} scope="col" className={cn('px-3 py-2 text-left align-bottom font-semibold', i > 4 && 'text-right')}>
                      {label}
                      {label === 'Tenure' && <span className="block font-normal">Eaglewatch / As supervisor</span>}
                    </th>
                  ))}
                  <th scope="col" className="px-3 py-2"><span className="sr-only">Actions</span></th>
                </tr>
              </thead>
              <tbody className="divide-y">
                {groups.map((group, g) => (
                  group.length === 0 ? null : [
                    g === 1 && (
                      <tr key="sa-heading" className="bg-muted">
                        <th colSpan={COLUMNS.length + 1} scope="colgroup" className="px-3 py-1.5 text-left text-xs font-semibold">Security Assistant</th>
                      </tr>
                    ),
                    ...group.map((row) => (
                      <tr key={row.id} className="align-top">
                        <td className="px-3 py-2">
                          {nameLink(row)} {head(row)}
                          <span className="flex flex-wrap items-center gap-2 text-xs text-muted-foreground">{status(row)}{historyButton(row)}</span>
                          <PoolNote row={row} />
                        </td>
                        <td className="px-3 py-2">
                          {row.position ?? '—'}
                          <span className="block text-xs text-muted-foreground">{positionNote(row)}</span>
                        </td>
                        <td className="px-3 py-2">{since(row)}</td>
                        <td className="px-3 py-2">{formatTenure(row.joinedOn, data.today) ?? '—'} / {formatTenure(row.supervisorSince, data.today) ?? '—'}</td>
                        <td className="px-3 py-2">
                          {row.positionSince ? <PhtDate ymd={row.positionSince} /> : '—'}
                          <span className="block text-xs text-muted-foreground">{sinceAge(row.positionSince, data.today)}</span>
                        </td>
                        <td className="px-3 py-2 text-right"><HandledCell row={row} onWhy={openDrawer} /></td>
                        <td className="px-3 py-2 text-right"><StandardCell row={row} onWhy={openDrawer} /></td>
                        <td className="px-3 py-2 text-right"><RecordedCell row={row} /></td>
                        <td className="px-3 py-2 text-right">
                          {canEdit && (
                            <Button type="button" variant="outline" size="sm" className={TAP_MD} aria-label={`Edit ${row.name}`} onClick={() => setPanel({ row })}>
                              Edit
                            </Button>
                          )}
                        </td>
                      </tr>
                    )),
                  ]
                ))}
              </tbody>
            </table>
          </div>

          <div data-testid="supervisor-cards" className="space-y-2 md:hidden">
            {groups.map((group, g) => (
              group.length === 0 ? null : [
                g === 1 && <h3 key="sa-heading" className="text-xs font-semibold text-muted-foreground">Security Assistant</h3>,
                ...group.map((row) => {
                  const chip = rowChip(row)
                  return (
                    <ListCard
                      key={row.id}
                      name={<>{nameLink(row)} {head(row)}</>}
                      chips={chip ? [
                        <StatusChip key="allowance" tone={chip.tone} icon="attention">
                          Allowance {chip.text.charAt(0).toLowerCase() + chip.text.slice(1)}
                        </StatusChip>,
                      ] : []}
                      fact={(
                        <>
                          <p>
                            {[row.position ?? 'No position', shiftText(row.shift)].filter(Boolean).join(' · ')}
                            {row.positionSince && <> · since <PhtDate ymd={row.positionSince} /></>}
                          </p>
                          <p>{tenureText(row.joinedOn, row.supervisorSince, data.today)}</p>
                          <PoolNote row={row} />
                        </>
                      )}
                      mainAction={canEdit ? (
                        <Button type="button" variant="outline" className={TAP_ALWAYS} aria-label={`Edit ${row.name}`} onClick={() => setPanel({ row })}>Edit</Button>
                      ) : undefined}
                      details={[
                        { id: 'status', label: 'Status', value: <span className="flex flex-wrap items-center gap-2">{status(row)}{historyButton(row)}</span> },
                        { id: 'since', label: 'Supervisor since', value: since(row) },
                        { id: 'order', label: 'Position', value: positionNote(row) },
                        { id: 'handled', label: 'Guards handled', value: <HandledCell row={row} onWhy={openDrawer} /> },
                        { id: 'standard', label: 'Standard allowance', value: <StandardCell row={row} onWhy={openDrawer} /> },
                        { id: 'recorded', label: 'Recorded allowance', value: <RecordedCell row={row} /> },
                      ]}
                    />
                  )
                }),
              ]
            ))}
          </div>
        </>
      )}

      {panel && canEdit && (
        <SupervisorPanel
          key={panel.row?.id ?? panel.preset?.id ?? 'add'}
          detachmentId={detachmentId}
          detachmentName={data.detachmentName}
          today={data.today}
          row={panel.row}
          preset={panel.preset}
          options={data.supervisors.filter((s) => !assigned.has(s.id))}
          people={data.people}
          onWhy={openDrawer}
          onClose={() => setPanel(null)}
        />
      )}
      {historyOf && (
        <PositionHistoryPanel key={historyOf.id} detachmentId={detachmentId} employeeId={historyOf.id} name={historyOf.name}
          today={data.today} canEdit={canEdit} onClose={() => setHistoryOf(null)} />
      )}
      {promoting && canEdit && (
        <PromoteGuardModal detachmentId={detachmentId} today={data.today} onClose={() => setPromoting(false)} />
      )}
      {drawerRow && (
        <AllowanceMathDrawer row={drawerRow} headcount={data.headcount} tiers={data.tiers} onClose={() => setDrawerId(null)} triggerRef={drawerFocus.triggerRef} />
      )}
      {tool === 'how' && <AllowanceFormulaModal tiers={data.tiers} onClose={() => setTool(null)} />}
      {tool === 'paste' && <BulkPasteModal detachmentId={detachmentId} rows={data.rows} onClose={() => setTool(null)} />}
      {tool === 'copy' && <CopyFromDetachmentMenu targetDetachmentId={detachmentId} rows={data.rows} onClose={() => setTool(null)} />}
    </section>
  )
}
