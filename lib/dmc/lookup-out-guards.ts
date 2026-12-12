'use server'

// lib/dmc/lookup-out-guards.ts
//
// On-demand lookup for the guards the "Add Guard to DMC" picker CANNOT offer:
// those whose out-spell blankets the whole DMC period.
//
// Why this is lazy rather than part of the preloaded pool: `clientGuardPool`
// is serialized whole into the browser on every DMC page render, so anything
// added to it is paid for by every SA on every load whether or not they ever
// open the picker. The blanketed cohort is only ever needed in one moment —
// the SA searched a name, got nothing, and needs to know why — so it is
// fetched in that moment instead. Same shape as `searchEmployees`
// (lib/employee-search.ts), which the EmployeePicker uses for the same reason.
//
// Everything this returns is non-selectable. It exists purely to turn a bare
// "No matches." into "On Maternity Leave since Jul 11 · expected back Oct 11".

import { createClient } from '@/lib/supabase/server'
import { requireSaOrAdmin } from '@/lib/auth'
import { EMPLOYEE_OUT_GUARD_TRACKER_STATUSES } from '@/lib/employee-statuses'
import { tokenizeEmployeeSearch } from '@/lib/employee-search-tokens'
import { foldAccents } from '@/lib/text/unaccent'
import { ALL_TRACKER_MOVEMENTS } from '@/app/dashboard/admin/deployment/guard-movement/tracker/categories'
import { classifyDmcAddability, formatOutSpellTag, type OutSpell } from './guard-addability'

/** A guard the picker cannot offer, plus the reason, ready to render. */
export type UnaddableGuard = {
  id: string
  fullName: string
  guardCode: string | null
  detachmentName: string | null
  /** "On Maternity Leave since Jul 11 · expected back Oct 11" */
  reason: string
}

const LOOKUP_LIMIT = 15

/**
 * Find out-guards matching `q` who are not in the preloaded pool.
 *
 * Deliberately NOT scoped to the caller's client: the whole point is to
 * explain a search that came back empty, and "this guard is at a different
 * site" is as useful an answer as "this guard is on leave" — the returned
 * `detachmentName` carries that. Name disclosure matches `searchEmployees`,
 * which is gated the same way and already searches company-wide.
 *
 * Returns at most `LOOKUP_LIMIT` rows. Callers pass the period so the reason
 * text can be computed against it; guards whose spell does NOT blanket the
 * period are already in the pool, so they are filtered out here to avoid
 * showing the same guard twice.
 */
export async function lookupUnaddableGuards(
  q: string,
  periodStart: string,
  periodEnd: string,
): Promise<UnaddableGuard[]> {
  // Gated like every other employee-name search in the app. Any surface that
  // renders a DMC is already SA/admin/supervisor-only.
  await requireSaOrAdmin()

  const trimmed = q.trim()
  if (trimmed.length < 2) return []

  const supabase = await createClient()
  const nameTokens = tokenizeEmployeeSearch(trimmed)
  const escapedCode = trimmed.replace(/[%_]/g, (m) => `\\${m}`)

  const COLS = 'id, full_name, guard_code, status, detachment_id, detachments!detachment_id(name)'

  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  function base(): any {
    return (supabase as any)
      .from('employees')
      .select(COLS)
      // Only the 13 tracked out-statuses. On-duty guards at this client are
      // already in the pool; permanently-out guards (resigned / dismissed /
      // deceased …) are not something an SA should be offered an explanation
      // for mid-encode, and CLAUDE.md invariant #9 keeps them out of pickers.
      .in('status', [...EMPLOYEE_OUT_GUARD_TRACKER_STATUSES])
      .eq('is_placeholder', false)
      .order('full_name')
      .limit(LOOKUP_LIMIT)
  }

  // Two indexed paths merged JS-side, mirroring searchEmployees: an OR across
  // both columns forces the planner into a Seq Scan, whereas separate queries
  // each hit their own index (full_name trigram / guard_code prefix btree).
  // The name path is skipped when the query has no name tokens (e.g. a bare
  // rank prefix), which would otherwise match everything.
  const namePath = nameTokens.length > 0
    ? (() => {
        let query = base()
        for (const t of nameTokens) query = query.ilike('full_name_unaccent', `%${foldAccents(t)}%`)
        return query
      })()
    : Promise.resolve({ data: [] })

  const [nameRes, codeRes] = await Promise.all([
    namePath,
    base().ilike('guard_code', `${escapedCode}%`),
  ])

  type Row = {
    id: string
    full_name: string | null
    guard_code: string | null
    status: string | null
    detachments?: { name: string | null } | null
  }

  const byId = new Map<string, Row>()
  for (const r of [...((nameRes as any).data ?? []), ...((codeRes as any).data ?? [])] as Row[]) {
    if (r?.id && !byId.has(r.id)) byId.set(r.id, r)
  }
  const matches = [...byId.values()].slice(0, LOOKUP_LIMIT)
  if (matches.length === 0) return []

  // Latest active out-spell per matched guard — same selection rule as
  // loadOutGuards / loadDmcGuardPool (newest tracked movement in an active
  // review state). The match set is capped at LOOKUP_LIMIT, so a single
  // un-chunked .in() is safe here.
  const { data: spellRows } = await (supabase as any)
    .from('guard_movement_reports')
    .select('guard_id, effective_date, expected_return')
    .in('review_status', ['acknowledged', 'flagged', 'approved_back_to_duty'])
    .in('movement_type', [...ALL_TRACKER_MOVEMENTS])
    .in('guard_id', matches.map((r) => r.id))
    .order('reviewed_at', { ascending: false })

  const spells = new Map<string, OutSpell>()
  for (const r of ((spellRows ?? []) as Array<{ guard_id: string; effective_date: string | null; expected_return: string | null }>)) {
    if (!r.guard_id || spells.has(r.guard_id)) continue
    spells.set(r.guard_id, { effectiveDate: r.effective_date, expectedReturn: r.expected_return })
  }

  // Drop anyone whose spell does not blanket the period — they are addable and
  // therefore already in the preloaded pool, so returning them here would
  // render the same guard twice (once selectable, once greyed).
  const out: UnaddableGuard[] = []
  for (const r of matches) {
    const spell = spells.get(r.id) ?? null
    if (classifyDmcAddability({ status: r.status, spell, periodStart, periodEnd }) !== 'blanketed') continue
    out.push({
      id: r.id,
      fullName: r.full_name ?? '',
      guardCode: r.guard_code ?? null,
      detachmentName: r.detachments?.name ?? null,
      reason: formatOutSpellTag(r.status, spell) ?? 'Currently out',
    })
  }
  return out
}
