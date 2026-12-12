import { describe, expect, it } from 'vitest'
import {
  suggestMapping, parseRows, buildImportPreview, validatePlan, validatePlanShape, findPlanConflicts, toRpcRows, suggestClients,
  type Grid, type ClientLite, type GroupLite, type ParsedRow, type PlanRow,
} from '../client-id-import'

const C = (id: string, name: string, n: number | null = null, g: string | null = null): ClientLite =>
  ({ id, name, client_number: n, client_group_id: g })
const R = (rowNumber: number, name: string, clientNumber: number | null, group: string | null = null): ParsedRow =>
  ({ rowNumber, name, clientNumber, group, error: null })
const grid = (headers: string[], rows: Grid['rows'], headerRowIndex = 0): Grid =>
  ({ sheets: ['Sheet1'], sheet: 'Sheet1', headerRowIndex, headers, rows, rowNumbers: rows.map((_, i) => headerRowIndex + 2 + i) })
const preview = (rows: ParsedRow[], clients: ClientLite[], groups: GroupLite[] = [], decisions?: { mapped?: Record<number, string>; include?: Record<number, boolean> }) =>
  buildImportPreview({ rows, ignoredBlank: 0, clients, groups, decisions: { mapped: {}, include: {}, ...decisions } })

describe('suggestMapping', () => {
  it('exact header names', () => expect(suggestMapping(['Client Name', 'Client ID', 'Group'])).toEqual({ name: 0, clientNumber: 1, group: 2 }))
  it('odd casing and punctuation', () => expect(suggestMapping(['CLIENT_NO.', 'company name'])).toEqual({ name: 1, clientNumber: 0, group: null }))
  it('bare id used only when no client* header', () => {
    expect(suggestMapping(['ID', 'Name'])).toEqual({ name: 1, clientNumber: 0, group: null })
    expect(suggestMapping(['ID', 'Client No', 'Name'])).toMatchObject({ clientNumber: 1 })
  })
  it('two columns matching the same best candidate are left unmapped', () => expect(suggestMapping(['Client ID', 'Client-ID', 'Name']).clientNumber).toBeNull())
  it('a higher-ranked candidate wins over a lower one', () => expect(suggestMapping(['Customer ID', 'Client ID', 'Name']).clientNumber).toBe(1))
  it('a tie never falls through to a bare ID column', () => expect(suggestMapping(['ID', 'Client ID', 'Client-ID', 'Name']).clientNumber).toBeNull())
  it('bare id/code/no match the whole header only (spec 5.2)', () => {
    expect(suggestMapping(['Name', 'Phone']).clientNumber).toBeNull()
    expect(suggestMapping(['Name', 'Postal Code']).clientNumber).toBeNull()
    expect(suggestMapping(['Name', 'Valid', 'Paid']).clientNumber).toBeNull()
    expect(suggestMapping(['Name', 'ID']).clientNumber).toBe(1)
    expect(suggestMapping(['Name', 'Code']).clientNumber).toBe(1)
  })
  it('a real name header beats a substring hit like Group Name / Parent Company', () => {
    expect(suggestMapping(['Group Name', 'Client Name', 'Client ID'])).toEqual({ name: 1, clientNumber: 2, group: 0 })
    expect(suggestMapping(['Parent Company', 'Name', 'Client ID'])).toEqual({ name: 1, clientNumber: 2, group: 0 })
  })
  it('the column picked as group is never also picked as name', () => {
    expect(suggestMapping(['Group Name', 'Client ID'])).toEqual({ name: null, clientNumber: 1, group: 0 })
  })
})

describe('parseRows', () => {
  const m = { name: 0, clientNumber: 1, group: 2 }
  it('cell rules', () => {
    const { rows, ignoredBlank } = parseRows(grid(['n', 'id', 'g'], [
      ['Alveo Land Corp.', 131, ' Ayala  Properties '], ['Omega', '0053', null], ['Bad', '53.5', null],
      ['', 7, null], ['Formula Co', { formulaWithoutValue: true }, null], ['Group Only', null, 'North'],
    ], 2), m)
    expect(ignoredBlank).toBe(1)
    expect(rows.map((r) => [r.rowNumber, r.name, r.clientNumber, r.group, r.error])).toEqual([
      [4, 'Alveo Land Corp.', 131, 'Ayala Properties', null],
      [5, 'Omega', 53, null, null],
      [6, 'Bad', null, null, 'Client ID not a whole number > 0'],
      [8, 'Formula Co', null, null, 'formula not calculated - open and re-save the file in Excel'],
      [9, 'Group Only', null, 'North', null],
    ])
  })
})

