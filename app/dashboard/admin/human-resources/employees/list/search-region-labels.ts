// Pure: which region label rows sit above an employee row in the ranked search
// view (set by the server on EmployeeRow.search*). Kept out of the client file
// so it is unit-testable without rendering.
import type { EmployeeRow } from './employee-config'

export const EXACT_CODE_LABEL = 'Exact code match'

export function terminalDividerLabel(count: number): string {
  return `Resigned, dismissed, AWOL, back-out or deceased · ${count}`
}

export type RegionLabel = { kind: 'exact' | 'terminal'; text: string }

export function employeeRegionLabels(
  row: Pick<EmployeeRow, 'searchExactLabel' | 'searchTerminalDivider'>,
): RegionLabel[] {
  const out: RegionLabel[] = []
  if (row.searchExactLabel) out.push({ kind: 'exact', text: EXACT_CODE_LABEL })
  if (row.searchTerminalDivider != null) out.push({ kind: 'terminal', text: terminalDividerLabel(row.searchTerminalDivider) })
  return out
}
