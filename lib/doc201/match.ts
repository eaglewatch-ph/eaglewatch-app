import { EMPLOYEE_INACTIVE_STATUSES } from '@/lib/employee-statuses'
import { normalizeName, type Doc201ParsedRow } from './types'

export interface Doc201EmployeeLite {
  id: string
  guardCode: string | null
  fullName: string | null
  status: string | null
}

export interface Doc201EmployeeIndexes {
  byCode: Map<string, Doc201EmployeeLite>
  byName: Map<string, Doc201EmployeeLite[]>
}

const TERMINAL = new Set<string>(EMPLOYEE_INACTIVE_STATUSES as readonly string[])

export function buildEmployeeIndexes(employees: Doc201EmployeeLite[]): Doc201EmployeeIndexes {
  const byCode = new Map<string, Doc201EmployeeLite>()
  const byName = new Map<string, Doc201EmployeeLite[]>()
  for (const e of employees) {
    if (e.guardCode && e.guardCode.trim()) byCode.set(e.guardCode.trim(), e)
    const n = normalizeName(e.fullName)
    if (n) {
      const list = byName.get(n)
      if (list) list.push(e)
      else byName.set(n, [e])
    }
  }
  return { byCode, byName }
}

export type Doc201MatchOutcome =
  | { kind: 'matched'; employeeId: string; via: 'code' | 'name' }
  | { kind: 'skipped_terminal'; employeeId: string }
  | { kind: 'unmatched'; reason: 'no_match' | 'ambiguous_name' }

export function matchRow(row: Doc201ParsedRow, idx: Doc201EmployeeIndexes): Doc201MatchOutcome {
  // 1. guard_code first (invariant #16 — never write the code back).
  const code = row.guardCode?.trim()
  if (code) {
    const e = idx.byCode.get(code)
    if (e) return terminalOr(e, 'code')
  }
  // 2. name fallback (only when the normalized name is unique).
  const n = normalizeName(row.name)
  if (n) {
    const list = idx.byName.get(n)
    if (list && list.length === 1) return terminalOr(list[0], 'name')
    if (list && list.length > 1) return { kind: 'unmatched', reason: 'ambiguous_name' }
  }
  return { kind: 'unmatched', reason: 'no_match' }
}

function terminalOr(e: Doc201EmployeeLite, via: 'code' | 'name'): Doc201MatchOutcome {
  if (e.status && TERMINAL.has(e.status)) return { kind: 'skipped_terminal', employeeId: e.id }
  return { kind: 'matched', employeeId: e.id, via }
}