it('a name cell holding an uncalculated formula is an error row, not a blank (spec 3.4)', () => {
  const { rows, ignoredBlank } = parseRows(
    grid(['n', 'id', 'g'], [[{ formulaWithoutValue: true }, 5, 'North'], ['', 6, null]]), { name: 0, clientNumber: 1, group: 2 })
  expect(ignoredBlank).toBe(1)
  expect(rows).toHaveLength(1)
  expect(rows[0]).toMatchObject({ rowNumber: 2, error: 'formula not calculated - open and re-save the file in Excel', clientNumber: null, group: null })
})

it('parseRows carries the detected header row (0-based) so the preview can show it (spec 5.1)', () => {
  const g = grid(['n', 'id', 'g'], [['Omega', 53, null]], 4)
  expect(parseRows(g, { name: 0, clientNumber: 1, group: 2 }).headerRowIndex).toBe(4)
})

it('a group name over 120 characters is a row error; the rest of the batch still imports', () => {
  const { rows } = parseRows(grid(['n', 'id', 'g'], [['Omega', 53, 'x'.repeat(121)], ['Alveo', 131, 'North']]), { name: 0, clientNumber: 1, group: 2 })
  expect(rows.map((r) => r.error)).toEqual(['Group name longer than 120 characters', null])
  const p = buildImportPreview({ rows, ignoredBlank: 0, clients: [C('o', 'Omega'), C('a', 'Alveo')], groups: [] })
  expect(p.rows.map((r) => r.status)).toEqual(['error', 'update'])
  expect(p.plan).toHaveLength(1)
})

