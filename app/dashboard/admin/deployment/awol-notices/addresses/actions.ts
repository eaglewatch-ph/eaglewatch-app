'use server'

// Server actions for the AWOL Addresses tab bulk importer (PR6).
// - previewAddressImport: dry-run parse. Gated canViewSection('deployment')
//   AND access.isAdmin, returning { error } — the preview echoes current
//   addresses (PII), and requireAdminSection redirects, which doesn't fit a
//   server action.
// - commitAddressImport: RE-PARSES the raw CSV server-side against live DB
//   (never trusts client-massaged rows) and applies non-empty-cell patches.
//   Unlike updateGuardMailingAddress, a blank cell NEVER clears a field —
//   the parser simply omits it from the patch (spec decision #2).

import { createAdminClient, createAdminClientAs } from '@/lib/supabase/admin'
import { requireUser } from '@/lib/auth'
import { gate, rateLimitError } from '@/lib/rate-limit/wrap'
import { getAdminAccess, canViewSection } from '@/lib/admin-rbac/access'
import { requireAdminSectionEdit } from '@/lib/admin-rbac/require'
import { logAuditEvent, AUDIT_ACTIONS } from '@/lib/audit-log'
import { selectInChunks } from '@/lib/supabase/chunked-in'
// No revalidatePath in commitAddressImport: AddressImportPanel router.refresh()es on success and on a
// rejected call (one render per click).
import {
  parseAddressImport, extractImportKeys,
  type ParsedAddressImport, type AddressImportCandidate,
} from '@/lib/awol/address-import'

const MAX_ROWS = 1000
const CANDIDATE_COLS = 'id, guard_code, full_name, address_street, address_barangay, address_city, address_postal_code'

/** Escape ilike wildcards so a name from the file can't glob. */
const escapeIlike = (s: string) => s.replace(/[\\%_]/g, '\\$&')

/**
 * Fetch the candidate employees a CSV can possibly match, WITHOUT a full
 * employees SELECT (CLAUDE.md URL-length rule): chunked .in() on the file's
 * guard codes, then per-name case-insensitive lookups (ilike = equality when
 * wildcards are escaped) ONLY for rows whose code is missing or unmatched.
 */
async function fetchCandidates(
  csvText: string,
): Promise<AddressImportCandidate[] | { error: string }> {
  const keys = extractImportKeys(csvText)
  if ('error' in keys) return keys
  if (keys.rows.length === 0) return { error: 'The file has no data rows.' }
  if (keys.rows.length > MAX_ROWS) return { error: `Too many rows (max ${MAX_ROWS}).` }

  // The whole point of this read is the mailing address, which the employees
  // column grant closes to every signed-in user — so it is the one query here
  // that must run as the service role. Its callers gate on admin first.
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const supabase = createAdminClient() as any

  const codes = [...new Set(keys.rows.map((r) => r.code).filter(Boolean))]
  const byCode = await selectInChunks<AddressImportCandidate>(codes, (chunk) =>
    // pii-read: service-role — canViewSection('deployment') + isAdmin in previewAddressImport
    supabase.from('employees').select(CANDIDATE_COLS).in('guard_code', chunk),
  )
  const foundCodes = new Set(byCode.map((c) => (c.guard_code ?? '').trim()))

  // Name fallback applies when the row has no code OR its code found nothing
  // (reapplied guards carry stale codes — CLAUDE.md #16).
  const fallbackNames = [...new Set(
    keys.rows
      .filter((r) => r.name && (!r.code || !foundCodes.has(r.code)))
      .map((r) => r.name),
  )]
  const byName: AddressImportCandidate[] = []
  for (let i = 0; i < fallbackNames.length; i += 10) {
    const batch = fallbackNames.slice(i, i + 10)
    const results = await Promise.all(batch.map((n) =>
      // pii-read: service-role — canViewSection('deployment') + isAdmin in previewAddressImport
      supabase.from('employees').select(CANDIDATE_COLS).ilike('full_name', escapeIlike(n)),
    ))
    for (const r of results) byName.push(...(((r as { data: AddressImportCandidate[] | null }).data) ?? []))
  }

  const map = new Map<string, AddressImportCandidate>()
  for (const c of [...byCode, ...byName]) map.set(c.id, c)
  return [...map.values()]
}

