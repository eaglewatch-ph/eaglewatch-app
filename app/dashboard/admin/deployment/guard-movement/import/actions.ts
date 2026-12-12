'use server'

// Server actions for the daily movement-sheet importer.
//   previewMovementImport — parse pasted sheet, match guards (code → previous
//     code → name, disambiguated) + detachments, flag issues. No writes.
//   commitMovementImport  — file the selected rows through the canonical
//     submitMovement path (admin audience → acknowledged + status sync +
//     audit + duplicate detection).

import { requireAdmin } from '@/lib/auth'
import { requireSectionEdit, requireSectionView } from '@/lib/admin-rbac/require'
import { createClient } from '@/lib/supabase/server'
import { selectInChunks } from '@/lib/supabase/chunked-in'
import { parseImportText, REQUIRES_END_DATE } from '@/lib/movements/import-parse'
import {
  codeKey,
  codeVariants,
  searchNameQuery,
  nameTokens,
  pickBestGuard,
  pickBestDetachment,
  detachmentSheetParts,
  compareSheetGuardName,
  type GuardCandidate,
  type NameCheck,
} from '@/lib/movements/import-match'
import { searchEmployees } from '@/lib/employee-search'
import { searchDetachments } from '@/lib/detachment-search'
import { MOVEMENT_LABEL } from '@/lib/movements/labels'
import { submitMovement } from '@/lib/movements/submit'
import { isMovementBlockedForTerminalGuard } from '@/lib/quick-file/available-types'
import { todayPHT } from '@/lib/datetime/pht'
import type { AssignmentTrainingWarning } from '@/lib/training/retro-gate'

export type PreviewRow = {
  rowNum: number
  section: 'deployed' | 'out' | null
  statusRaw: string
  movementType: string | null
  movementLabel: string
  sheetName: string
  sheetDetachment: string
  guardId: string | null
  guardCode: string | null
  guardName: string | null
  currentStatus: string | null
  detachmentId: string | null
  detachmentName: string | null
  effectiveDate: string | null
  expectedReturn: string | null
  reason: string
  remarks: string
  matchKind: 'code' | 'prev_code' | 'name' | 'none' | 'ambiguous'
  issues: string[]
  importable: boolean
  /** Set only on a `name_conflict` / `name_mismatch` row: the guard the SHEET'S
   *  NAME resolves to, when that is confidently someone other than the guard the
   *  CODE resolved to. The client offers it as a one-click swap. */
  suggestedGuard: {
    id: string
    name: string
    code: string | null
    status: string | null
    detachmentId: string | null
    detachmentName: string | null
  } | null
}

export type PreviewResult =
  | { ok: true; rows: PreviewRow[]; skippedLines: number }
  | { ok: false; error: string }

type EmpRow = {
  id: string
  guard_code: string | null
  full_name: string
  status: string | null
  detachment_id: string | null
  previous_guard_codes?: string[] | null
}

const EMP_COLS = 'id, guard_code, full_name, status, detachment_id'

// Cap on concurrent searchEmployees / searchDetachments round-trips so a
// code-less paste (every row needs a name lookup) fans out in parallel
// without exhausting the Postgres connection pool.
const SEARCH_CONCURRENCY = 8

async function pmap<T>(items: T[], limit: number, fn: (item: T) => Promise<void>): Promise<void> {
  if (items.length === 0) return
  let i = 0
  const worker = async () => {
    while (i < items.length) {
      const idx = i++
      await fn(items[idx])
    }
  }
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker))
}

