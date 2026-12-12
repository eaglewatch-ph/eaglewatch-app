import type { Doc201EmployeeIndexes, Doc201EmployeeLite, Doc201MatchOutcome } from './match'
import {
  normalizeName,
  type Doc201ParsedRow,
  type Doc201SharedCodeGroup,
  type Doc201SharedCodeRowOutcome,
  type Doc201SharedCodes,
} from './types'

/** HR's export reuses old guard codes: one code can sit on a resigned person's
 *  row AND an on-duty guard's row. Matching is by code and the LAST row per guard
 *  wins (dedupeMatchedByEmployee; `keptRowByEmployee` is its outcome), so if the wrong person's row comes last an
 *  active guard silently gets that person's dates. This only REPORTS it — the
 *  matching and the winner are untouched (invariant #16).
 *
 *  `outcomes[i]` is `matchRow(rows[i])`. A code carried by several rows with the
 *  SAME name is harmless and is only counted (`identicalRepeats`, extra rows).
 *
 *  A code the app KNOWS resolves every row to the same guard, so the group has one
 *  outcome (the last row wins). A code NO guard has falls back to a name match row
 *  by row (matchRow), so those rows resolve independently and the group carries
 *  `rowOutcomes` instead of a single used row. */
export function buildSharedCodes(
  rows: readonly Doc201ParsedRow[],
  outcomes: readonly Doc201MatchOutcome[],
  idx: Doc201EmployeeIndexes,
  employeesById: ReadonlyMap<string, Doc201EmployeeLite>,
  /** employeeId → the row that survives dedupeMatchedByEmployee (the one the
   *  import really applies for that guard). */
  keptRowByEmployee: ReadonlyMap<string, Doc201ParsedRow>,
): Doc201SharedCodes {
  const byCode = new Map<string, number[]>()
  rows.forEach((row, i) => {
    const code = row.guardCode?.trim()
    if (!code) return
    const list = byCode.get(code)
    if (list) list.push(i)
    else byCode.set(code, [i])
  })

  const groups: Doc201SharedCodeGroup[] = []
  let identicalRepeats = 0
  for (const [guardCode, at] of byCode) {
    if (at.length < 2) continue
    const names = new Set(at.map((i) => normalizeName(rows[i].name)))
    if (names.size < 2) {
      identicalRepeats += at.length - 1
      continue
    }
    const appEmp = idx.byCode.get(guardCode) ?? null
    const rowsOut = at.map((i) => ({ rowIndex: rows[i].rowIndex, name: rows[i].name, fileStatus: rows[i].fileStatus }))
    if (!appEmp) {
      const rowOutcomes: Doc201SharedCodeRowOutcome[] = at.map((i) => {
        const o = outcomes[i]
        if (o.kind === 'unmatched') return { rowIndex: rows[i].rowIndex, effect: 'unmatched', guardName: null, used: false, reason: o.reason }
        const guardName = employeesById.get(o.employeeId)?.fullName ?? null
        if (o.kind === 'skipped_terminal') return { rowIndex: rows[i].rowIndex, effect: 'skipped_terminal', guardName, used: false }
        const kept = keptRowByEmployee.get(o.employeeId)
        const used = kept === undefined || kept.rowIndex === rows[i].rowIndex
        return {
          rowIndex: rows[i].rowIndex, effect: 'applied', guardName, used,
          ...(used || !kept ? {} : { supersededByRowIndex: kept.rowIndex }),
        }
      })
      const kinds = new Set(rowOutcomes.map((o) => o.effect))
      const anyApplied = kinds.has('applied')
      groups.push({
        guardCode,
        rows: rowsOut,
        usedRowIndex: null,
        app: null,
        effect: kinds.size === 1 ? rowOutcomes[0].effect : 'mixed',
        rowOutcomes,
        // Name-matched rows are the guard's own name by construction.
        usedRowMatchesApp: anyApplied,
      })
      continue
    }
    const lastAt = at[at.length - 1]
    const outcome = outcomes[lastAt]
    // Applied: the row that survives the per-guard dedupe, which can sit outside
    // this group (a later row under another code resolved to the same guard).
    // Skipped: nothing is applied; keep the last row ("would be used").
    const kept = outcome.kind === 'matched' ? keptRowByEmployee.get(outcome.employeeId) : undefined
    const used = kept ?? rows[lastAt]
    const outside = kept !== undefined && !at.some((i) => rows[i].rowIndex === kept.rowIndex)
    const resolved = outcome.kind === 'unmatched' ? null : employeesById.get(outcome.employeeId) ?? null
    groups.push({
      guardCode,
      rows: rowsOut,
      usedRowIndex: used.rowIndex,
      ...(outside ? { usedRowOutsideGroup: { rowIndex: used.rowIndex, guardCode: used.guardCode?.trim() || null, name: used.name } } : {}),
      app: { fullName: appEmp.fullName, status: appEmp.status },
      effect: outcome.kind === 'matched' ? 'applied' : outcome.kind === 'skipped_terminal' ? 'skipped_terminal' : 'unmatched',
      usedRowMatchesApp: resolved !== null && normalizeName(resolved.fullName) === normalizeName(used.name),
    })
  }

  // 0 = an applied row may carry another person's dates (loudest); 1 = applied
  // and consistent; 2 = nothing is written. A per-row group is ranked by whether
  // any row is applied (a 'mixed' group of skipped + unmatched rows writes nothing).
  const rank = (g: Doc201SharedCodeGroup): number => {
    const writes = g.rowOutcomes ? g.rowOutcomes.some((o) => o.effect === 'applied') : g.effect === 'applied'
    return writes ? (g.usedRowMatchesApp ? 1 : 0) : 2
  }
  groups.sort((a, b) => rank(a) - rank(b) || a.guardCode.localeCompare(b.guardCode, 'en', { numeric: true }))
  return { groups, identicalRepeats }
}
