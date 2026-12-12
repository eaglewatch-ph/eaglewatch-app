// lib/dmc/guard-pool.ts
//
// THE loader for the "Add Guard to DMC" picker pool. One implementation,
// shared by all three DMC surfaces:
//
//   app/dashboard/supervisors-portal/dmc/page.tsx
//   app/dashboard/reports/securityassistant/mcdonalds/dtr/page.tsx
//   app/dashboard/reports/securityassistant/planet-sports/dtr/page.tsx
//
// It was previously copy-pasted three times, and the copies had drifted:
// only the Supervisors Portal one paged its results, and none of them chunked
// the detachment-id filter (see "Two fetch-safety rules" below).
//
// Takes the Supabase client as a parameter rather than importing one, so this
// module has no server-only dependency and both server components and server
// actions can call it. Same shape as `loadOutGuards` in
// lib/movements/tracker-data.ts, which this file deliberately mirrors.
//
// ── Two fetch-safety rules, both of which apply here ──────────────────────
//
// 1. CHUNK THE FILTER. A client's detachment list is passed to
//    `.in('detachment_id', …)`. McDonald's has 223 detachments — ~8KB of
//    UUIDs in the query string, past the point where Vercel silently
//    truncates the URL and the query quietly returns the wrong rows. Every
//    read here goes through `selectInChunks`-style batching of ≤50 ids.
//    (CLAUDE.md: "Do NOT stuff 100+ UUIDs into .in() / .or() filters".)
//
// 2. PAGE THE ROWS. PostgREST caps ANY single response at 1000 rows
//    regardless of `.limit()`. The largest client pool today is 428, so this
//    is not yet firing — but a pool that silently truncates at 1000 fails
//    with no error and plausible-looking numbers, which is exactly the class
//    of bug that cost the Experience page 245 guards (PR #730). Each chunk is
//    read through `fetchAllRows`, whose default `id` tiebreak also gives the
//    offset paging the unique total ordering it requires (`full_name` alone
//    is not unique across ~11k employees).
//
// Chunking and paging compose: chunk the id list, page inside each chunk.

import { fetchAllRows } from '@/lib/dashboard/fetch-all-rows'
import { IN_CHUNK_SIZE } from '@/lib/supabase/chunked-in'
import {
  EMPLOYEE_ON_DUTY_COUNTED_STATUSES,
  EMPLOYEE_OUT_GUARD_TRACKER_STATUSES,
} from '@/lib/employee-statuses'
import { ALL_TRACKER_MOVEMENTS } from '@/app/dashboard/admin/deployment/guard-movement/tracker/categories'
import {
  classifyDmcAddability,
  formatOutSpellTag,
  type DmcAddability,
  type OutSpell,
} from './guard-addability'

/**
 * One row in the picker. The `addability` / `outTag` fields are what the
 * modal renders; everything above them is the pre-existing shape.
 */
export type DmcPoolGuard = {
  id: string
  fullName: string
  guardCode: string | null
  detachmentId: string
  detachmentName: string | null
  /** 'on_duty' for the normal case; 'addable' for a tagged out-guard. */
  addability: DmcAddability
  /** "On Vacation Leave since Jul 24", or null for on-duty guards. */
  outTag: string | null
}

const POOL_COLS = 'id, full_name, guard_code, status, detachment_id, detachments!detachment_id(name)'
const SPELL_COLS = 'guard_id, effective_date, expected_return, reviewed_at'

type EmployeeRow = {
  id: string
  full_name: string | null
  guard_code: string | null
  status: string | null
  detachment_id: string
  detachments?: { name: string | null } | null
}

/** Split an id list into ≤`IN_CHUNK_SIZE` batches (rule 1 above). */
function chunk(ids: string[]): string[][] {
  const out: string[][] = []
  for (let i = 0; i < ids.length; i += IN_CHUNK_SIZE) out.push(ids.slice(i, i + IN_CHUNK_SIZE))
  return out
}

/**
 * Read every employee at `detachmentIds` whose status is in `statuses`,
 * chunking the filter and paging the rows.
 */
