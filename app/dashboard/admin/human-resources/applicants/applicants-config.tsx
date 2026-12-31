'use client'

// app/dashboard/admin/human-resources/applicants/applicants-config.tsx
//
// The words and the queue-shell configuration of HR's Applicants page: one section per status, in the order of STAGE_KEYS.
// The shell's own status machine is not used (every change goes through the applicant's file), so nothing is selectable
// and there are no transitions.

import type { ReactNode } from 'react'
import type { ColumnDef, MobileFieldsConfig, QueuePageConfig, SectionPayload, StatusTaxonomyEntry } from '@/components/admin/queue-page/types'
import type { StatusTone as QueueTone } from '@/components/admin/queue-page/tokens'
import { PhtDate } from '@/components/datetime/PhtDate'
import { PhtTime } from '@/components/datetime/PhtTime'
import { Button } from '@/components/ui/button'
import { StatusChip, type StatusTone } from '@/components/ui/status-chip'
import { COPY, formatLineNumber } from '@/lib/applicants/copy'
import type { DayRow, OpenRow } from '@/lib/applicants/load'
import { STAGE_KEYS, STAGE_LABELS, type LackingKey, type LineState, type Recommendation, type StageKey } from '@/lib/applicants/types'
import { TAP_MD } from '@/lib/ui/tap-target'

export type ApplicantsView = 'today' | 'date' | 'open'

export const APPLICANTS_PATH = '/dashboard/admin/human-resources/applicants'

export const POSITION_LABELS = COPY.en.positions

export const LACKING_LABELS: Record<LackingKey, string> = {
  security_license: 'Security license',
  nbi_clearance: 'NBI clearance',
  police_clearance: 'Police clearance',
  barangay_clearance: 'Barangay clearance',
  drug_test: 'Drug test',
  neuro_psych: 'Neuro-psych test',
  medical_cert: 'Medical certificate',
  chest_xray: 'Chest X-ray',
  training_sbr: 'Training certificate (SBR)',
}

export const RECOMMENDATION_LABELS: Record<Recommendation, string> = {
  pass: 'Pass',
  complete_requirements: 'Complete requirements first',
  further_evaluation: 'Needs another evaluation',
  fail: 'Fail',
}

export const STAGE_CHIP_TONE: Record<StageKey, StatusTone> = {
  new: 'info',
  requirement_completion: 'warning',
  returned: 'warning',
  passed: 'success',
  endorsed: 'success',
  failed: 'danger',
  backout: 'neutral',
}

export function lineLabel(line: LineState, table: number | null): string {
  switch (line) {
    case 'waiting':
      return 'In line'
    case 'called':
      return `Table ${table}`
    case 'with_interviewer':
      return `Table ${table}, with interviewer`
    case 'not_here':
      return 'Not here'
    case 'done':
      return 'Done'
    case 'left':
      return 'Left'
  }
}

export const lackingText = (lacking: LackingKey[]) => lacking.map((k) => LACKING_LABELS[k]).join(', ')

const SECTION_TONE: Record<StageKey, QueueTone> = {
  new: 'info',
  requirement_completion: 'pending',
  returned: 'needs_review',
  passed: 'approved',
  endorsed: 'deployed',
  failed: 'flagged',
  backout: 'cancelled',
}

export const STAGE_SECTIONS: StatusTaxonomyEntry[] = STAGE_KEYS.map((id) => ({
  id,
  label: STAGE_LABELS[id],
  tone: SECTION_TONE[id],
  definition: STAGE_LABELS[id],
  selectable: false,
}))

/** One section per status that has someone in it. */
export function stageSections(rows: DayRow[], stageOf: (row: DayRow) => StageKey): SectionPayload<DayRow>[] {
  return STAGE_SECTIONS.map((taxonomy) => {
    const mine = rows.filter((r) => stageOf(r) === taxonomy.id)
    return { taxonomy, rows: mine, totalRows: mine.length, page: 1, perPage: Math.max(mine.length, 1), prevHref: null, nextHref: null }
  }).filter((s) => s.rows.length > 0)
}

export type ShellParts<TRow> = Pick<
  QueuePageConfig<TRow>,
  'title' | 'subtitle' | 'statusTaxonomy' | 'columns' | 'mobileFields' | 'preSectionsSlot' | 'filterConfig' | 'storageKey'
>

export function shellConfig<TRow>(parts: ShellParts<TRow>): QueuePageConfig<TRow> {
  return {
    titleAs: 'h2',
    allowedTransitions: {},
    transitionsRequiringReason: new Set(),
    transitionsWithOptionalReason: new Set(),
    onTransition: async () => ({ ok: false, error: 'Open the applicant to change the status.' }),
    ...parts,
  }
}

export type DayListOptions = {
  myTable: number | null
  canCall: boolean
  busy: boolean
  /** A past day: the status at 11:55 PM decides the section, and a later one shows beside it. */
  past: boolean
  onCall: (row: DayRow) => void
  onOpen: (applicantId: string) => void
}