export async function previewMovementImport(text: string): Promise<PreviewResult> {
  await requireAdmin()
  const view = await requireSectionView('deployment')
  if (!view.ok) return { ok: false, error: view.error }
  const supabase = await createClient()

  const refYear = Number(todayPHT().slice(0, 4))
  const { rows: parsed, skippedLines } = parseImportText(text, refYear)
  if (parsed.length === 0) {
    return { ok: true, rows: [], skippedLines }
  }

  // ── Bulk guard-code matching (zero-insensitive) ────────────────────────────
  // Query both the raw and zero-stripped form of every sheet code so "04563"
  // and "4563" both resolve; key the map by the canonical (zero-stripped) key.
  const wantedCodes = Array.from(new Set(parsed.flatMap((r) => codeVariants(r.guardCode))))
  const byCode = new Map<string, EmpRow>()          // codeKey(current code) → emp
  const byPrevCode = new Map<string, EmpRow | null>() // codeKey(previous code) → emp | null(=ambiguous)

  if (wantedCodes.length) {
    const emps = await selectInChunks<EmpRow>(
      wantedCodes,
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      (chunk) => (supabase as any).from('employees').select(EMP_COLS).in('guard_code', chunk),
    )
    for (const e of emps) if (e.guard_code) byCode.set(codeKey(e.guard_code), e)

    // ── Reapplied guards: the sheet's (stale) code may live in
    //    previous_guard_codes (invariant #16 — match by code, never auto-update
    //    it). Only chase codes the current-code pass didn't resolve.
    const stillMissing = wantedCodes.filter((c) => !byCode.has(codeKey(c)))
    if (stillMissing.length) {
      const prev = await selectInChunks<EmpRow>(
        stillMissing,
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        (chunk) => (supabase as any)
          .from('employees').select(`${EMP_COLS}, previous_guard_codes`)
          .overlaps('previous_guard_codes', chunk),
      )
      for (const e of prev) {
        for (const pc of e.previous_guard_codes ?? []) {
          const k = codeKey(pc)
          if (!stillMissing.some((c) => codeKey(c) === k)) continue
          // Two different employees claiming the same old code → ambiguous,
          // fall through to the name path rather than guess.
          byPrevCode.set(k, byPrevCode.has(k) ? null : e)
        }
      }
    }
  }

  // Prefetch the detachment names for every code-matched employee in one
  // chunked query (instead of one .eq() per row). Name-fallback matches carry
  // their own detachment_name from searchEmployees; this covers the rest.
  const detNameById = new Map<string, string>()
  {
    const codeMatched = [...byCode.values(), ...(([...byPrevCode.values()].filter(Boolean)) as EmpRow[])]
    const detIds = Array.from(new Set(codeMatched.map((e) => e.detachment_id).filter(Boolean) as string[]))
    if (detIds.length) {
      const dets = await selectInChunks<{ id: string; name: string }>(
        detIds,
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        (chunk) => (supabase as any).from('detachments').select('id, name').in('id', chunk),
      )
      for (const d of dets) detNameById.set(d.id, d.name)
    }
  }

  // ── Resolve guards then detachments in batched, concurrency-capped phases ──
  // Most rows match by code synchronously (from the prefetched maps). Only the
  // leftovers hit searchEmployees / searchDetachments, and those run in
  // parallel (capped) rather than one-await-per-row — so a code-less paste
  // doesn't serialize into N sequential round-trips. `states` preserves sheet
  // order; base rows are mutated in place across phases.
  type RowState = {
    base: PreviewRow
    r: (typeof parsed)[number]
    emp: EmpRow | null
    done: boolean
    /** Sheet name vs matched-guard name; only computed for code/prev_code rows. */
    nameVerdict?: NameCheck
  }
  const states: RowState[] = []

  for (const r of parsed) {
    const movementLabel = r.movementType && r.movementType !== 'skip'
      ? (MOVEMENT_LABEL[r.movementType] ?? r.movementType)
      : (r.movementType === 'skip' ? `${r.statusRaw || 'Onboarding'} (skipped)` : (r.statusRaw || '—'))

    const base: PreviewRow = {
      rowNum: r.rowNum, section: r.section, statusRaw: r.statusRaw,
      movementType: r.movementType, movementLabel,
      sheetName: r.name, sheetDetachment: r.detachmentName,
      guardId: null, guardCode: r.guardCode || null, guardName: null, currentStatus: null,
      detachmentId: null, detachmentName: null,
      effectiveDate: r.effectiveDate, expectedReturn: r.expectedReturn, reason: r.reason, remarks: r.remarks,
      matchKind: 'none', issues: [], importable: false, suggestedGuard: null,
    }

    if (r.movementType === 'skip') {
      base.issues.push('onboarding_skip')
      states.push({ base, r, emp: null, done: true })
      continue
    }

    // 1. Current guard code, 2. previous (reapplied) code — both synchronous.
    let emp: EmpRow | null = null
    const ck = r.guardCode ? codeKey(r.guardCode) : ''
    if (ck && byCode.has(ck)) { emp = byCode.get(ck)!; base.matchKind = 'code' }
    if (!emp && ck && byPrevCode.get(ck)) { emp = byPrevCode.get(ck)!; base.matchKind = 'prev_code' }
    states.push({ base, r, emp, done: false })
  }

  // Phase 1 — name fallback (parallel) for rows the code pass didn't resolve.
  // Uses the trigram-indexed, token-AND, accent-folded searchEmployees (incl.
  // the previous_guard_codes path), then disambiguates.
  await pmap(states.filter((s) => !s.done && !s.emp), SEARCH_CONCURRENCY, async (s) => {
    const query = searchNameQuery(s.r.name)
    if (!query) { s.base.issues.push('not_found'); return }
    const found = await searchEmployees(query, { activeOnly: false, limit: 8 })
    if (found.length === 0) { s.base.issues.push('not_found'); return }
    const cands: GuardCandidate[] = found.map((f) => ({
      id: f.id, full_name: f.full_name, status: f.status,
      detachment_id: f.detachment_id, detachment_name: f.detachment_name,
    }))
    const pick = pickBestGuard(cands, {
      sheetDetTokens: detachmentSheetParts(s.r.detachmentName).core,
      sheetNameTokens: nameTokens(s.r.name),
    })
    if (!pick) { s.base.matchKind = 'ambiguous'; s.base.issues.push('ambiguous'); return }
    const f = found.find((x) => x.id === pick.id)!
    s.emp = { id: f.id, guard_code: f.guard_code, full_name: f.full_name, status: f.status, detachment_id: f.detachment_id }
    s.base.matchKind = 'name'
    if (f.detachment_id && f.detachment_name) detNameById.set(f.detachment_id, f.detachment_name)
  })

  // Hydrate matched guards; collect rows still needing a detachment-by-name.
  const needDet: RowState[] = []
  for (const s of states) {
    if (s.done || !s.emp) continue
    const { base, emp } = s
    base.guardId = emp.id
    base.guardCode = emp.guard_code ?? base.guardCode
    base.guardName = emp.full_name
    base.currentStatus = emp.status
    if (emp.detachment_id) {
      base.detachmentId = emp.detachment_id
      base.detachmentName = detNameById.get(emp.detachment_id) || null
    } else if (s.r.detachmentName && detachmentSheetParts(s.r.detachmentName).core.length) {
      needDet.push(s)
    }
  }

  // Phase 2 — detachment-by-name (parallel) for guards with no current
  // detachment, disambiguated by core tokens + the client parenthetical.
  await pmap(needDet, SEARCH_CONCURRENCY, async (s) => {
    const core = detachmentSheetParts(s.r.detachmentName).core
    const cands = await searchDetachments(core.join(' '), { activeOnly: false, limit: 8 })
    const hit = pickBestDetachment(cands.map((c) => ({ id: c.id, name: c.name })), s.r.detachmentName)
    if (hit) { s.base.detachmentId = hit.id; s.base.detachmentName = hit.name }
  })

  // Phase 3 — adjacent-code cross-check. The code path trusts a resolved code
  // absolutely and never reads the name on that row, which is how a resigned
  // guard got the leave meant for the guard one code over. Compare the two names; then, for any row where
  // they disagree, resolve the SHEET'S name independently through the same
  // search the name-fallback path uses. If it confidently lands on a DIFFERENT
  // employee, the two signals contradict each other outright — that is a
  // `name_conflict`, blocking even when the surname miss alone would only have
  // warned (a wrong-but-active code match sharing a first name is exactly the
  // case a soft note would let through). The resolved guard rides along as a
  // one-click suggestion.
  //
  // Only flagged rows pay for the extra search — a clean code match never does.
  for (const s of states) {
    if (s.done || !s.emp) continue
    if (s.base.matchKind !== 'code' && s.base.matchKind !== 'prev_code') continue
    s.nameVerdict = compareSheetGuardName(s.r.name, s.emp.full_name)
  }
  const needNameCrosscheck = states.filter((s) => s.nameVerdict && s.nameVerdict !== 'match')
  await pmap(needNameCrosscheck, SEARCH_CONCURRENCY, async (s) => {
    const query = searchNameQuery(s.r.name)
    if (!query) return
    const found = await searchEmployees(query, { activeOnly: false, limit: 8 })
    if (found.length === 0) return
    const pick = pickBestGuard(
      found.map((f) => ({
        id: f.id, full_name: f.full_name, status: f.status,
        detachment_id: f.detachment_id, detachment_name: f.detachment_name,
      })),
      {
        sheetDetTokens: detachmentSheetParts(s.r.detachmentName).core,
        sheetNameTokens: nameTokens(s.r.name),
      },
    )
    // No confident pick, or it agrees with the code — nothing to contradict.
    if (!pick || pick.id === s.emp!.id) return
    const f = found.find((x) => x.id === pick.id)!
    s.base.suggestedGuard = {
      id: f.id, name: f.full_name, code: f.guard_code, status: f.status,
      detachmentId: f.detachment_id, detachmentName: f.detachment_name,
    }
  })

  // Finalize per row (sheet order): detachment/date flags + importability.
  const out: PreviewRow[] = []
  for (const s of states) {
    const { base, r, emp } = s
    if (s.done || !emp) { out.push(base); continue }
    if (!base.detachmentId) base.issues.push('no_detachment')
    if (!base.effectiveDate) base.issues.push('no_date')
    if (r.movementType && REQUIRES_END_DATE.has(r.movementType) && !base.expectedReturn) {
      base.issues.push('needs_end_date')
    }
    if (base.currentStatus && r.movementType && base.currentStatus === r.movementType) {
      base.issues.push('already_in_status')
    }
    // Terminal (permanently-out) record: an operational movement against it is
    // almost always a misfile — a code that matched the wrong guard, or a row
    // for someone who left. Blocking here (not just in submitMovement) means
    // the row shows red and is excluded BEFORE commit, instead of surfacing as
    // a confusing failure on row N of 60 mid-import. Exit corrections and the
    // re-enrolment types still pass. Rule: lib/quick-file/available-types.
    if (r.movementType && isMovementBlockedForTerminalGuard(r.movementType, base.currentStatus)) {
      base.issues.push('guard_terminal')
    }
    // Adjacent-code trap (verdict + cross-check computed in Phase 3 above).
    // 'unrelated'      → blocks outright; the names have nothing in common.
    // 'surname_differs' → blocks ONLY when the sheet's name independently
    //                     resolved to a different guard (two signals in direct
    //                     contradiction); otherwise a soft note, since married
    //                     names and sheet typos are both real and common.
    if (s.nameVerdict === 'unrelated') {
      base.issues.push('name_mismatch')
    } else if (s.nameVerdict === 'surname_differs') {
      base.issues.push(base.suggestedGuard ? 'name_conflict' : 'name_surname_differs')
    }
    // 'already_in_status' and 'name_surname_differs' are soft notes, not blockers.
    const blocking = base.issues.some((i) => ['not_found', 'ambiguous', 'no_detachment', 'no_date', 'needs_end_date', 'guard_terminal', 'name_mismatch', 'name_conflict'].includes(i))
    base.importable = !!base.guardId && !blocking
    out.push(base)
  }

  // ── Cross-section pairs ─────────────────────────────────────────────────────
  // On transition days the SAME guard appears in both sections: the OUT row is
  // the leave record, the DEPLOYED row is the return ("DELETE NEXT DAY"). BOTH
  // are imported — the informational chip just explains the pair. The client
  // commits OUT rows before DEPLOYED rows so the return is applied last and the
  // guard's final status is on_duty, not the leave.
  const sectionsByGuard = new Map<string, Set<string>>()
  for (const row of out) {
    if (!row.guardId || !row.section || row.movementType === 'skip') continue
    if (!sectionsByGuard.has(row.guardId)) sectionsByGuard.set(row.guardId, new Set())
    sectionsByGuard.get(row.guardId)!.add(row.section)
  }
  for (const row of out) {
    if (row.guardId && (sectionsByGuard.get(row.guardId)?.size ?? 0) > 1) {
      row.issues.push('in_both_sections')
    }
  }

  return { ok: true, rows: out, skippedLines }
}