async function readEmployeesByDetachment(
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  supabase: any,
  detachmentIds: string[],
  statuses: readonly string[],
): Promise<EmployeeRow[]> {
  if (detachmentIds.length === 0) return []
  const batches = await Promise.all(
    chunk(detachmentIds).map((ids) =>
      fetchAllRows<EmployeeRow>(() =>
        supabase
          .from('employees')
          .select(POOL_COLS)
          // No employee_type filter: supervisors and SAs are part of the
          // counted manpower force and file their own DTR / sound-offs, so
          // they belong in the duty grid pool too (owner decision 2026-06-10).
          .in('status', statuses as readonly string[])
          .eq('is_placeholder', false)
          .in('detachment_id', ids)
          .order('full_name')),
    ),
  )
  return batches.flat()
}

/**
 * Latest active out-spell per guard, keyed by guard_id.
 *
 * Mirrors the movement-enrichment step in `loadOutGuards`
 * (lib/movements/tracker-data.ts): the guard's most recent tracked movement
 * in an active review state. Rows arrive newest-first and each guard's rows
 * land in exactly one chunk, so first-seen wins.
 */
async function readOutSpells(
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  supabase: any,
  guardIds: string[],
): Promise<Map<string, OutSpell>> {
  const spells = new Map<string, OutSpell>()
  if (guardIds.length === 0) return spells

  const batches = await Promise.all(
    chunk(guardIds).map((ids) =>
      fetchAllRows<{ guard_id: string; effective_date: string | null; expected_return: string | null }>(() =>
        supabase
          .from('guard_movement_reports')
          .select(SPELL_COLS)
          .in('review_status', ['acknowledged', 'flagged', 'approved_back_to_duty'])
          .in('movement_type', ALL_TRACKER_MOVEMENTS as readonly string[])
          .in('guard_id', ids)
          .order('reviewed_at', { ascending: false })),
    ),
  )

  for (const r of batches.flat()) {
    if (!r.guard_id || spells.has(r.guard_id)) continue
    spells.set(r.guard_id, { effectiveDate: r.effective_date, expectedReturn: r.expected_return })
  }
  return spells
}

function toPoolGuard(e: EmployeeRow, addability: DmcAddability, spell: OutSpell | null): DmcPoolGuard {
  return {
    id: e.id,
    fullName: e.full_name ?? '',
    guardCode: e.guard_code ?? null,
    detachmentId: e.detachment_id,
    detachmentName: e.detachments?.name ?? null,
    addability,
    outTag: addability === 'on_duty' ? null : formatOutSpellTag(e.status, spell),
  }
}

/**
 * Load the addable pool for a DMC period: everyone on duty at the client's
 * detachments, plus every out-guard whose out-spell does not blanket the
 * whole period (they rendered real duty inside it — see
 * `classifyDmcAddability` for the rule and why it applies to all 13
 * out-statuses, not just the eight leave types).
 *
 * Guards whose out-spell DOES blanket the period are deliberately excluded
 * here rather than shipped greyed-out — the pool is serialized whole into the
 * browser, and the picker looks them up on demand instead
 * (`lookupUnaddableGuards` in ./lookup-out-guards.ts).
 */
export async function loadDmcGuardPool(
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  supabase: any,
  opts: { detachmentIds: string[]; periodStart: string; periodEnd: string },
): Promise<DmcPoolGuard[]> {
  const { detachmentIds, periodStart, periodEnd } = opts
  if (detachmentIds.length === 0) return []

  // Tier 1 (on_duty / borrowed) and the out-cohort are independent reads.
  const [onDuty, outCohort] = await Promise.all([
    readEmployeesByDetachment(supabase, detachmentIds, EMPLOYEE_ON_DUTY_COUNTED_STATUSES),
    readEmployeesByDetachment(supabase, detachmentIds, EMPLOYEE_OUT_GUARD_TRACKER_STATUSES),
  ])

  // Only the out-cohort needs movement dates — a second round-trip scoped to
  // ~6-35 guards per client, not the whole pool.
  const spells = await readOutSpells(supabase, outCohort.map((e) => e.id))

  const pool: DmcPoolGuard[] = onDuty.map((e) => toPoolGuard(e, 'on_duty', null))

  for (const e of outCohort) {
    const spell = spells.get(e.id) ?? null
    const addability = classifyDmcAddability({ status: e.status, spell, periodStart, periodEnd })
    if (addability === 'blanketed') continue   // looked up lazily instead
    pool.push(toPoolGuard(e, addability, spell))
  }

  // Chunked reads arrive per-batch, so the per-query `full_name` ordering does
  // not survive the flatten. Sort once here; `id` breaks ties so the order is
  // total and stable across renders.
  pool.sort((a, b) => a.fullName.localeCompare(b.fullName) || a.id.localeCompare(b.id))
  return pool
}
