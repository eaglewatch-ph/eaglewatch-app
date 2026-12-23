// lib/offline/offline-search.ts
// Offline tokenized search over the IDB picker cache (spec §7.2). Mirrors the
// server search (lib/employee-search.ts / lib/detachment-search.ts) so offline
// match behavior == online: same tokenizers, same status/type/client filters,
// same name-first→code→prev-code ordering, same default limit. Returns the
// identical DetachmentSearchResult / EmployeeSearchResult shapes. Never throws
// (idbGetAll degrades to []).

import { idbGetAll, idbTransaction } from '@/lib/offline/idb'
import { localSessionUser } from '@/lib/offline/local-session'
import { EMPLOYEES_OWNER_META_KEY } from '@/lib/offline/employees-owner'
import { tokenizeDetachmentSearch } from '@/lib/detachment-search-tokens'
import { tokenizeEmployeeSearch } from '@/lib/employee-search-tokens'
import { EMPLOYEE_INACTIVE_STATUSES, EMPLOYEE_TRAINING_ONLY_STATUSES } from '@/lib/employee-statuses'
import type { DetachmentSearchResult, DetachmentSearchOpts } from '@/lib/detachment-search'
import type { EmployeeSearchResult, EmployeeSearchOpts } from '@/lib/employee-search'
import type { CachedDetachment, CachedEmployee } from '@/lib/offline/seed-readers'

const DEFAULT_LIMIT = 20

// The tokenizers escape %/_ for SQL ilike (\% \_). Offline we use JS
// String.includes(), so undo that escaping before matching.
function unescapeToken(t: string): string {
  return t.replace(/\\([%_])/g, '$1')
}

function stripDetachment(r: CachedDetachment): DetachmentSearchResult {
  return { id: r.id, name: r.name, city: r.city, area: r.area, status: r.status, client_name: r.client_name }
}

function stripEmployee(r: CachedEmployee): EmployeeSearchResult {
  return {
    id: r.id, full_name: r.full_name, position: r.position, guard_code: r.guard_code,
    status: r.status, photo_url: r.photo_url, detachment_id: r.detachment_id, detachment_name: r.detachment_name,
  }
}

export async function searchDetachmentsOffline(
  q: string,
  opts: DetachmentSearchOpts = {},
): Promise<DetachmentSearchResult[]> {
  const tokens = tokenizeDetachmentSearch(q).map(unescapeToken)
  if (tokens.length === 0) return []
  const limit = opts.limit ?? DEFAULT_LIMIT
  const rows = await idbGetAll<CachedDetachment>('detachments')

  const matched = rows.filter((r) => {
    // status filter — mirrors applyFilters in lib/detachment-search.ts
    if (opts.statusIn && opts.statusIn.length > 0) {
      if (!r.status || !opts.statusIn.includes(r.status)) return false
    } else if (opts.activeOnly !== false) {
      if (r.status === 'terminated') return false
    }
    if (opts.clientId && r.client_id !== opts.clientId) return false
    if (opts.area && r.area !== opts.area) return false
    // Area IS applied offline (cached rows carry it). excludeIds / onlyTopLevel / notMainOffice are NOT applied offline:
    // the cached detachment rows carry no parent_detachment_id or is_main_office, and the detachments_pool_integrity
    // trigger refuses a bad link on save.
    // every token must hit name / city / area / client_name
    return tokens.every(
      (t) =>
        r.name_lc.includes(t) ||
        (r.city ?? '').toLowerCase().includes(t) ||
        (r.area ?? '').toLowerCase().includes(t) ||
        (r.client_name ?? '').toLowerCase().includes(t),
    )
  })

  matched.sort((a, b) => a.name.localeCompare(b.name))
  return matched.slice(0, limit).map(stripDetachment)
}

/**
 * The roster rows and the owner stamp, read in ONE readonly transaction over both stores, so the
 * pair is a single snapshot: separate reads cannot tell that another account's roster was committed
 * and then replaced by this account's again between them. `undefined` = could not be read.
 */
async function readEmployeesSnapshot(): Promise<{ owner: string | null; rows: CachedEmployee[] } | undefined> {
  return idbTransaction<{ owner: string | null; rows: CachedEmployee[] }>(
    ['meta', 'employees'],
    (tx, done) => {
      const ownerReq = tx.objectStore('meta').get(EMPLOYEES_OWNER_META_KEY)
      ownerReq.onsuccess = () => {
        const row = ownerReq.result as { value?: unknown } | undefined
        const owner = typeof row?.value === 'string' ? row.value : null
        const rowsReq = tx.objectStore('employees').getAll()
        rowsReq.onsuccess = () => done({ owner, rows: rowsReq.result as CachedEmployee[] })
      }
    },
    'readonly',
  )
}

