import { describe, expect, it } from 'vitest'
import {
  buildHardCopySites, hardCopyGridRows, hardCopyCompiledGridRows, hardCopyCellFor, hardCopyOtherText, hardCopyOthersNote, hardCopyStatus, hardCopySummaryRow, hardCopyTotals, hardCopyDueText, HARD_COPY_CELL_WORDS,
} from './hard-copies-rows'
import { buildBringOriginalLines } from './bring-original'
import { DOC201_FULL_SELECTION, makeDocSelection } from './doc-selection'
import type { CopyStatusRow } from './copy-badges'
import { isCardRow } from '@/app/dashboard/admin/deployment/expiring-files/overview/hard-copy-card'
import { arimoTextWidth, CELL_TEXT_BUDGET_PT } from './pdf/chase-pdf-rows'

// Synthetic people and sites only.
const TODAY = '2026-11-12'
const row = (over: Partial<CopyStatusRow> = {}): CopyStatusRow => ({
  employee_id: 'g1', guard_name: 'Cruz, Alpha', guard_code: 'G1', detachment_id: 'd1', detachment_name: 'Site One', document_type_id: 't1',
  doc_key: 'nbi_clearance', doc_label: 'NBI Clearance', record_id: 'r1', issue_date: null, expiry_date: '2027-03-01', generation: 'gen1', is_expired: false,
  soft_state: 'current', hard_receipt_id: null, hard_received_on: null, hard_received_by: null, hard_received_by_name: null, hard_note: null,
  hard_stale: false, lane: 'current', submission_id: null, lane_state: 'active', possession: 'with_guard', deadline: 'none', due_date: null,
  overdue_days: null, promise_id: null, promise_kind: null, promised_by: null, promise_made_at: null, promise_ledger_id: null, promise_source: null,
  promiser_role: null, promiser_name: null, promise_recorded_by: null, promise_recorded_by_name: null, collected_by_name: null, collected_on: null,
  promise_version_check: null, ...over,
})
const build = (rows: CopyStatusRow[], over: Partial<Parameters<typeof buildHardCopySites>[0]> = {}) =>
  buildHardCopySites({ rows, today: TODAY, selection: DOC201_FULL_SELECTION, ...over })

describe('hardCopyCellFor', () => {
  const line = (over: Partial<CopyStatusRow>) => buildBringOriginalLines([row(over)], TODAY)[0]
  it('is blank when nothing is owed', () => expect(hardCopyCellFor(undefined)).toEqual({}))
  it('owed with no date: just "bring orig." (amber)', () => {
    expect(hardCopyCellFor(line({}))).toEqual({ line1: { text: 'bring orig.', tone: 'amber' } })
  })
  it('a due date set: "due 20 Nov" under it', () => {
    expect(hardCopyCellFor(line({ promised_by: '2026-11-20', deadline: 'due' }))).toEqual({
      line1: { text: 'bring orig.', tone: 'amber' }, line2: { text: 'due 20 Nov', tone: 'amber' },
    })
  })
  it('past the promised day: red "past due" (judged against the page day, not the row)', () => {
    expect(hardCopyCellFor(line({ promised_by: '2026-11-06', deadline: 'due' }))).toEqual({
      line1: { text: 'bring orig.', tone: 'red' }, line2: { text: 'past due', tone: 'red' },
    })
  })
  it('a supervisor holds it: "w/ supervisor" (muted), whatever the promised day', () => {
    expect(hardCopyCellFor(line({ possession: 'with_supervisor', collected_by_name: 'Ana Sup', promised_by: '2026-10-01' }))).toEqual({
      line1: { text: 'bring orig.', tone: 'amber' }, line2: { text: 'w/ supervisor', tone: 'muted' },
    })
  })
  it('every possible line fits a document column (CELL_TEXT_BUDGET_PT at 7pt, bold for red), for every month and a wide-digit day', () => {
    const texts: Array<[string, boolean]> = [
      [HARD_COPY_CELL_WORDS.line1, true], [HARD_COPY_CELL_WORDS.pastDue, true], [HARD_COPY_CELL_WORDS.supervisor, false],
    ]
    for (let m = 1; m <= 12; m++) for (const d of [8, 28, 30]) texts.push([hardCopyDueText(`2027-${String(m).padStart(2, '0')}-${String(d).padStart(2, '0')}`), false])
    for (const [t, bold] of texts) expect(arimoTextWidth(t, bold), t).toBeLessThanOrEqual(CELL_TEXT_BUDGET_PT)
  })
})

