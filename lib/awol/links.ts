// lib/awol/links.ts
//
// Shared lookups linking a guard to their AWOL case, plus the pure router that
// picks which awol-notices tab a case lives on. No dedicated case detail page
// exists — links deep-link the relevant list tab (filtered via ?employeeId=).

import { selectInChunks } from '@/lib/supabase/chunked-in'

const AWOL_BASE = '/dashboard/admin/deployment/awol-notices'

export type AwolTab = 'review' | 'active' | 'resolved'

/** Which awol-notices tab a case lives on. Closed → Resolved;
 *  confirmed-open → Active; unconfirmed-open → Review. */
export function awolCaseTab(c: { confirmedAt: string | null; closedAt: string | null }): AwolTab {
  if (c.closedAt) return 'resolved'
  if (c.confirmedAt) return 'active'
  return 'review'
}

/** Deep-link href for a case, routed to the tab it lives on. */
export function awolCaseHref(
  guardId: string,
  c: { confirmedAt: string | null; closedAt: string | null },
): string {
  const q = `?employeeId=${guardId}`
  const tab = awolCaseTab(c)
  if (tab === 'resolved') return `${AWOL_BASE}/resolved${q}`
  if (tab === 'active') return `${AWOL_BASE}/active${q}`
  return `${AWOL_BASE}${q}`
}

/** "2nd notice" — short sequence context for case links. null when the
 *  sequence hasn't started (0) so callers can fall back to their own copy. */
export function formatNoticeSequence(sequence: number): string | null {
  if (!sequence || sequence < 1) return null
  return `${sequence}${['st', 'nd', 'rd', 'th'][Math.min(sequence - 1, 3)]} notice`
}

export type RelatedAwolCase = {
  id: string
  confirmedAt: string | null
  closedAt: string | null
  outcome: string | null
  sequence: number
  isClosed: boolean
}

/** Closed cases older than this no longer get a callout on unrelated
 *  movements — a years-old resolved episode isn't context for a new filing. */
export const CLOSED_CALLOUT_MAX_AGE_DAYS = 60

function withinDays(iso: string | null, now: Date, days: number): boolean {
  if (!iso) return false
  const ageMs = now.getTime() - new Date(iso).getTime()
  return ageMs <= days * 24 * 60 * 60 * 1000
}

/** The open AWOL case for a guard if any; otherwise a closed case, but ONLY
 *  when it is actually related: its closing_movement_id is this movement (the
 *  off-ramp — any age), or it closed within the last 60 days. Without the
 *  bound, every future movement of a guard with ANY historical closed case
 *  would carry an "auto-closed on return" banner forever.
 *  Note: `movementId` is only consulted in the closed-case fallback; it is
 *  ignored when an open case exists. */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
export async function getRelatedAwolCaseForMovement(
  client: any,
  guardId: string,
  movementId: string,
  now: Date,
): Promise<RelatedAwolCase | null> {
  if (!guardId) return null

  const { data: open } = await client
    .from('awol_cases')
    .select('id, confirmed_at, closed_at, outcome, current_notice_sequence')
    .eq('employee_id', guardId)
    .is('closed_at', null)
    .limit(1)
    .maybeSingle()
  if (open) {
    return {
      id: open.id, confirmedAt: open.confirmed_at, closedAt: null, // guaranteed null by the .is('closed_at', null) filter above
      outcome: open.outcome ?? null, sequence: open.current_notice_sequence ?? 0, isClosed: false,
    }
  }

  // No open case — look for a RELATED closed one: this movement's off-ramp
  // case wins (any age); otherwise the most recent close within 60 days.
  const { data: closedRows } = await client
    .from('awol_cases')
    .select('id, confirmed_at, closed_at, outcome, current_notice_sequence, closing_movement_id')
    .eq('employee_id', guardId)
    .not('closed_at', 'is', null)
    .order('closed_at', { ascending: false })
    .limit(5)
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const list = (closedRows ?? []) as any[]
  if (list.length === 0) return null
  const chosen =
    list.find((r) => r.closing_movement_id === movementId) ??
    list.find((r) => withinDays(r.closed_at, now, CLOSED_CALLOUT_MAX_AGE_DAYS))
  if (!chosen) return null
  return {
    id: chosen.id, confirmedAt: chosen.confirmed_at, closedAt: chosen.closed_at,
    outcome: chosen.outcome ?? null, sequence: chosen.current_notice_sequence ?? 0, isClosed: true,
  }
}