/**
 * The cached employee roster, but only for the user the session cookie names RIGHT NOW (A0).
 * The roster is per-user (names, guard codes); every reader goes through here, never through
 * `idbGetAll('employees')` (the employees-reader ratchet enforces it). The seeder commits clear +
 * rows + stamp atomically, and the rows and the stamp are read here in one readonly transaction, so
 * they are one snapshot (no commit, nor an A -> B -> A pair of them, can land between the two); the
 * cookie is read last and must name the snapshot's owner.
 */
export async function readAdmittedEmployees(): Promise<CachedEmployee[]> {
  const snapshot = await readEmployeesSnapshot()
  if (!snapshot || snapshot.owner === null) return []
  const session = localSessionUser()
  return session.kind === 'user' && session.id === snapshot.owner ? snapshot.rows : []
}

/** Status + type + detachment filters — mirrors applyFilters in lib/employee-search.ts. */
function isEligibleEmployee(r: CachedEmployee, opts: EmployeeSearchOpts): boolean {
  // Training-only identities (office staff) never appear in any picker, whatever activeOnly or statusIn say.
  if (r.status && (EMPLOYEE_TRAINING_ONLY_STATUSES as readonly string[]).includes(r.status)) return false
  if (opts.statusIn && opts.statusIn.length > 0) {
    if (!r.status || !opts.statusIn.includes(r.status)) return false
  } else if (opts.activeOnly !== false) {
    if (r.status && (EMPLOYEE_INACTIVE_STATUSES as readonly string[]).includes(r.status)) return false
  }
  if (opts.employeeTypes && opts.employeeTypes.length > 0) {
    if (!r.employee_type || !opts.employeeTypes.includes(r.employee_type)) return false
  }
  if (opts.detachmentId && r.detachment_id !== opts.detachmentId) return false
  // A row saved before the flag was cached has no field: it may be a placeholder, so only an explicit false passes.
  if (opts.excludePlaceholders && r.is_placeholder !== false) return false
  return true
}

export async function searchEmployeesOffline(
  q: string,
  opts: EmployeeSearchOpts = {},
): Promise<EmployeeSearchResult[]> {
  const trimmed = q.trim()
  // The picker's "Recently filed for" check (#310): an empty query with ids is an id lookup under the same filters, as online. The saved roster
  // is already the signed-in user's own slice (a supervisor's detachments), so the online supervisor scope needs no extra rule here.
  if (trimmed.length === 0 && opts.ids && opts.ids.length > 0) {
    const byId = new Map((await readAdmittedEmployees()).map((r) => [r.id, r]))
    const out: CachedEmployee[] = []
    for (const id of opts.ids) {
      const r = byId.get(id)
      if (!r || out.includes(r)) continue
      if (isEligibleEmployee(r, opts)) out.push(r)
    }
    return out.slice(0, opts.limit ?? opts.ids.length).map(stripEmployee)
  }
  if (trimmed.length < 2) return []
  const limit = opts.limit ?? DEFAULT_LIMIT
  const nameTokens = tokenizeEmployeeSearch(trimmed).map(unescapeToken).map((t) => t.toLowerCase())
  const looksLikeCode = /^[A-Za-z0-9._-]+$/.test(trimmed)
  const codeLc = trimmed.toLowerCase()
  const rows = await readAdmittedEmployees()

  const eligible = rows.filter((r) => isEligibleEmployee(r, opts))

  const byName = (a: CachedEmployee, b: CachedEmployee) => a.name_lc.localeCompare(b.name_lc)

  const nameMatches =
    nameTokens.length > 0
      ? eligible.filter((r) => nameTokens.every((t) => r.name_lc.includes(t))).sort(byName)
      : []
  const codeMatches = looksLikeCode
    ? eligible.filter((r) => (r.guard_code ?? '').toLowerCase().startsWith(codeLc)).sort(byName)
    : []
  const prevCodeMatches = looksLikeCode
    ? eligible.filter((r) => (r.previous_guard_codes ?? []).some((c) => c.toLowerCase() === codeLc)).sort(byName)
    : []

  // Merge: dedupe by id, name results first, then current-code, then prev-code.
  const seen = new Set<string>()
  const merged: CachedEmployee[] = []
  for (const r of [...nameMatches, ...codeMatches, ...prevCodeMatches]) {
    if (seen.has(r.id)) continue
    seen.add(r.id)
    merged.push(r)
    if (merged.length >= limit) break
  }
  return merged.map(stripEmployee)
}