export async function previewAddressImport(
  csvText: string,
): Promise<{ ok: true; result: ParsedAddressImport } | { error: string }> {
  const user = await requireUser()
  const limit = await gate('default_server_action', `user:${user.id}`, { userId: user.id })
  if (!limit.allowed) return { error: rateLimitError(limit, 'default_server_action').message }

  const access = await getAdminAccess()
  if (!canViewSection(access, 'deployment')) return { error: 'Not authorized.' }
  // fetchCandidates reads mailing addresses as the service role, so this gate is
  // the only control left on them. canViewSection alone is admin-tier only by
  // invariant; assert it the way commitAddressImport's requireAdminSectionEdit
  // does, rather than relying on how classifications happen to be granted.
  if (!access?.isAdmin) return { error: 'Not authorized.' }

  const candidates = await fetchCandidates(csvText)
  if (!Array.isArray(candidates)) return candidates

  return { ok: true, result: parseAddressImport(csvText, candidates) }
}

export async function commitAddressImport(
  csvText: string,
): Promise<
  | { ok: true; applied: number; skippedNoChange: number; unresolved: number; failed: { key: string; error: string }[] }
  | { error: string }
> {
  const user = await requireUser()
  const limit = await gate('default_server_action', `user:${user.id}`, { userId: user.id })
  if (!limit.allowed) return { error: rateLimitError(limit, 'default_server_action').message }

  const g = await requireAdminSectionEdit('deployment', 'import guard mailing addresses')
  if (!g.ok) return { error: g.error }

  const candidates = await fetchCandidates(csvText)
  if (!Array.isArray(candidates)) return candidates

  // Commit re-parses against LIVE DB, so a row that previewed as matched can
  // resolve differently by commit time — surface those instead of silently
  // dropping them.
  const { matched, unmatched, ambiguous, invalid } = parseAddressImport(csvText, candidates)
  const unresolved = unmatched.length + ambiguous.length + invalid.length
  const toApply = matched.filter((m) => !m.noChange)
  const skippedNoChange = matched.length - toApply.length

  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  // Written as the signed-in editor (x-ew-actor) so the employee edit history names them (#2746).
  const admin = createAdminClientAs(user.id) as any
  let applied = 0
  const failed: { key: string; error: string }[] = []

  // Small parallel batches: fast without hammering PostgREST. Per-row failure
  // is isolated — other rows still apply (same philosophy as PR2's approve fix).
  for (let i = 0; i < toApply.length; i += 10) {
    const batch = toApply.slice(i, i + 10)
    await Promise.all(batch.map(async (row) => {
      // .select('id') verifies the UPDATE actually touched a row — a silent
      // 0-row update (known bug class here) must not report fake success.
      const { data, error } = await admin.from('employees').update(row.patch).eq('id', row.employeeId).select('id')
      if (error || !data?.length) {
        failed.push({ key: row.guardCode || row.fullName, error: 'Could not update the address.' })
        return
      }
      applied++
      // Same audit action + value-carrying metadata precedent as
      // updateGuardMailingAddress; logAuditEvent never throws.
      await logAuditEvent({
        action: AUDIT_ACTIONS.awol.address_edit,
        resourceType: 'employee',
        resourceId: row.employeeId,
        metadata: { source: 'bulk_import', changes: row.changes },
      })
    }))
  }

  if (applied > 0) {
    // One summary row for the whole run (mirrors importDetachmentFields).
    await logAuditEvent({
      action: AUDIT_ACTIONS.awol.address_edit,
      metadata: { source: 'bulk_import', import_summary: true, applied, skipped_no_change: skippedNoChange, failed: failed.length },
    })
  }

  return { ok: true, applied, skippedNoChange, unresolved, failed }
}