describe('buildImportPreview', () => {
  const clients = [C('a', 'Alveo Land Corporation'), C('o', 'Omega Healthcare', 53), C('t', 'Third Co', 7, 'g1')]
  const groups = [{ id: 'g1', name: 'Ayala Properties' }]

  it('matches across case and punctuation (Review Focus 2)', () => {
    const p = preview([R(2, 'ALVEO LAND CORP', 131)], clients)
    expect(p.rows[0]).toMatchObject({ status: 'update', clientId: 'a', newNumber: 131, included: true, overwrite: false })
    expect(p.plan).toEqual([{ clientId: 'a', expectNumber: null, expectGroupId: null, newNumber: 131, group: null }])
  })
  it('re-run idempotence (Review Focus 1)', () => {
    const p = preview([R(2, 'Omega Healthcare', 53), R(3, 'Third Co', 7, 'ayala properties')], clients, groups)
    expect(p.rows.map((r) => r.status)).toEqual(['up-to-date', 'up-to-date'])
    expect(p.plan).toEqual([])
  })
  it('an overwrite is shown but unticked by default; ticking includes it', () => {
    const p = preview([R(2, 'Omega Healthcare', 54)], clients)
    expect(p.rows[0]).toMatchObject({ status: 'update', overwrite: true, included: false })
    expect(p.plan).toEqual([])
    expect(p.counts.skipped).toBe(1)
    const p2 = preview([R(2, 'Omega Healthcare', 54)], clients, [], { include: { 2: true } })
    expect(p2.plan).toHaveLength(1)
  })
  it('existing vs new group targets stay distinct', () => {
    const p = preview([R(2, 'Alveo Land Corp.', null, 'AYALA PROPERTIES'), R(3, 'Omega Healthcare', null, 'North')], clients, groups)
    expect(p.plan.map((x) => x.group)).toEqual([{ kind: 'existing', id: 'g1', name: 'Ayala Properties' }, { kind: 'new', name: 'North' }])
    expect(p.newGroups).toEqual([{ name: 'North', companies: 1 }])
  })
  it('unmatched rows get suggestions; a manual map moves them into update', () => {
    // 'Alveo Land' would MATCH (normalizeClientName drops 'Corporation'); 'Holdings' is kept, so this one does not.
    const p = preview([R(2, 'Alveo Land Holdings', 131)], clients)
    expect(p.rows[0].status).toBe('unmatched')
    expect(p.rows[0].suggestions[0]).toMatchObject({ clientId: 'a' })
    const p2 = preview([R(2, 'Alveo Land Holdings', 131)], clients, [], { mapped: { 2: 'a' } })
    expect(p2.rows[0]).toMatchObject({ status: 'update', clientId: 'a' })
  })
  it('ABC Co vs ABC is ambiguous, never auto-matched', () => {
    const p = preview([R(2, 'ABC', 9)], [C('x', 'ABC Co'), C('y', 'ABC')])
    expect(p.rows[0].status).toBe('ambiguous')
    expect(p.plan).toEqual([])
  })
  it('(a) duplicate Client ID inside the file holds back every row sharing it', () => {
    const p = preview([R(2, 'Alveo Land Corp.', 99), R(3, 'Third Co', 99)], clients)
    expect(p.rows.map((r) => r.status)).toEqual(['conflict', 'conflict'])
  })
  it('(b) an ID held by a company this import does not move away conflicts, naming the holder', () => {
    const p = preview([R(2, 'Alveo Land Corp.', 53)], clients)
    expect(p.rows[0]).toMatchObject({ status: 'conflict' })
    expect(p.rows[0].reason).toContain('Omega Healthcare')
  })
  it('(b) a group-only row does not release its number', () => {
    const p = preview([R(2, 'Alveo Land Corp.', 53), R(3, 'Omega Healthcare', null, 'North')], clients)
    expect(p.rows[0].status).toBe('conflict')
    expect(p.rows[1].status).toBe('update')
  })
  it('(c) the same company twice with different values holds both; identical twice merges', () => {
    expect(preview([R(2, 'Alveo Land Corp.', 1), R(3, 'alveo land corporation', 2)], clients).rows.map((r) => r.status)).toEqual(['conflict', 'conflict'])
    const merged = preview([R(2, 'Alveo Land Corp.', 1), R(3, 'alveo land corporation', 1)], clients)
    expect(merged.rows.map((r) => r.status)).toEqual(['update', 'merged'])
    expect(merged.plan).toHaveLength(1)
  })
  it('swap passes; swap with one partner deselected cascades into a conflict', () => {
    const cs = [C('p', 'Pa', 5), C('q', 'Qa', 6)]
    const rows = [R(2, 'Pa', 6), R(3, 'Qa', 5)]
    expect(preview(rows, cs, [], { include: { 2: true, 3: true } }).plan).toHaveLength(2)
    const p = preview(rows, cs, [], { include: { 2: true, 3: false } })
    expect(p.rows.find((r) => r.rowNumber === 2)?.status).toBe('conflict')
    expect(p.plan).toEqual([])
  })
  it('chain A->B->C passes; breaking the tail cascades', () => {
    const cs = [C('p', 'Pa', 1), C('q', 'Qa', 2), C('r', 'Ra', 3)]
    const rows = [R(2, 'Pa', 2), R(3, 'Qa', 3), R(4, 'Ra', 4)]
    const all = { 2: true, 3: true, 4: true }
    expect(preview(rows, cs, [], { include: all }).plan).toHaveLength(3)
    expect(preview(rows, cs, [], { include: { ...all, 4: false } }).plan).toEqual([])
  })
  it('a manual mapping into an occupied number conflicts', () => {
    const p = preview([R(2, 'Nobody Inc', 53)], clients, [], { mapped: { 2: 'a' } })
    expect(p.rows[0].status).toBe('conflict')
  })
  it('nulls never count as duplicates', () => {
    const many = Array.from({ length: 20 }, (_, i) => C(`c${i}`, `Site ${i}`))  // not 'Co N': normalizeClientName drops 'co'
    const p = preview(many.slice(0, 5).map((c, i) => R(i + 2, c.name, null, 'North')), many)
    expect(p.plan).toHaveLength(5)
  })
  it('a file name that normalises to nothing never matches a client that also normalises to nothing', () => {
    const odd = [C('x', 'Company'), C('y', 'Inc.'), C('z', 'Omega Healthcare')]
    const p = preview([R(2, '---', 5), R(3, 'Co', 6), R(4, 'Ltd', 7)], odd)
    expect(p.rows.map((r) => r.status)).toEqual(['unmatched', 'unmatched', 'unmatched'])
    expect(p.rows.map((r) => r.suggestions)).toEqual([[], [], []])
    expect(p.plan).toEqual([])
  })
  it('a client whose own name normalises to nothing is not matchable by name, but can be mapped by hand', () => {
    expect(preview([R(2, 'Inc.', 5)], [C('y', 'Inc.')]).rows[0].status).toBe('unmatched')
    expect(preview([R(2, 'Inc.', 5)], [C('y', 'Inc.')], [], { mapped: { 2: 'y' } }).rows[0]).toMatchObject({ status: 'update', clientId: 'y' })
  })
  it('extra inner and trailing spaces in the company name still match', () => {
    const { rows } = parseRows(grid(['n', 'id'], [['  Alveo   Land  Corporation ', 131]]), { name: 0, clientNumber: 1, group: null })
    expect(preview(rows, clients).rows[0]).toMatchObject({ status: 'update', clientId: 'a' })
  })
  it('error rows are held back and counted', () => {
    const p = buildImportPreview({ rows: [{ ...R(2, 'Omega Healthcare', null), error: 'Client ID not a whole number > 0' }], ignoredBlank: 3, clients, groups: [] })
    expect(p.counts).toMatchObject({ error: 1, ignoredBlank: 3 })
  })
})

