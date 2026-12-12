'use server'

// "Show older" / "Show system bookkeeping" for the Edit history list (#2746). A thin wrapper: the audience gate (requireAdmin +
// canViewSection('human-resources')) lives inside readEmployeeEditHistory and throws on denial BEFORE any privileged client
// exists (h13), so this action does not widen it into a result. The cursor comes from the browser, so it is validated here
// (timestamptz text + positive integer id) before it can reach a PostgREST filter.
import { requireUser } from '@/lib/auth'
import { gate, rateLimitError } from '@/lib/rate-limit/wrap'
import { readEmployeeEditHistory, type EditHistoryPage } from '@/lib/employees/edit-history'
import { parseCursor } from '@/lib/employees/edit-history-pure'
import { isUuid } from '@/lib/uuid'

const LOAD_FAILED = { error: "Couldn't load more edit history — reload and try again." } as const

// authz-ok: delegates to readEmployeeEditHistory in lib/employees/edit-history.ts, which calls requireAdmin + isAdmin + canViewSection('human-resources') before any privileged client
export async function loadOlderEmployeeEditHistory(
  employeeId: string,
  cursor: { changedAt: string; id: number } | null,
  bookkeeping: boolean,
): Promise<Extract<EditHistoryPage, { ok: true }> | { error: string }> {
  // Signed-out rejects (the client shows the signed-out note); then the per-user paging cap, like the other admin read-more actions.
  const user = await requireUser({ signedOut: 'throw' })
  // The id is browser-supplied and gate() writes it to audit_log.resource_id on a denial: only a real UUID gets that far.
  if (!isUuid(employeeId)) return LOAD_FAILED
  const limit = await gate('default_server_action', `user:${user.id}`, { userId: user.id, resourceType: 'employee_edit_history', resourceId: employeeId })
  if (!limit.allowed) return { error: rateLimitError(limit, 'default_server_action').message }
  let parsed = null
  if (cursor !== null) {
    parsed = parseCursor(cursor)
    // A malformed cursor is refused (never silently restarted from the top, which would repeat entries).
    if (!parsed) return LOAD_FAILED
  }
  const page = await readEmployeeEditHistory(employeeId, { cursor: parsed, bookkeeping: bookkeeping === true })
  return page.ok ? page : LOAD_FAILED
}
