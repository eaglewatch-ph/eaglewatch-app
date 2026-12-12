import type { AnomalyRule, AnomalyResult, AnomalyItem, AnomalyCtx } from '../types'
import { THRESHOLDS, withinAssessmentWindow } from '../thresholds'
import { phtDayBoundsUtc, addDaysPHT } from '@/lib/datetime/pht'
import { readSoundoffWindow } from '../soundoff-window'
import { readDetachmentsIdNameStatus, readTodaySoundoffs } from '../shared-reads'
import { DETACHMENT_ACTIVE_STATUSES } from '@/lib/detachment-statuses'

/**
 * Pure helper: returns the subset of active detachment IDs that have no
 * sound-off in the given Set (i.e., silent today).
 * @deprecated Prefer silentParticipants — this helper evaluates ALL active
 *   detachments, which over-fires on non-participating sites.
 */
export function silentDetachments(
  activeDetIds: string[],
  soundoffDetIds: Set<string>,
): string[] {
  return activeDetIds.filter((id) => !soundoffDetIds.has(id))
}

/**
 * Pure helper — returns the participating detachment IDs (those that
 * normally report) that have NO sound-off today.
 * "Participating" means they appeared in the trailing-7d soundoff history
 * (they are part of the sound-off system, e.g. McDo / Planet Sports).
 */
export function silentParticipants(
  participantIds: string[],
  todaySoundoffIds: Set<string>,
): string[] {
  return participantIds.filter((id) => !todaySoundoffIds.has(id))
}

// ---------------------------------------------------------------------------
// AnomalyRule
// ---------------------------------------------------------------------------

const EMPTY_OK: AnomalyResult = {
  key: 'silent-detachments',
  label: 'Silent detachments today',
  classification: 'deployment',
  count: 0,
  severity: 'ok',
  items: [],
  drillHref: '/dashboard/admin/anomalies/silent-detachments',
}

const UNAVAILABLE: AnomalyResult = { ...EMPTY_OK, unavailable: true }

export const silentRule: AnomalyRule = {
  key: 'silent-detachments',
  label: 'Silent detachments today',
  classification: 'deployment',

  async compute(ctx: AnomalyCtx): Promise<AnomalyResult> {
    const { supabase, today } = ctx
    // Time-gate: don't assess before mid-morning or after wind-down
    const hourPHT = new Date(Date.now() + 8 * 3600 * 1000).getUTCHours()
    if (!withinAssessmentWindow(hourPHT)) {
      return EMPTY_OK
    }

    // 1. Load all active detachments
    const { data: allDets, error: detError } = await readDetachmentsIdNameStatus(supabase)

    if (detError) return UNAVAILABLE

    const activeStatuses = new Set<string>(DETACHMENT_ACTIVE_STATUSES)
    const activeList: { id: string; name: string }[] = (allDets ?? []).filter((d) => !!d.status && activeStatuses.has(d.status))
    if (activeList.length === 0) return EMPTY_OK

    const activeIdSet = new Set(activeList.map((d) => d.id))
    const nameMap = new Map<string, string>(activeList.map((d) => [d.id, d.name]))

    // 2. Identify "participating" detachments: those with ≥1 sound-off in the
    //    trailing 7 days (they are in the sound-off system). Only active ones count.
    //    Use the shared pre-fetched list from ctx when available — load.ts runs
    //    this scan once for all rules, halving DB round-trips. Fall back to an
    //    own fetch when ctx didn't provide it (scan failed or rule called directly).
    let participantIds: string[]
    if (ctx.soundoffParticipantIds !== undefined) {
      // Shared scan result — filter to active-only here (load.ts doesn't know
      // active dets, so it passes ALL distinct soundoff detachment IDs).
      participantIds = ctx.soundoffParticipantIds.filter((id) => activeIdSet.has(id))
    } else {
      const historyStartDate = addDaysPHT(today, -THRESHOLDS.soundoffHistoryDays)
      const { gteUtc: historyGte } = phtDayBoundsUtc(historyStartDate)

      const { data: historySoundoffs, error: histError } =
        await readSoundoffWindow<{ detachment_id: string | null }>(supabase, 'detachment_id', historyGte)

      if (histError) return UNAVAILABLE

      participantIds = Array.from(
        new Set<string>(
          (historySoundoffs ?? [])
            .map((r: { detachment_id: string | null }) => r.detachment_id)
            .filter((id: string | null): id is string => id !== null && activeIdSet.has(id)),
        ),
      )
    }

    if (participantIds.length === 0) return EMPTY_OK

    // 3. Today's sound-off set (distinct detachment_ids)
    const { data: todaySoundoffs, error: soError } = await readTodaySoundoffs(supabase, today)

    if (soError) return UNAVAILABLE

    const todaySoundoffSet = new Set<string>(
      (todaySoundoffs ?? [])
        .map((r: { detachment_id: string | null }) => r.detachment_id)
        .filter((id): id is string => id !== null),
    )

    // 4. Silent = participating active detachments with no sound-off today
    const silentIds = silentParticipants(participantIds, todaySoundoffSet)

    const items: AnomalyItem[] = silentIds.map((id) => ({
      id,
      name: nameMap.get(id) ?? 'Detachment',
      subText: 'No sound-off today (normally reports)',
      href: '/dashboard/admin/anomalies/silent-detachments',
      mapHref: `/dashboard/admin/clients/detachments?view=map&lens=workforce&focus=${id}`,
      severity: 'danger',
    }))

    const count = items.length
    const severity = count > 0 ? 'danger' : 'ok'

    return {
      key: 'silent-detachments',
      label: 'Silent detachments today',
      classification: 'deployment',
      count,
      severity,
      items,
      drillHref: '/dashboard/admin/anomalies/silent-detachments',
    }
  },
}