export type OpenAwolCaseRef = { id: string; confirmedAt: string | null; sequence: number }

/** Map of guardId → open AWOL case (batch, chunk-safe). For list/tracker pages. */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
export async function getOpenAwolCasesForGuards(client: any, guardIds: string[]): Promise<Map<string, OpenAwolCaseRef>> {
  const map = new Map<string, OpenAwolCaseRef>()
  const ids = Array.from(new Set(guardIds.filter(Boolean)))
  if (ids.length === 0) return map
  const rows = await selectInChunks<{ id: string; employee_id: string; confirmed_at: string | null; current_notice_sequence: number | null }>(
    ids,
    (chunk) => client
      .from('awol_cases')
      .select('id, employee_id, confirmed_at, current_notice_sequence')
      .is('closed_at', null)
      .in('employee_id', chunk),
  )
  for (const r of rows) {
    if (r.employee_id && !map.has(r.employee_id)) {
      map.set(r.employee_id, { id: r.id, confirmedAt: r.confirmed_at, sequence: r.current_notice_sequence ?? 0 })
    }
  }
  return map
}

export type AwolTabHint = { tab: AwolTab; href: string }

/** Where a guard's AWOL case actually lives right now (open case first, else
 *  most-recent closed). Used by the tab pages to rescue a stale deep-link —
 *  e.g. a movement linked /active?employeeId=X but the case has since closed,
 *  so the Active tab points the admin at Resolved instead of a dead end. */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
export async function getAwolTabHintForGuard(client: any, guardId: string): Promise<AwolTabHint | null> {
  if (!guardId) return null

  const { data: open } = await client
    .from('awol_cases')
    .select('id, confirmed_at')
    .eq('employee_id', guardId)
    .is('closed_at', null)
    .limit(1)
    .maybeSingle()
  if (open) {
    const c = { confirmedAt: open.confirmed_at ?? null, closedAt: null }
    return { tab: awolCaseTab(c), href: awolCaseHref(guardId, c) }
  }

  const { data: closed } = await client
    .from('awol_cases')
    .select('id, confirmed_at, closed_at')
    .eq('employee_id', guardId)
    .not('closed_at', 'is', null)
    .order('closed_at', { ascending: false })
    .limit(1)
    .maybeSingle()
  if (!closed) return null
  const c = { confirmedAt: closed.confirmed_at ?? null, closedAt: closed.closed_at }
  return { tab: awolCaseTab(c), href: awolCaseHref(guardId, c) }
}

/**
 * Map of guardId → most recent awol_cases.last_duty_date (open OR closed
 * cases — a cleared case's last-duty fact is still the best out-date evidence
 * for the missing-movement backfill). Newest case first; first-seen wins.
 * Chunked ≤50 per the wide-.in() rule.
 */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
export async function getAwolLastDutyDates(client: any, guardIds: string[]): Promise<Map<string, string>> {
  const map = new Map<string, string>()
  const ids = Array.from(new Set(guardIds.filter(Boolean)))
  if (ids.length === 0) return map
  const rows = await selectInChunks<{ employee_id: string; last_duty_date: string | null; created_at: string }>(
    ids,
    (chunk) => client
      .from('awol_cases')
      .select('employee_id, last_duty_date, created_at')
      .not('last_duty_date', 'is', null)
      .in('employee_id', chunk)
      .order('created_at', { ascending: false }),
  )
  for (const r of rows) {
    if (r.employee_id && r.last_duty_date && !map.has(r.employee_id)) {
      map.set(r.employee_id, r.last_duty_date)
    }
  }
  return map
}
