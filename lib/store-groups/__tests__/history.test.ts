import { describe, it, expect } from 'vitest'
import { describeLogRow, groupHistoryRuns, type GroupLogRow } from '../history'

const names: Record<string, string> = { d1: 'PS Delta', d2: 'PS Golf' }
const branch = (id: string | null) => (id ? names[id] ?? 'a removed branch' : 'first branch')
const row = (o: Partial<GroupLogRow>): GroupLogRow => ({ id: 1, run_id: 'r1', kind: 'branch', detachment_id: null, old_detachment_id: null,
  old_group: null, new_group: null, old_name: null, new_name: null, trigger_source: 'rpc:move', actor: 'u1',
  created_at: '2026-10-05T02:30:00Z', ...o })

describe('describeLogRow', () => {
  it('a name move with no old name never prints "null"', () => {
    const line = describeLogRow(row({ kind: 'name', old_group: 8, new_group: 3, old_name: null, new_name: 'Cebu' }), branch)
    expect(line).toBe('Name “—” moved Group 8 → Group 3')
    expect(line).not.toContain('null')
  })
  it('branches, names, relievers in plain words', () => {
    expect(describeLogRow(row({ kind: 'branch', detachment_id: 'd1', old_group: 5, new_group: 2 }), branch)).toBe('PS Delta: Group 5 → Group 2')
    expect(describeLogRow(row({ kind: 'branch', detachment_id: 'd1', old_group: 5, new_group: null }), branch)).toBe('PS Delta: Group 5 → Ungrouped')
    expect(describeLogRow(row({ kind: 'terminated_cleared', detachment_id: 'd1', old_group: 4 }), branch)).toBe('PS Delta: left Group 4 (terminated)')
    expect(describeLogRow(row({ kind: 'name', old_group: 8, new_group: 3, old_name: 'Cebu', new_name: 'Cebu' }), branch)).toBe('Name “Cebu” moved Group 8 → Group 3')
    expect(describeLogRow(row({ kind: 'name', old_group: 1, new_group: 1, old_name: 'Iloilo', new_name: 'Iloilo City' }), branch)).toBe('Group 1 renamed “Iloilo” → “Iloilo City”')
    expect(describeLogRow(row({ kind: 'name', old_group: 1, new_group: 1, old_name: 'Iloilo', new_name: null }), branch)).toBe('Group 1 name “Iloilo” cleared')
    expect(describeLogRow(row({ kind: 'name_dropped', old_group: 20, old_name: 'Ghost' }), branch)).toBe('Name “Ghost” dropped (Group 20 no longer exists)')
    expect(describeLogRow(row({ kind: 'reliever', detachment_id: 'd2', old_detachment_id: null, old_group: 4, new_group: 4 }), branch)).toBe('Group 4 reliever: first branch → PS Golf')
    expect(describeLogRow(row({ kind: 'reliever', detachment_id: 'd2', old_detachment_id: 'd2', old_group: 8, new_group: 3 }), branch)).toBe('Reliever PS Golf moved Group 8 → Group 3')
    expect(describeLogRow(row({ kind: 'reliever_dropped', old_detachment_id: 'd2', old_group: 4 }), branch)).toBe('Reliever PS Golf dropped from Group 4')
  })
})

describe('groupHistoryRuns', () => {
  it('one entry per run, newest first, Manila time, friendly source + actor', () => {
    const runs = groupHistoryRuns([
      row({ id: 1, run_id: 'a', trigger_source: 'activation', actor: null, detachment_id: 'd1', old_group: 5, new_group: 2, created_at: '2026-10-05T02:30:00Z' }),
      row({ id: 3, run_id: 'b', trigger_source: 'rpc:rename', kind: 'name', old_group: 1, new_group: 1, old_name: 'A', new_name: 'B', created_at: '2026-10-06T01:00:00Z' }),
      row({ id: 2, run_id: 'a', trigger_source: 'activation', actor: null, kind: 'name', old_group: 8, new_group: 3, old_name: 'Cebu', new_name: 'Cebu', created_at: '2026-10-05T02:30:00Z' }),
    ], branch, (id) => (id === 'u1' ? 'Ian' : 'System'))
    expect(runs.map((r) => [r.runId, r.source, r.actor, r.lines.length])).toEqual([['b', 'Rename', 'Ian', 1], ['a', 'Switched on', 'System', 2]])
    expect(runs[1].at).toMatch(/Oct 5, 2026/)   // 02:30Z = 10:30 AM PHT, same day
  })
})
