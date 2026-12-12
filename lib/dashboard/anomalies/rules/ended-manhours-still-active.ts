// lib/dashboard/anomalies/rules/ended-manhours-still-active.ts
//
// Active stores whose authorized manhours have all ended (docs/superpowers/plans/2026-11-10-auto-close-ended-stores.md, T6).
// Two kinds of item, both from loadEndedStores (the SAME reader the nightly auto-close job uses):
//   - held stores: the job will NOT close them yet; subText is the plain-English reason (holdReasonText).
//   - close-ready stores: the job would close them; subText says whether that happens tonight, depends on the kill switch.
//
// Client choice: the nightly job reads with the service role, so this rule does too. A session client would be narrowed
// by the viewer's RLS (employees / payroll batches), which could turn "3 guards still posted" into "closes tonight".
// The audience is unchanged from mistagged-single-post (classification 'operations'; the drill page is requireAdmin()),
// and the store names shown are what the store profile (also requireAdmin()) shows any admin.

import type { AnomalyRule, AnomalyResult, AnomalyItem } from '../types'
import type { Severity } from '../thresholds'
import { createAdminClient } from '@/lib/supabase/admin'
import { loadEndedStores, holdReasonText, type AutoCloseHoldKey } from '@/lib/detachments/auto-close'
import { readAutoCloseEnabled, type AutoCloseSetting } from '@/lib/detachments/auto-close-settings'
import { checkAutoCloseReadiness, type AutoCloseReadiness } from '@/lib/detachments/auto-close-readiness'
import { formatShortDatePHT } from '@/lib/datetime/pht'

export const ENDED_MANHOURS_KEY = 'ended-manhours-still-active'
const KEY = ENDED_MANHOURS_KEY
const LABEL = 'Active store, authorized manhours ended'
const DRILL = '/dashboard/admin/anomalies/ended-manhours-still-active'
const CLASSIFICATION = 'operations' as const

/** Holds that mean real people are still tied to the store: these need an admin to act, so they rank above the rest. */
const HIGH_HOLDS: ReadonlySet<AutoCloseHoldKey> = new Set(['guards_posted', 'guard_on_loan', 'movement_disputed', 'incoming'])

/**
 * PURE: "Manhours ended Oct 25, 2026 · closes automatically tonight" and its variants. "Tonight" only when the kill switch is on AND the
 * runner's deployment prerequisites hold (R13-S1); a paused or unverifiable runner never gets the promise.
 */
export function closeReadyText(lastEnd: string, setting: AutoCloseSetting, readiness: AutoCloseReadiness): string {
  const head = `Manhours ended ${formatShortDatePHT(lastEnd, { year: true })}`
  if (!setting.ok) return `${head} · ready to close`
  if (!setting.enabled) return `${head} · automatic closing is switched off`
  if (readiness.ok) return `${head} · closes automatically tonight`
  if (readiness.reason === 'not_upgraded') return `${head} · ready to close; automatic closing is paused until the database update is installed`
  if (readiness.reason === 'writer_guard_missing') return `${head} · ready to close; automatic closing is paused until the closed-store protection for guard moves is installed`
  return `${head} · ready to close`
}

const href = (id: string) => `/dashboard/admin/clients/detachments/${id}`

export const endedManhoursStillActiveRule: AnomalyRule = {
  key: KEY,
  label: LABEL,
  classification: CLASSIFICATION,

  async compute({ today }): Promise<AnomalyResult> {
    let sb: ReturnType<typeof createAdminClient>
    let ended: Awaited<ReturnType<typeof loadEndedStores>>
    let setting: AutoCloseSetting
    try {
      sb = createAdminClient()
      ;[ended, setting] = await Promise.all([loadEndedStores(sb, today), readAutoCloseEnabled(sb)])
    } catch {
      // Could not check: never "clear".
      return { key: KEY, label: LABEL, classification: CLASSIFICATION, count: 0, severity: 'ok', items: [], drillHref: DRILL, unavailable: true }
    }

    // Only worth asking when the answer can change a line: something is close-ready and the switch is on (else the text ignores it).
    // Fail closed: a check that throws is "unverified", never "tonight".
    let readiness: AutoCloseReadiness = { ok: false, reason: 'unverified' }
    if (ended.close.length > 0 && setting.ok && setting.enabled) {
      try { readiness = await checkAutoCloseReadiness(sb) } catch { /* keep unverified */ }
    }

    const held: AnomalyItem[] = ended.held.map((h) => ({
      id: h.id,
      name: h.name || '(unnamed store)',
      href: href(h.id),
      subText: holdReasonText(h),
      severity: HIGH_HOLDS.has(h.reason) ? 'danger' : 'warn',
    }))
    const ready: AnomalyItem[] = ended.close.map((c) => ({
      id: c.id,
      name: c.name || '(unnamed store)',
      href: href(c.id),
      subText: closeReadyText(c.lastEnd, setting, readiness),
      severity: 'warn',
    }))

    const rank = (s: Severity) => (s === 'danger' ? 0 : 1)
    const items = [...held, ...ready].sort((a, b) => rank(a.severity) - rank(b.severity) || a.name.localeCompare(b.name))

    const count = items.length
    const severity: Severity = items.some((i) => i.severity === 'danger') ? 'danger' : count > 0 ? 'warn' : 'ok'
    return {
      key: KEY, label: LABEL, classification: CLASSIFICATION, count, severity, items, drillHref: DRILL,
      subtitle: count > 0 ? 'Stores still marked active after their last authorized manhours day' : undefined,
    }
  },
}
