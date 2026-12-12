// lib/dashboard/anomalies/rules/rehired-after-awol.ts
// PR12: currently back-in-play guards whose prior stint ended in permanent
// AWOL and who have NO rehire-clearance NC tag (any state). Catches the
// reseed path that reactivates guards without any human checkpoint.
// Self-clears when HR adds a tag or the guard returns to a terminal status.
import type { AnomalyRule, AnomalyResult, AnomalyItem, AnomalyCtx } from '../types'
import { createAdminClient } from '@/lib/supabase/admin'
import {
  listFlaggedEmployeeIds, loadRehireFlags, isRehireContext, resolveRehireLabelId,
} from '@/lib/awol/rehire-flag'
import { selectInChunksStrict } from '@/lib/supabase/chunked-in'
import { PERMANENT_OUT_STATUS_IN_LIST } from '@/lib/employee-statuses'

const DRILL_HREF = '/dashboard/admin/human-resources/employees/list?rehiredAwol=1'

const EMPTY_OK: AnomalyResult = {
  key: 'rehired-after-awol',
  label: 'Rehired after permanent AWOL — no clearance',
  classification: 'hr',
  count: 0,
  severity: 'ok',
  items: [],
  drillHref: DRILL_HREF,
}

const UNAVAILABLE: AnomalyResult = { ...EMPTY_OK, unavailable: true }

export type RehireEmployeeRow = { id: string; full_name: string | null; guard_code: string | null; status: string }

/** Pure set-math: flagged ∩ back-in-play − tagged. */
export function computeUnclearedRehires(
  employees: RehireEmployeeRow[],
  flagged: Set<string>,
  tagged: Set<string>,
): RehireEmployeeRow[] {
  return employees.filter((e) => flagged.has(e.id) && !tagged.has(e.id) && isRehireContext(e.status))
}

export const rehiredAfterAwolRule: AnomalyRule = {
  key: 'rehired-after-awol',
  label: 'Rehired after permanent AWOL — no clearance',
  classification: 'hr',
  async compute(_ctx: AnomalyCtx): Promise<AnomalyResult> {
    try {
      const sb: any = createAdminClient()
      const flagged = await listFlaggedEmployeeIds(sb) // throws on query error
      if (flagged.size === 0) return EMPTY_OK

      const ids = Array.from(flagged)
      // Error-strict: a swallowed chunk error here would silently narrow
      // `employees` to a partial/empty set → computeUnclearedRehires([]) →
      // false all-clear. Throw so the outer catch reports UNAVAILABLE.
      // Permanent-out guards can never be uncleared rehires (isRehireContext), so they are dropped in SQL.
      // `not in` also drops NULL-status rows, which isRehireContext(null) = false drops anyway; the JS
      // filter in computeUnclearedRehires stays the single source of truth for everything else.
      // The label lookup is independent of the employees read, so they run together.
      const [employees, labelId] = await Promise.all([
        selectInChunksStrict<RehireEmployeeRow>(ids, (chunk) => sb
          .from('employees')
          .select('id, full_name, guard_code, status')
          .in('id', chunk)
          .not('status', 'in', PERMANENT_OUT_STATUS_IN_LIST)),
        resolveRehireLabelId(sb),
      ])
      // Tagged-rows failing is safe to leave swallow-friendly: a missing tag
      // just makes an already-cleared guard appear uncleared (over-report,
      // noisy but never a false all-clear) — but strict for symmetry costs
      // nothing here either.
      // Only the surviving guards can be reported, so only their tags are read.
      const liveIds = employees.map((e) => e.id)
      const taggedRows = labelId && liveIds.length > 0
        ? await selectInChunksStrict<{ employee_id: string }>(liveIds, (chunk) => sb
            .from('non_conforming_tags')
            .select('employee_id')
            .eq('label_id', labelId)
            .in('employee_id', chunk))
        : []
      const tagged = new Set(taggedRows.map((r) => r.employee_id))

      const uncleared = computeUnclearedRehires(employees, flagged, tagged)
      if (uncleared.length === 0) return EMPTY_OK

      // Evidence detail for subText — bounded (uncleared is small).
      const flags = await loadRehireFlags(sb, uncleared.map((e) => e.id))
      const items: AnomalyItem[] = uncleared.map((e) => {
        const latest = flags.get(e.id)?.evidence[0]
        return {
          id: e.id,
          name: e.full_name ?? '(unnamed guard)',
          subText: [
            e.guard_code ?? undefined,
            latest ? `permanent AWOL ${latest.date ?? '—'}${latest.detachmentName ? ` · ${latest.detachmentName}` : ''}` : undefined,
            'no clearance tag',
          ].filter(Boolean).join(' · '),
          href: `/dashboard/admin/human-resources/employees/${e.id}`,
          severity: 'warn',
        }
      })
      return { ...EMPTY_OK, count: items.length, severity: 'warn', items }
    } catch {
      return UNAVAILABLE // PR8b lesson: never a false all-clear
    }
  },
}