describe('validatePlan (commit-time recheck)', () => {
  const clients = [C('a', 'A', 1), C('b', 'B', 2)]
  it('stale expected values', () => expect(validatePlan([{ clientId: 'a', expectNumber: 9, expectGroupId: null, newNumber: 3, group: null }], clients, [])).toEqual({ ok: false, kind: 'stale' }))
  it('stale existing group name', () => expect(validatePlan([{ clientId: 'a', expectNumber: 1, expectGroupId: null, newNumber: null, group: { kind: 'existing', id: 'g', name: 'Old' } }], clients, [{ id: 'g', name: 'New' }])).toEqual({ ok: false, kind: 'stale' }))
  it('proposed new group that now exists is stale', () => expect(validatePlan([{ clientId: 'a', expectNumber: 1, expectGroupId: null, newNumber: null, group: { kind: 'new', name: 'north' } }], clients, [{ id: 'g', name: 'North' }])).toEqual({ ok: false, kind: 'stale' }))
  it('final-state conflict', () => expect(validatePlan([{ clientId: 'a', expectNumber: 1, expectGroupId: null, newNumber: 2, group: null }], clients, [])).toEqual({ ok: false, kind: 'conflict' }))
  it('valid swap', () => expect(validatePlan([
    { clientId: 'a', expectNumber: 1, expectGroupId: null, newNumber: 2, group: null },
    { clientId: 'b', expectNumber: 2, expectGroupId: null, newNumber: 1, group: null }], clients, [])).toEqual({ ok: true }))
  it('duplicate clientId is a shape failure', () => {
    const row: PlanRow = { clientId: 'a', expectNumber: 1, expectGroupId: null, newNumber: 3, group: null }
    expect(validatePlan([row, row], clients, [])).toEqual({ ok: false, kind: 'shape' })
  })
  it('findPlanConflicts names the reason per company', () =>
    expect(findPlanConflicts([{ clientId: 'a', expectNumber: 1, expectGroupId: null, newNumber: 2, group: null }], clients).get('a')).toContain('B'))
})

describe('validatePlanShape', () => {
  const ok: PlanRow = { clientId: 'c2c2c2c2-0000-4000-8000-000000000001', expectNumber: null, expectGroupId: null, newNumber: 5, group: null }
  it('the same uuid in two cases is a duplicate; ids are lower-cased', () => {
    const id = 'c2c2c2c2-0000-4000-8000-00000000000a'
    expect(validatePlanShape({ rows: [{ ...ok, clientId: id }, { ...ok, clientId: id.toUpperCase() }] })).toEqual({ ok: false })
    const up = { ...ok, clientId: id.toUpperCase(), expectGroupId: 'C2C2C2C2-0000-4000-8000-0000000000AB' }
    expect(validatePlanShape({ rows: [up] })).toEqual({
      ok: true, plan: [{ ...ok, clientId: id, expectGroupId: 'c2c2c2c2-0000-4000-8000-0000000000ab' }],
    })
  })
  it('accepts a good plan', () => expect(validatePlanShape({ rows: [ok] })).toEqual({ ok: true, plan: [ok] }))
  it.each([
    [{ rows: [] }], [{ rows: [{ ...ok, newNumber: 0 }] }], [{ rows: [{ ...ok, newNumber: null }] }],
    [{ rows: [ok, ok] }], [{ rows: [{ ...ok, clientId: 'x' }] }], [{ rows: [{ ...ok, group: { kind: 'new', name: ' ' } }] }],
    [{ rows: Array.from({ length: 1001 }, (_, i) => ({ ...ok, clientId: `c2c2c2c2-0000-4000-8000-${String(i).padStart(12, '0')}` })) }],
    [null], ['x'],
  ])('rejects %#', (input) => expect(validatePlanShape(input)).toEqual({ ok: false }))
})

describe('toRpcRows', () => {
  it('maps to the RPC key names and passes group targets through', () => {
    const plan: PlanRow[] = [
      { clientId: 'c1', expectNumber: 4, expectGroupId: 'g0', newNumber: 5, group: { kind: 'existing', id: 'g1', name: 'North' } },
      { clientId: 'c2', expectNumber: null, expectGroupId: null, newNumber: null, group: { kind: 'new', name: 'South' } },
    ]
    expect(toRpcRows(plan)).toEqual([
      { client_id: 'c1', expect_number: 4, expect_group_id: 'g0', new_number: 5, group: { kind: 'existing', id: 'g1', name: 'North' } },
      { client_id: 'c2', expect_number: null, expect_group_id: null, new_number: null, group: { kind: 'new', name: 'South' } },
    ])
  })
})

describe('suggestClients', () => {
  it('uses precomputed normalised names when given and returns nothing for an empty name', () => {
    const cs = [C('a', 'Alveo Land Holdings')]
    expect(suggestClients('Alveo Land Holding', cs)[0]).toMatchObject({ clientId: 'a' })
    expect(suggestClients('Inc.', cs)).toEqual([])
  })
})