describe('a supervisor-held original keeps its hand-over date and lateness', () => {
  const held = (over: Partial<CopyStatusRow> = {}) => row({ possession: 'with_supervisor', collected_by_name: 'Ana Sup', promised_by: '2026-11-28', deadline: 'due', ...over })
  const lineOf = (over: Partial<CopyStatusRow> = {}) => build([held(over)])[0].rows[0].cells.nbi_clearance!

  it('the pack line carries the hand-over date and, judged against the page day, how late it is', () => {
    expect(lineOf()).toMatchObject({ possession: 'with_supervisor', dueDate: '2026-11-28', deadline: 'due', overdueDays: null })
    expect(lineOf({ promised_by: '2026-11-06' })).toMatchObject({ dueDate: '2026-11-06', deadline: 'overdue', overdueDays: 6 })
    expect(lineOf({ promised_by: null, deadline: 'none' })).toMatchObject({ dueDate: null, deadline: 'none' })
  })
  it('the shared bring-original builder still blanks them (the checklists are unchanged)', () => {
    expect(buildBringOriginalLines([held()], TODAY)[0]).toMatchObject({ dueDate: null, deadline: 'none' })
  })
  it('PDF cell: "w/ supervisor" over "due 28 Nov" / "past due"; no date keeps "bring orig." over "w/ supervisor"', () => {
    expect(hardCopyCellFor(lineOf())).toEqual({ line1: { text: 'w/ supervisor', tone: 'muted' }, line2: { text: 'due 28 Nov', tone: 'amber' } })
    expect(hardCopyCellFor(lineOf({ promised_by: '2026-11-06' }))).toEqual({ line1: { text: 'w/ supervisor', tone: 'muted' }, line2: { text: 'past due', tone: 'red' } })
    expect(hardCopyCellFor(lineOf({ promised_by: null, deadline: 'none' }))).toEqual({ line1: { text: 'bring orig.', tone: 'amber' }, line2: { text: 'w/ supervisor', tone: 'muted' } })
  })
  it('Excel status words and the other-documents phrase say it too', () => {
    expect(hardCopyStatus(lineOf())).toBe('With supervisor')
    expect(hardCopyStatus(lineOf({ promised_by: '2026-11-06' }))).toBe('With supervisor, past due')
    const other = (over: Partial<CopyStatusRow>) => build([held({ doc_key: 'tin', doc_label: 'TIN', ...over })])[0].rows[0].others[0]
    expect(hardCopyOtherText(other({}))).toBe('TIN — w/ supervisor, due 28 Nov')
    expect(hardCopyOtherText(other({ promised_by: '2026-11-06' }))).toBe('TIN — w/ supervisor, past due')
    expect(hardCopyOtherText(other({ promised_by: null, deadline: 'none' }))).toBe('TIN — w/ supervisor')
  })
  it('every line of those cells fits a document column (bold when red), for every month and a wide-digit day', () => {
    const dates = ['2026-11-06']
    for (let m = 1; m <= 12; m++) for (const d of [8, 28, 30]) dates.push(`2027-${String(m).padStart(2, '0')}-${String(d).padStart(2, '0')}`)
    for (const d of dates) {
      const cell = hardCopyCellFor(lineOf({ promised_by: d }))
      for (const l of [cell.line1, cell.line2]) expect(arimoTextWidth(l!.text, l!.tone === 'red'), `${d} ${l!.text}`).toBeLessThanOrEqual(CELL_TEXT_BUDGET_PT)
    }
  })
})

describe('hardCopyStatus / hardCopyOthersNote', () => {
  const line = (over: Partial<CopyStatusRow>) => buildBringOriginalLines([row(over)], TODAY)[0]
  it('uses the card column names', () => {
    expect(hardCopyStatus(line({}))).toBe('Hard copy missing')
    expect(hardCopyStatus(line({ promised_by: '2026-11-20' }))).toBe('Due date set')
    expect(hardCopyStatus(line({ promised_by: '2026-11-01' }))).toBe('Past due date')
    expect(hardCopyStatus(line({ possession: 'with_supervisor' }))).toBe('With supervisor')
  })
  it('lists documents without a column on one line', () => {
    const a = line({ doc_key: 'tin', doc_label: 'TIN', promised_by: '2026-11-20' })
    const b = line({ doc_key: 'sss', doc_label: 'SSS', promised_by: '2026-11-01' })
    expect(hardCopyOthersNote([])).toBeNull()
    expect(hardCopyOthersNote([a, b])).toBe('Other documents: TIN — due 20 Nov; SSS — past due')
  })
})

