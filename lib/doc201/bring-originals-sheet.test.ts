import { describe, expect, it } from 'vitest'
import { buildBringOriginalLines } from './bring-original'
import { buildBringSheets, bringDetail } from './bring-originals-sheet'
import type { CopyStatusRow } from './copy-badges'

const row = (over: Partial<CopyStatusRow> = {}): CopyStatusRow => ({
  employee_id: 'g1', guard_name: 'Juan Cruz', guard_code: 'G1', detachment_id: 'd1', detachment_name: 'Det One', document_type_id: 't1', doc_key: 'nbi_clearance', doc_label: 'NBI',
  record_id: 'r1', issue_date: null, expiry_date: '2027-03-01', generation: 'g', is_expired: false, soft_state: 'current', hard_receipt_id: null, hard_received_on: null,
  hard_received_by: null, hard_received_by_name: null, hard_note: null, hard_stale: false, lane: 'current', submission_id: null, lane_state: 'active', possession: 'with_guard',
  deadline: 'none', due_date: null, overdue_days: null, promise_id: null, promise_kind: null, promised_by: null, promise_made_at: null, promise_ledger_id: null,
  promise_source: null, promiser_role: null, promiser_name: null, promise_recorded_by: null, promise_recorded_by_name: null, collected_by_name: null, collected_on: null,
  promise_version_check: null, ...over,
})
const lines = (rs: CopyStatusRow[]) => buildBringOriginalLines(rs, '2026-11-09')

describe('buildBringSheets role tag', () => {
  it('tags a supervisor / SA / office person and leaves guards and unknown types untagged', () => {
    const withType = (employee_id: string, guard_name: string, employeeType: string | null) => {
      const [l] = lines([row({ employee_id, guard_name })])
      return { ...l, employeeType }
    }
    const [sheet] = buildBringSheets([
      withType('g1', 'Gil', 'guard'), withType('g2', 'Sam', 'supervisor'), withType('g3', 'Ada', 'sa'), withType('g4', 'Olga', 'office'), withType('g5', 'Uma', null),
    ])
    expect(Object.fromEntries(sheet.guards.map((g) => [g.name, g.roleTag ?? null]))).toEqual({
      Gil: null, Sam: 'Supervisor', Ada: 'SA', Olga: 'Office', Uma: null,
    })
  })
})

describe('buildBringSheets', () => {
  it('groups by detachment then guard, with counts (documents, overdue, no date promised)', () => {
    const sheets = buildBringSheets(lines([
      row(), row({ doc_key: 'drug_test', promised_by: '2026-11-05', promiser_role: 'guard', promiser_name: 'Juan Cruz' }),
      row({ employee_id: 'g2', guard_name: 'Ana Abad', detachment_id: 'd2', detachment_name: 'Alpha Site', promised_by: '2026-11-12' }),
    ]))
    expect(sheets.map((s) => s.detachmentName)).toEqual(['Alpha Site', 'Det One'])
    expect(sheets[1].counts).toEqual({ guards: 1, documents: 2, overdue: 1, unpromised: 1 })
    expect(sheets[1].guards[0].items.map((i) => i.detail)).toEqual(['due Nov 5, 4d late (by Juan Cruz)', 'no due date'])
  })
  it('says who promised (role fallback) and who holds a collected original', () => {
    const [promised] = lines([row({ promised_by: '2026-11-12', promiser_role: 'supervisor', promiser_name: null })])
    expect(bringDetail(promised)).toBe('due Nov 12 (by a supervisor)')
    const [held] = lines([row({ possession: 'with_supervisor', collected_by_name: 'Ana Sup', collected_on: '2026-11-08' })])
    expect(bringDetail(held)).toBe('with Ana Sup since Nov 8, deliver to HR')
  })
  it('flags paper that belongs to a pending renewal', () => {
    const [p] = lines([row({ lane: 'pending', submission_id: 's1', record_id: null })])
    expect(bringDetail(p)).toBe('no due date (renewal pending)')
  })
  it('is empty when nothing is outstanding', () => expect(buildBringSheets([])).toEqual([]))
})
