// Shift-time changes made by an SA or an unknown account that no admin has looked at yet (last 30 days). SAs save duty-shift
// times directly; the Shift-time changes page (default filter = Needs review) is where an admin marks them reviewed. "Needs
// review" is the shared rule in lib/shift-audit (SA / unknown-account changer, no review row) - one rule, no SQL copy; the
// lean counter is parity-tested against the page loader.
import type { AnomalyRule, AnomalyResult } from '../types'
import { canViewSection } from '@/lib/admin-rbac/access'
import { SHIFT_FEED_DEFAULT_DAYS } from '@/lib/shift-audit/shift-change-feed'
import { countShiftChangesNeedingReview, type ShiftChangesNeedingReview } from '@/lib/shift-audit/needs-review-count'

const KEY = 'shift-changes-to-review'
const LABEL = 'Shift-time changes to review'
const CLASSIFICATION = 'operations' as const
const DRILL = '/dashboard/admin/clients/idof/shift-changes'
const WINDOW_TEXT = `Last ${SHIFT_FEED_DEFAULT_DAYS} days`

const EMPTY_OK: AnomalyResult = { key: KEY, label: LABEL, classification: CLASSIFICATION, count: 0, severity: 'ok', items: [], drillHref: DRILL }

export const shiftChangesToReviewRule: AnomalyRule = {
  key: KEY,
  label: LABEL,
  classification: CLASSIFICATION,
  // Same audience as the detachment.shift_time_changed notice (operations + deployment admins/managers), so whoever gets
  // the notice also sees the card.
  alsoVisibleTo: ['deployment'],
  // The drill page sits behind requireAdminSection('clients'): hide the card from an admin whose restrictions cover it.
  visibleWhen: (access) => canViewSection(access, 'clients'),

  async compute({ supabase, today }): Promise<AnomalyResult> {
    let found: ShiftChangesNeedingReview
    try {
      found = await countShiftChangesNeedingReview(supabase, today)
    } catch {
      // The loader rejects with raw PostgREST error objects as well as Errors: any rejection means "could not check", never "clear".
      return { ...EMPTY_OK, unavailable: true }
    }
    const { count, truncated } = found
    // Nothing found: no card, even on a capped scan (never "0+" - the page words that case itself).
    if (count === 0) return EMPTY_OK
    const countText = `${truncated ? 'at least ' : ''}${count}`
    return {
      ...EMPTY_OK,
      count,
      severity: 'warn',
      items: [{
        id: KEY,
        name: `${countText} shift-time change${count === 1 ? '' : 's'} by SAs or unknown accounts not reviewed yet`,
        subText: truncated
          ? `${WINDOW_TEXT}; only the newest changes were scanned. Open the page and mark them reviewed.`
          : `${WINDOW_TEXT}. Open the page and mark them reviewed.`,
        href: DRILL,
        severity: 'warn',
      }],
      subtitle: WINDOW_TEXT,
    }
  },
}
