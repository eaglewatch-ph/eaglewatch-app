'use server'

import { requireUser } from '@/lib/auth'
import { requireAdminSectionEdit } from '@/lib/admin-rbac/require'
import { gate, rateLimitError } from '@/lib/rate-limit/wrap'
import { fetchAllRows } from '@/lib/dashboard/fetch-all-rows'
import { createClient } from '@/lib/supabase/server'
import {
  parseWorkExperienceCsv,
  matchRowsToEmployees,
  normalizeName,
  type WorkExpCsvRow,
  type MatchedRow,
} from '@/lib/roster/work-experience-import'

// ---------------------------------------------------------------------------
// resolveAndImport
//
// Called by the client after the user previews and confirms. The client sends
// the already-parsed WorkExpCsvRow[] (which never crossed a DB boundary) and
// this action:
//   1. Gates access (rate-limit + RBAC)
//   2. Loads all employees server-side (never shipped to client)
//   3. Builds match maps + runs matcher
//   4. Bulk-inserts matched rows into employee_work_experience
//   5. Returns a result summary
// ---------------------------------------------------------------------------

export interface ResolveAndImportResult {
  ok: true
  inserted: number
  unmatchedCount: number
  /** Up to 5 unmatched identifiers for the user to review. */
  unmatchedSample: string[]
}

export async function resolveAndImport(
  rows: WorkExpCsvRow[],
): Promise<ResolveAndImportResult | { error: string }> {
  try {
    // Gate: rate-limit + RBAC
    const user = await requireUser()
    const limit = await gate('default_server_action', `user:${user.id}`, { userId: user.id })
    if (!limit.allowed) return { error: rateLimitError(limit, 'default_server_action').message }

    const g = await requireAdminSectionEdit('deployment', 'import work experience')
    if (!g.ok) return { error: g.error }

    if (rows.length === 0) return { ok: true, inserted: 0, unmatchedCount: 0, unmatchedSample: [] }

    const supabase = await createClient()

    // Load all employees server-side (never shipped to client).
    const allEmployees = await fetchAllRows<{
      id: string
      guard_code: string | null
      full_name: string
    }>(() =>
      (supabase as any)
        .from('employees')
        .select('id, guard_code, full_name')
        .order('id', { ascending: true }),
    )

    // Build match maps
    const byGuardCode = new Map<string, string>()
    const byName = new Map<string, string>()
    for (const e of allEmployees) {
      if (e.guard_code) byGuardCode.set(e.guard_code.trim(), e.id)
      byName.set(normalizeName(e.full_name), e.id)
    }

    // Match rows to employees
    const { matched, unmatched } = matchRowsToEmployees(rows, { byGuardCode, byName })

    // Bulk insert matched rows
    if (matched.length > 0) {
      const inserts = matched.map((r: MatchedRow) => ({
        employee_id: r.employeeId,
        employer_name: r.employerName,
        position_title: r.positionTitle,
        start_date: r.startDate,
        end_date: r.endDate,
        is_security_related: r.isSecurityRelated,
        created_by: user.id,
      }))

      // Chunk the insert so a very large CSV can't blow past the PostgREST
      // request-body limit in a single POST.
      const CHUNK = 500
      for (let i = 0; i < inserts.length; i += CHUNK) {
        const { error: insertError } = await (supabase as any)
          .from('employee_work_experience')
          .insert(inserts.slice(i, i + CHUNK))
        if (insertError) return { error: insertError.message }
      }
    }

    // Build a human-readable sample of unmatched identifiers
    const unmatchedSample = unmatched
      .slice(0, 5)
      .map((r) => r.guardCode ?? r.fullName ?? '(unknown)')

    return {
      ok: true,
      inserted: matched.length,
      unmatchedCount: unmatched.length,
      unmatchedSample,
    }
  } catch (err: unknown) {
    if (err instanceof Error && (err as any).digest?.startsWith('NEXT_REDIRECT')) throw err
    return { error: err instanceof Error ? err.message : 'Import failed.' }
  }
}
