'use server'

// "Edits made by this account" in the Manage Users sheet (#3136): the first page and every "Show older" call this one action. A thin
// wrapper like the Edit history's own: the audience gate (requireAdmin + canViewSection('human-resources')) lives inside
// readAccountEditHistory and throws on denial BEFORE any privileged client exists, so a viewer without the Human Resources section gets
// nothing here whatever the sheet rendered. The cursor comes from the browser, so it is validated before it can reach a PostgREST filter.
import { requireUser } from '@/lib/auth'
import { gate, rateLimitError } from '@/lib/rate-limit/wrap'
import { readAccountEditHistory, type AccountEditHistoryPage } from '@/lib/employees/edit-history'
import { parseCursor } from '@/lib/employees/edit-history-pure'
import { isUuid } from '@/lib/uuid'

const LOAD_FAILED = { error: "Couldn't load the edits made by this account — reload and try again." } as const

// authz-ok: delegates to readAccountEditHistory in lib/employees/edit-history.ts, which calls requireAdmin + isAdmin + canViewSection('human-resources') before any privileged client
export async function loadAccountEditHistory(
  accountId: string,
  cursor: { changedAt: string; id: number } | null,
): Promise<Extract<AccountEditHistoryPage, { ok: true }> | { error: string }> {
  // Signed-out rejects (the client shows the signed-out note); then the per-user cap, like the Edit history's "Show older".
  const user = await requireUser({ signedOut: 'throw' })
  // The id is browser-supplied and gate() writes it to audit_log.resource_id on a denial: only a real UUID gets that far.
  if (!isUuid(accountId)) return LOAD_FAILED
  const limit = await gate('default_server_action', `user:${user.id}`, { userId: user.id, resourceType: 'employee_edit_history', resourceId: accountId })
  if (!limit.allowed) return { error: rateLimitError(limit, 'default_server_action').message }
  let parsed = null
  if (cursor !== null) {
    parsed = parseCursor(cursor)
    // A malformed cursor is refused (never silently restarted from the top, which would repeat entries).
    if (!parsed) return LOAD_FAILED
  }
  const page = await readAccountEditHistory(accountId, { cursor: parsed })
  return page.ok ? page : LOAD_FAILED
}