describe('buildHardCopySites', () => {
  const rows = [
    row({ employee_id: 'g1', guard_name: 'Cruz, Alpha', doc_key: 'nbi_clearance', promised_by: '2026-11-20', deadline: 'due' }),
    row({ employee_id: 'g1', guard_name: 'Cruz, Alpha', doc_key: 'drug_test', doc_label: 'Drug Test', promised_by: '2026-11-01', deadline: 'overdue', overdue_days: 11 }),
    row({ employee_id: 'g2', guard_name: 'Abad, Beta', doc_key: 'nbi_clearance', possession: 'with_supervisor', collected_by_name: 'Ana Sup', deadline: 'due', promised_by: '2026-11-18' }),
    row({ employee_id: 'g3', guard_name: 'Dela, Gamma', doc_key: 'tin', doc_label: 'TIN', detachment_id: 'd2', detachment_name: 'Site Two' }),
  ]

  it('one grid cell per guard x document, guards A-Z, the card tiles per site', () => {
    const [one, two] = build(rows)
    expect(one.detachmentName).toBe('Site One')
    expect(one.rows.map((r) => r.name)).toEqual(['Abad, Beta', 'Cruz, Alpha'])
    const cruz = one.rows[1]
    expect(Object.keys(cruz.cells).sort()).toEqual(['drug_test', 'nbi_clearance'])
    expect(cruz.owed).toBe(2)
    // owed 3, due date set 3 (incl. the past-due one AND the supervisor-held one with a hand-over date), past due 1, with supervisor 1.
    expect(one.counts).toEqual({ guards: 2, owed: 3, dueDateSet: 3, pastDue: 1, withSupervisor: 1 })
    expect(two.counts).toEqual({ guards: 1, owed: 1, dueDateSet: 0, pastDue: 0, withSupervisor: 0 })
  })

  it('a document outside the grid has no column: it rides in `others` (and still counts as owed)', () => {
    const gamma = build(rows)[1].rows[0]
    expect(gamma.cells).toEqual({})
    expect(gamma.others.map((l) => l.label)).toEqual(['TIN'])
    expect(gamma.owed).toBe(1)
  })

  it('an original-only guard is listed; a guard whose paper HR already holds is not', () => {
    const out = build([...rows, row({ employee_id: 'g9', guard_name: 'Zed, Omega', hard_receipt_id: 5, possession: 'with_hr' })])
    expect(out.flatMap((s) => s.rows.map((r) => r.name))).not.toContain('Zed, Omega')
    expect(out[0].rows.map((r) => r.name)).toContain('Abad, Beta')
  })

  it('follows the ?types= selection everywhere: excluded documents leave the cells, the tiles and the others', () => {
    const out = build(rows, { selection: makeDocSelection(['nbi_clearance'], false) })
    expect(out).toHaveLength(1)                    // Site Two only owed a non-grid document
    expect(out[0].counts).toEqual({ guards: 2, owed: 2, dueDateSet: 2, pastDue: 0, withSupervisor: 1 })
    expect(out[0].rows.every((r) => Object.keys(r.cells).join() === 'nbi_clearance')).toBe(true)
    expect(build(rows, { selection: makeDocSelection(['nbi_clearance'], true) }).map((s) => s.detachmentName)).toEqual(['Site One', 'Site Two'])
  })

  it('role tag from the employee types; sites most-owed first; empty requested sites kept with zero counts', () => {
    const out = build(rows, { employeeTypes: new Map([['g2', 'supervisor']]), emptySites: [{ id: 'd3', name: 'Site Three' }, { id: 'd1', name: 'Site One' }] })
    expect(out.map((s) => [s.detachmentName, s.counts.owed])).toEqual([['Site One', 3], ['Site Two', 1], ['Site Three', 0]])
    expect(out[0].rows[0].roleTag).toBe('Supervisor')
    expect(out[0].rows[1].roleTag).toBeUndefined()
    expect(out[2].rows).toEqual([])
  })

  it('summary rows use the card columns; totals add them up', () => {
    const sites = build(rows)
    expect(hardCopySummaryRow(sites[0])).toMatchObject({ detachmentName: 'Site One', hardMissing: 3, promised: 3, overdue: 1, withSupervisor: 1, guards: 2 })
    expect(hardCopyTotals(sites)).toEqual({ guards: 3, owed: 4, dueDateSet: 3, pastDue: 1, withSupervisor: 1 })
  })

})

