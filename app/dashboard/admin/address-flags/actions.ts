'use server'

// HR's address actions (the Address flags tab and /dashboard/admin/address-flags share them). "HR" = ANY active admin-tier account (owner 2026-12-05):
// no section check, so an admin whose classification restricts Deployment can rule. Everything else is refused before any database call.
// The decision itself, its notices and its audit row are ONE SQL function each; this file authenticates, maps the answer to a plain sentence and
// repaints. Every export here is a remotely callable action.
import { revalidatePath } from 'next/cache'
import { getAdminAccess } from '@/lib/admin-rbac/access'
import { createAdminClient } from '@/lib/supabase/admin'
import { isUuid } from '@/lib/uuid'
import { gate, rateLimitError } from '@/lib/rate-limit/wrap'
import { loadAddressCheckHistory } from '@/lib/accessibility/address-check/hr-loader'
import type { HistoryEvent } from '@/lib/accessibility/address-check/status'
import { BUSY, NOT_ADMIN, SAVE_FAILED, isBusy, sentenceForCode, type CaseRuling, type DirectRuling } from './messages'

type Addr = { street: string | null; barangay: string | null; city: string | null }

const TAB_PATH = '/dashboard/admin/deployment/accessibility'
const PAGE_PATH = '/dashboard/admin/address-flags'


/** Active admin tier only. `profileReadFailed` reads as roles [] too, but is retryable. */
async function requireHr(): Promise<{ userId: string } | { error: string }> {
  const access = await getAdminAccess()
  if (!access) return { error: 'You are signed out. Sign in again.' }
  if (access.profileReadFailed) return { error: SAVE_FAILED }
  if (!access.isAdmin || !access.isActive) return { error: NOT_ADMIN }
  // Same limiter the sibling admin write actions use (withRateLimit(null) = default_server_action): a looped POST cannot hammer the decision functions.
  const limit = await gate('default_server_action', `user:${access.userId}`, { userId: access.userId })
  if (!limit.allowed) return { error: rateLimitError(limit, 'default_server_action').message }
  return { userId: access.userId }
}

function cleanAddr(a: Addr | undefined): Addr | null {
  if (!a || typeof a !== 'object') return null
  const f = (v: unknown) => (typeof v === 'string' ? v : null)
  return { street: f(a.street), barangay: f(a.barangay), city: f(a.city) }
}

const CASE_RULINGS: readonly string[] = ['keep_old', 'accept_flagged', 'typed', 'address_correct']
const DIRECT_RULINGS: readonly string[] = ['confirm', 'keep_old', 'typed']

type RpcAnswer = { ok?: boolean; code?: string }

async function callDecision(fn: string, args: Record<string, unknown>): Promise<{ ok: true } | { error: string }> {
  const admin = createAdminClient()
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const { data, error } = await (admin as any).rpc(fn, args)
  if (error) {
    console.error('[accessibility/address-check] HR decision failed', { fn, code: error.code })
    return { error: isBusy(error.code) ? BUSY : SAVE_FAILED }
  }
  const r = (data ?? {}) as RpcAnswer
  if (r.ok === true) return { ok: true }
  return { error: sentenceForCode(r.code) }
}

function repaint() {
  revalidatePath(TAB_PATH)
  revalidatePath(PAGE_PATH)
}

/** HR rules on an OPEN flag. `expected` = the address on file as shown on the page (field by field; the database refuses when it changed). */
export async function ruleAddressCase(input: {
  caseId: string; ruling: CaseRuling; expected: Addr; street?: string; barangay?: string; city?: string
}): Promise<{ ok: true } | { error: string }> {
  const who = await requireHr()
  if ('error' in who) return who
  const expected = cleanAddr(input?.expected)
  if (!isUuid(input?.caseId) || !CASE_RULINGS.includes(input?.ruling) || !expected) return { error: 'Something is missing. Refresh the page and try again.' }
  const typed = input.ruling === 'typed'
  const res = await callDecision('accessibility_address_rule', {
    p_case_id: input.caseId, p_actor_user_id: who.userId, p_ruling: input.ruling,
    p_expected_street: expected.street, p_expected_barangay: expected.barangay, p_expected_city: expected.city,
    p_street: typed ? input.street ?? null : null, p_barangay: typed ? input.barangay ?? null : null, p_city: typed ? input.city ?? null : null,
  })
  if ('ok' in res) repaint()
  return res
}

/** HR decides an update no supervisor handled (waiting, nobody to check it or overdue): confirm it, put the old address back, or type the right one. */
export async function hrDecideAddress(input: {
  checkId: string; version: number; ruling: DirectRuling; expected: Addr; street?: string; barangay?: string; city?: string
}): Promise<{ ok: true } | { error: string }> {
  const who = await requireHr()
  if ('error' in who) return who
  const expected = cleanAddr(input?.expected)
  if (!isUuid(input?.checkId) || !DIRECT_RULINGS.includes(input?.ruling) || !expected || !Number.isInteger(input?.version)) {
    return { error: 'Something is missing. Refresh the page and try again.' }
  }
  const typed = input.ruling === 'typed'
  const res = await callDecision('accessibility_address_hr_decide', {
    p_check_id: input.checkId, p_expected_version: input.version, p_actor_user_id: who.userId, p_ruling: input.ruling,
    p_expected_street: expected.street, p_expected_barangay: expected.barangay, p_expected_city: expected.city,
    p_street: typed ? input.street ?? null : null, p_barangay: typed ? input.barangay ?? null : null, p_city: typed ? input.city ?? null : null,
  })
  if ('ok' in res) repaint()
  return res
}

/** The address-check history of one guard, for the ruling dialog (no address, no note in it). */
export async function loadAddressHistory(input: { employeeId: string }): Promise<{ ok: true; events: HistoryEvent[] } | { error: string }> {
  const who = await requireHr()
  if ('error' in who) return who
  if (!isUuid(input?.employeeId)) return { error: 'Guard not found.' }
  const events = await loadAddressCheckHistory(createAdminClient(), input.employeeId)
  if (!events) return { error: "Couldn't load the history." }
  return { ok: true, events }
}
