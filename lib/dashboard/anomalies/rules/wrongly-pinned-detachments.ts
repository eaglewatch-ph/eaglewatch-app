import type { AnomalyRule, AnomalyResult, AnomalyItem } from '../types'
import {
  getWronglyPinnedDetachments,
  describePinError,
  severityForPinError,
} from '@/lib/dashboard/wrongly-pinned'

const KEY = 'wrongly-pinned-detachments'
const LABEL = 'Sites pinned in the wrong place'
const DRILL = '/dashboard/admin/anomalies/wrongly-pinned-detachments'
const CLASSIFICATION = 'operations' as const

/**
 * Detachments whose stored coordinates are wrong — every guard who files there
 * stands together, kilometres from the pin.
 *
 * The mirror image of `gps-misfiled-soundoffs`, and the reason that rule can be
 * trusted: the two failures are indistinguishable row by row, so this one owns
 * the store-level test and the misfile rule suppresses whatever it confirms.
 * Repair here is a `detachments` fix — **never** touch the sound-offs, or real
 * duty gets moved to a store the guards were never at.
 *
 * A wrong pin is not cosmetic. At the misfile card's own distance floor it
 * manufactures false misfile clusters AND fires the sound-off form's
 * "you are N km from your post" warning at an innocent guard every shift.
 */
export const wronglyPinnedDetachmentsRule: AnomalyRule = {
  key: KEY,
  label: LABEL,
  classification: CLASSIFICATION,

  async compute({ supabase }): Promise<AnomalyResult> {
    let rows
    try {
      rows = await getWronglyPinnedDetachments(supabase)
    } catch {
      return {
        key: KEY,
        label: LABEL,
        classification: CLASSIFICATION,
        count: 0,
        severity: 'ok',
        items: [],
        drillHref: DRILL,
        unavailable: true,
      }
    }

    const items: AnomalyItem[] = rows.map((r) => ({
      id: r.detachment_id,
      name: r.detachment_name || '(unnamed site)',
      // Straight to the geocoding page with this site picked: the one place its
      // pin can be moved (the profile has no pin field).
      href: `/dashboard/admin/clients/detachments/geocoding?site=${r.detachment_id}`,
      subText: describePinError(r),
      severity: severityForPinError(r),
    }))

    const count = items.length
    const confirmed = rows.filter((r) => r.confirmed).length
    const danger = items.filter((i) => i.severity === 'danger').length

    return {
      key: KEY,
      label: LABEL,
      classification: CLASSIFICATION,
      count,
      severity: danger > 0 ? 'danger' : count > 0 ? 'warn' : 'ok',
      items,
      drillHref: DRILL,
      subtitle:
        count === 0
          ? undefined
          : danger > 0
            ? `${danger} off by 10 km or more — fix the site's coordinates, not the sound-offs`
            : `${confirmed} confirmed — fix the site's coordinates, not the sound-offs`,
    }
  },
}