describe('buildHardCopySites - a LESC row with no document record', () => {
  // The LESC projection row takes its expiry from employees and LEFT JOINs the record, so record_id can be null while the card still counts it.
  const lesc = (over: Partial<CopyStatusRow> = {}) => row({ doc_key: 'lesc', doc_label: 'Security License (LESC)', record_id: null, ...over })
  const rows = [
    lesc({ employee_id: 'g1', promised_by: '2026-11-20', deadline: 'due' }),
    lesc({ employee_id: 'g2', guard_name: 'Abad, Beta', promised_by: '2026-11-01', deadline: 'overdue' }),
    row({ employee_id: 'g3', guard_name: 'Dela, Gamma', doc_key: 'nbi_clearance' }),
    lesc({ employee_id: 'g4', guard_name: 'Eve, Delta', detachment_id: 'd2', detachment_name: 'Site Two' }),
  ]

  it('keeps the row: the pack totals equal the card count of the same rows', () => {
    const sites = build(rows)
    expect(hardCopyTotals(sites).owed).toBe(rows.filter(isCardRow).length)
    expect(hardCopyTotals(sites)).toEqual({ guards: 4, owed: 4, dueDateSet: 2, pastDue: 1, withSupervisor: 0 })
    expect(sites[0].rows.map((r) => r.name)).toEqual(['Abad, Beta', 'Cruz, Alpha', 'Dela, Gamma'])
    expect(sites[0].rows[0].cells.lesc).toBeDefined()
  })

  it('a site that owes only a record-less LESC is not an empty site', () => {
    const [site] = build([lesc()])
    expect(site.counts.owed).toBe(1)
    expect(site.rows).toHaveLength(1)
  })

  it('leaves the shared bring-original builder alone (the checklists still skip a row with nothing on file)', () => {
    expect(buildBringOriginalLines([lesc()], TODAY)).toEqual([])
  })
})

describe('hardCopyGridRows', () => {
  it('one cell per selected column in order, "Owed" as the tally, the others note under the row', () => {
    const [site] = buildHardCopySites({
      today: TODAY, selection: DOC201_FULL_SELECTION,
      rows: [
        row({ doc_key: 'nbi_clearance', promised_by: '2026-11-20', deadline: 'due' }),
        row({ doc_key: 'tin', doc_label: 'TIN' }),
      ],
    })
    const [r] = hardCopyGridRows(site, ['drug_test', 'nbi_clearance'])
    expect(r.cells).toEqual([{}, hardCopyCellFor(site.rows[0].cells.nbi_clearance)])
    expect(r).toMatchObject({ name: 'Cruz, Alpha', guardCode: 'G1', tally: '2', note: 'Other documents: TIN' })
    expect('roleTag' in r).toBe(false)
  })
})

describe('hardCopyCompiledGridRows (?layout=list)', () => {
  const [one] = build([
    row({ employee_id: 'g1', guard_name: 'Cruz, Alpha' }),
    row({ employee_id: 'g1', guard_name: 'Cruz, Alpha', doc_key: 'drug_test', doc_label: 'Drug Test' }),
    row({ employee_id: 'g2', guard_name: 'Abad, Beta' }),
  ], { emptySites: [{ id: 'd3', name: 'Site Three' }] })
  const empty = build([], { emptySites: [{ id: 'd3', name: 'Site Three' }] })[0]
  // A guard listed at a second store (the builder never yields one - an employee has one detachment - so the site is hand-built).
  const two = { ...one, detachmentId: 'd2', detachmentName: 'Site Two', rows: [one.rows[1]] }
  const sites = [one, two, empty]
  const keys = ['nbi_clearance', 'drug_test'] as const

  it('is every site\'s rows in the order given (the pack\'s: most owed first) then each site\'s guards A-Z, the name cell "Guard Name - Detachment"; an empty site adds nothing', () => {
    expect(hardCopyCompiledGridRows(sites, keys).map((r) => r.name)).toEqual([
      'Abad, Beta - Site One', 'Cruz, Alpha - Site One', 'Cruz, Alpha - Site Two',
    ])
  })
  it('a guard at two stores is listed once per store', () => {
    const rows = hardCopyCompiledGridRows(sites, keys)
    expect(rows.filter((r) => r.name.startsWith('Cruz, Alpha'))).toHaveLength(2)
    expect(rows.map((r) => r.tally)).toEqual(['1', '2', '2'])
  })
  it('only the name differs from the per-site rows', () => {
    const per = sites.flatMap((s) => hardCopyGridRows(s, keys))
    expect(hardCopyCompiledGridRows(sites, keys).map((r) => ({ ...r, name: '' }))).toEqual(per.map((r) => ({ ...r, name: '' })))
  })
  it('no sites, or only empty ones, = no rows', () => {
    expect(hardCopyCompiledGridRows([], keys)).toEqual([])
    expect(hardCopyCompiledGridRows([empty], keys)).toEqual([])
  })
})