// ── Commit ──────────────────────────────────────────────────────────────────

export type CommitRow = {
  rowNum: number
  guardId: string
  detachmentId: string
  movementType: string
  effectiveDate: string
  expectedReturn: string | null
  reason: string
  remarks: string
}

export type CommitResult = {
  ok: boolean
  results: { rowNum: number; ok: boolean; error?: string; isDuplicate?: boolean }[]
  imported: number
  failed: number
}

export async function commitMovementImport(rows: CommitRow[]): Promise<CommitResult> {
  // requireAdmin() proves the role; requireSectionEdit is the classification
  // axis on top — submitMovement (called per-row below) already re-checks it
  // internally, but that's an imported helper the static authz checker can't
  // see across the file boundary, so it's asserted again here explicitly.
  // 'deployment' because the importer is a page under
  // /dashboard/admin/deployment/guard-movement/import. Throws (not a result
  // field) because CommitResult has no error slot for a whole-request denial.
  await requireAdmin()
  const gate = await requireSectionEdit('deployment')
  if (!gate.ok) throw new Error(gate.error)

  const results: CommitResult['results'] = []
  let imported = 0
  let failed = 0

  // One batch training-eligibility lookup for the assignment_order rows — see
  // mark-returned-actions.ts for the same pattern.
  const aoGuardIds = rows.filter((r) => r.movementType === 'assignment_order').map((r) => r.guardId)
  let trainingWarnings: Map<string, AssignmentTrainingWarning> | undefined
  if (aoGuardIds.length > 0) {
    try {
      const { getAssignmentTrainingWarnings } = await import('@/lib/training/retro-admin')
      trainingWarnings = await getAssignmentTrainingWarnings(aoGuardIds)
    } catch (e) {
      console.error('[movement-import] batch training-eligibility lookup failed (import continues):', e)
    }
  }

  for (const row of rows) {
    const fd = new FormData()
    fd.set('guardId', row.guardId)
    fd.set('detachmentId', row.detachmentId)
    fd.set('movementType', row.movementType)
    fd.set('effectiveDate', row.effectiveDate)
    if (row.expectedReturn) fd.set('expectedReturn', row.expectedReturn)
    if (row.reason) fd.set('notes', row.reason)
    if (row.remarks) fd.set('reviewerNotes', row.remarks)

    // revalidate:false / no revalidatePath — ImportClient router.refresh()es (one render per click).
    const res = await submitMovement(fd, { audience: 'admin', trainingWarnings, revalidate: false })
    if (res.ok) {
      imported++
      results.push({ rowNum: row.rowNum, ok: true, isDuplicate: res.isDuplicate })
    } else {
      failed++
      results.push({ rowNum: row.rowNum, ok: false, error: res.error })
    }
  }

  return { ok: failed === 0, results, imported, failed }
}