function marks(row: DayRow): ReactNode {
  if (!row.cameBack && !row.secondInterview) return null
  return (
    <span className="flex flex-wrap gap-1">
      {row.cameBack && <StatusChip tone="neutral">came back</StatusChip>}
      {row.secondInterview && <StatusChip tone="warning" icon="attention">second interview</StatusChip>}
    </span>
  )
}

const nowNote = (row: DayRow, past: boolean) =>
  past && row.stageAtClose && row.stageAtClose !== row.stage ? (
    <span className="text-xs text-muted-foreground">now: {STAGE_LABELS[row.stage]}</span>
  ) : null

function rowActions(row: DayRow, o: DayListOptions): ReactNode {
  // From the line, or "call again" at the table already called to (the database allows nothing else).
  const again = row.line === 'called' && row.table === o.myTable
  const callable = o.canCall && (row.line === 'waiting' || row.line === 'not_here' || again)
  return (
    <span className="flex flex-wrap justify-end gap-2">
      {callable && (
        <Button type="button" variant="outline" size="sm" className={TAP_MD} disabled={o.busy} onClick={() => o.onCall(row)}
          aria-label={`${again ? 'Call again' : 'Call'} number ${formatLineNumber(row.number)}`}>
          {again ? 'Call again' : 'Call'}
        </Button>
      )}
      <Button type="button" variant="outline" size="sm" className={TAP_MD} onClick={() => o.onOpen(row.applicantId)}
        aria-label={`Open number ${formatLineNumber(row.number)}`}>
        Open
      </Button>
    </span>
  )
}

export function dayColumns(o: DayListOptions): ColumnDef<DayRow>[] {
  return [
    { id: 'number', label: 'Number', render: (r) => <span className="font-semibold tabular-nums">{formatLineNumber(r.number)}</span> },
    {
      id: 'name',
      label: 'Name',
      render: (r) => (
        <span className="flex flex-col gap-1 break-words">
          <span>{r.name}</span>
          {marks(r)}
          {nowNote(r, o.past)}
        </span>
      ),
    },
    { id: 'position', label: 'Position', render: (r) => POSITION_LABELS[r.position] },
    { id: 'line', label: 'Line', render: (r) => lineLabel(r.line, r.table) },
    { id: 'signed_up', label: 'Signed up', render: (r) => <PhtTime value={r.signedUpAt} /> },
    { id: 'actions', label: '', className: 'text-right', render: (r) => rowActions(r, o) },
  ]
}

export function dayMobileFields(o: DayListOptions): MobileFieldsConfig<DayRow> {
  return {
    primary: (r) => `${formatLineNumber(r.number)} · ${r.name}`,
    secondary: (r) => POSITION_LABELS[r.position],
    body: (r) => (
      <span className="flex flex-col gap-1 text-sm">
        <span>
          {lineLabel(r.line, r.table)} · signed up <PhtTime value={r.signedUpAt} />
        </span>
        {marks(r)}
        {nowNote(r, o.past)}
      </span>
    ),
    footer: (r) => rowActions(r, o),
  }
}

const lastVisit = (row: OpenRow) => (row.lastVisitDate ? <PhtDate ymd={row.lastVisitDate} /> : <span>No visit yet</span>)

function openButton(row: OpenRow, onOpen: (id: string) => void): ReactNode {
  return (
    <Button type="button" variant="outline" size="sm" className={TAP_MD} onClick={() => onOpen(row.id)} aria-label={`Open ${row.name}`}>
      Open
    </Button>
  )
}

const stageCell = (row: OpenRow) => (
  <span className="flex flex-col items-start gap-1">
    <StatusChip tone={STAGE_CHIP_TONE[row.stage]}>{STAGE_LABELS[row.stage]}</StatusChip>
    {row.lacking.length > 0 && <span className="text-xs text-muted-foreground">Missing: {lackingText(row.lacking)}</span>}
  </span>
)

export function openColumns(onOpen: (id: string) => void): ColumnDef<OpenRow>[] {
  return [
    { id: 'name', label: 'Name', render: (r) => <span className="break-words">{r.name}</span> },
    { id: 'position', label: 'Position', render: (r) => POSITION_LABELS[r.position] },
    { id: 'stage', label: 'Status', render: stageCell },
    { id: 'last_visit', label: 'Last visit', render: lastVisit },
    { id: 'actions', label: '', className: 'text-right', render: (r) => openButton(r, onOpen) },
  ]
}

export function openMobileFields(onOpen: (id: string) => void): MobileFieldsConfig<OpenRow> {
  return {
    primary: (r) => r.name,
    secondary: (r) => POSITION_LABELS[r.position],
    body: (r) => (
      <span className="flex flex-col gap-1 text-sm">
        {stageCell(r)}
        <span>Last visit: {lastVisit(r)}</span>
      </span>
    ),
    footer: (r) => openButton(r, onOpen),
  }
}
