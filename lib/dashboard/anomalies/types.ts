import type { SupabaseClient } from '@supabase/supabase-js'
import type { AdminAccess } from '@/lib/admin-rbac/access'
import type { AdminClassification } from '@/lib/admin-rbac/sections'
import type { Severity } from './thresholds'

export type AnomalyItem = {
  id: string
  name: string
  subText?: string
  href: string
  /** Optional deep-link into the workforce map (focuses this detachment's pin). */
  mapHref?: string
  severity: Severity
  /** Set by training-refresher rule: guard would be locked under current retro enforcement. */
  wouldLock?: boolean
}

export type AnomalyResult = {
  key: string
  label: string
  count: number
  severity: Severity
  items: AnomalyItem[]
  drillHref: string
  classification: AdminClassification
  unavailable?: boolean
  /** The rule ran for some of its subjects but not all (a read failed for the rest). The items shown are real, but
   *  the list is incomplete and a count of 0 is NOT a clear. The subtitle names who couldn't be checked. */
  partial?: boolean
  /** Optional subtitle shown below the label in AnomaliesCard and on the drill page. */
  subtitle?: string
  /** Subtitle color. 'danger' (default) = red for warnings; 'info' = muted grey
   *  for reassuring/informational subtitles (e.g. "last nudged 3h ago"). */
  subtitleTone?: 'danger' | 'info'
}

/**
 * Context passed to each anomaly rule's compute() function.
 *
 * `soundoffParticipantIds` — optional pre-fetched list of distinct detachment
 * IDs that appeared in the trailing-7d guard_soundoffs history. When present,
 * silentRule and understaffedRule skip their own identical scan and use this
 * shared result instead. undefined (not []) signals "scan unavailable" — each
 * rule falls back to its own query in that case, preserving the existing
 * UNAVAILABLE-on-error behavior.
 */
export type AnomalyCtx = {
  supabase: SupabaseClient
  today: string
  soundoffParticipantIds?: string[]
  /** The request instant (getRequestNow()). Optional on the shared type: ~35 drill pages call other rules'
   *  compute() without it. A rule that needs "now" narrows it to required in its own signature. */
  nowMs?: number
}

export type AnomalyRule = {
  key: string
  label: string
  classification: AdminClassification
  /** Further classifications whose admins also see the card (the result still carries `classification`). For a card
   *  whose audience spans two classifications, e.g. one matching a notification-registry audience. */
  alsoVisibleTo?: readonly AdminClassification[]
  /** Shown to super admins only — for a card whose drill-down page is itself
   *  super-admin only (a department manager would otherwise get a dead link). */
  superAdminOnly?: boolean
  /** Extra visibility test, consulted after classification/superAdminOnly. Use for a card whose drill-down is gated
   *  by something richer than a classification, and/or whose rule reads with the service role. Unlike superAdminOnly
   *  it admits every viewer the predicate admits. */
  visibleWhen?: (access: AdminAccess | null) => boolean
  compute(ctx: AnomalyCtx): Promise<AnomalyResult>
}
