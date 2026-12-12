// Only IDOF-covered, sound-off-participating active detachments are evaluated.
// "Participating" = sounded off in the trailing 7 days (they use the sound-off
// system). Detachments with no recent sound-off history (e.g. non-McDo sites)
// are skipped to avoid a wall of false red.
// Detachments with neither an IDOF row covering today nor a saved guard count are
// also skipped — there is no authoritative authorized headcount to compare against.
// An active store no permanent IDOF covers is judged on its saved ds_count/ns_count
// (the count ledger, CLAUDE.md invariant #3).
// NOTE (v1 limitation): the participation check uses a single trailing-7d
// window shared across all shifts. A future refinement could scope by
// DS/NS shift schedule per detachment.

import type { AnomalyRule, AnomalyResult, AnomalyItem, AnomalyCtx } from '../types'
import { THRESHOLDS, withinAssessmentWindow } from '../thresholds'
import { authorizedGdsForDateWithTemp, countLedgerForStore } from '@/app/dashboard/admin/master-lists/stores/duty-utils'
import { loadPermanentCoverage } from '@/lib/idof/permanent-coverage'
import { selectAllInChunks } from '@/lib/supabase/chunked-in'
import { phtDayBoundsUtc, addDaysPHT } from '@/lib/datetime/pht'
import type { IdofEntry } from '@/types/master-lists'
import { readSoundoffWindow } from '../soundoff-window'
import { readDetachmentsIdNameStatus, readIdofValidOn, readTodaySoundoffs } from '../shared-reads'
import { DETACHMENT_ACTIVE_STATUSES } from '@/lib/detachment-statuses'

/**
 * Pure helper — returns true when a detachment is understaffed.
 * Returns false when authorized is 0/unknown (no authoritative count to compare).
 */
export function isUnderstaffed(present: number, authorized: number): boolean {
  return authorized > 0 && present < authorized
}

// ---------------------------------------------------------------------------
// AnomalyRule
// ---------------------------------------------------------------------------

const EMPTY_OK: AnomalyResult = {
  key: 'understaffed',
  label: 'Understaffed detachments',
  classification: 'deployment',
  count: 0,
  severity: 'ok',
  items: [],
  drillHref: '/dashboard/admin/anomalies/understaffed',
}

const UNAVAILABLE: AnomalyResult = { ...EMPTY_OK, unavailable: true }

export const understaffedRule: AnomalyRule = {
  key: 'understaffed',
  label: 'Understaffed detachments',
  classification: 'deployment',

  async compute(ctx: AnomalyCtx): Promise<AnomalyResult> {
    const { supabase, today } = ctx
    // Time-gate: don't assess before mid-morning or after wind-down
    const hourPHT = new Date(Date.now() + 8 * 3600 * 1000).getUTCHours()
    if (!withinAssessmentWindow(hourPHT)) {
      return EMPTY_OK
    }

    // 1. Load all active detachments (shared read; filtered to active here)
    const { data: allDets, error: detError } = await readDetachmentsIdNameStatus(supabase)

    if (detError) return UNAVAILABLE

    const activeStatuses = new Set<string>(DETACHMENT_ACTIVE_STATUSES)
    const dets: { id: string; name: string; status: string | null }[] = (allDets ?? []).filter((d) => !!d.status && activeStatuses.has(d.status))
    if (dets.length === 0) return EMPTY_OK

    const detIds = dets.map((d) => d.id)
    const detNameById = new Map(dets.map((d) => [d.id, d.name]))
    const activeIdSet = new Set(detIds)

    // 2. Identify "participating" detachments: those with ≥1 sound-off in the
    //    trailing 7 days. Only evaluate those — non-participants (sites that
    //    don't use sound-off) would always read 0 present vs N authorized,
    //    generating a wall of false understaffed flags.
    //    Use the shared pre-fetched list from ctx when available — load.ts runs
    //    this scan once for all rules, halving DB round-trips. Fall back to an
    //    own fetch when ctx didn't provide it (scan failed or rule called directly).
    let participantSet: Set<string>
    if (ctx.soundoffParticipantIds !== undefined) {
      // Shared scan result — filter to active-only here (load.ts doesn't know
      // active dets, so it passes ALL distinct soundoff detachment IDs).
      participantSet = new Set(ctx.soundoffParticipantIds.filter((id) => activeIdSet.has(id)))
    } else {
      const historyStartDate = addDaysPHT(today, -THRESHOLDS.soundoffHistoryDays)
      const { gteUtc: historyGte } = phtDayBoundsUtc(historyStartDate)

      const { data: historySoundoffs, error: histError } =
        await readSoundoffWindow<{ detachment_id: string | null }>(supabase, 'detachment_id', historyGte)

      if (histError) return UNAVAILABLE

      participantSet = new Set<string>(
        (historySoundoffs ?? [])
          .map((r: { detachment_id: string | null }) => r.detachment_id)
          .filter((id: string | null): id is string => id !== null && activeIdSet.has(id)),
      )
    }

    if (participantSet.size === 0) return EMPTY_OK

    // 3. Today's valid IDOF rows (permanent + temporary; temporary rows feed the SEPARATE authorized.temporary
    //    figure — augmentation / temporary reduction, owner decision 2026-09-24) and today's sound-offs, both
    //    shared with the other rules and read in parallel. IDOF rows are grouped in JS below, restricted to the
    //    participating detachments exactly as the old per-participant query was.
    const [idofRes, soundoffRes] = await Promise.all([
      readIdofValidOn(supabase, today),
      readTodaySoundoffs(supabase, today),
    ])

    if (idofRes.error || soundoffRes.error) return UNAVAILABLE

    // 4. Group IDOF rows by detachment_id in JS
    const idofByDet = new Map<string, IdofEntry[]>()
    for (const row of (idofRes.data ?? []) as IdofEntry[]) {
      if (!participantSet.has(row.detachment_id)) continue
      const arr = idofByDet.get(row.detachment_id)
      if (arr) arr.push(row)
      else idofByDet.set(row.detachment_id, [row])
    }

    // 4b. Saved counts + date-free permanent coverage for the participants. (b) the IDOF read above is date-filtered (only
    //     rows valid today), so "is this store covered" comes from loadPermanentCoverage, not from idofByDet.
    const evalIds = [...participantSet]
    let savedRows: { id: string; ds_count: number | null; ns_count: number | null; start_date: string | null }[]
    let permanentCovered: Set<string>
    try {
      ;[savedRows, permanentCovered] = await Promise.all([
        selectAllInChunks<{ id: string; ds_count: number | null; ns_count: number | null; start_date: string | null }>(evalIds, (chunk) =>
          // eslint-disable-next-line @typescript-eslint/no-explicit-any
          (supabase as any).from('detachments').select('id, ds_count, ns_count, start_date').in('id', chunk)),
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        loadPermanentCoverage(supabase as any, evalIds),
      ])
    } catch {
      return UNAVAILABLE
    }
    const savedById = new Map(savedRows.map((r) => [r.id, r]))

    // 5. Count distinct guard_ids per detachment from soundoffs today
    const presentByDet = new Map<string, Set<string>>()
    for (const row of (soundoffRes.data ?? []) as { detachment_id: string | null; guard_id: string }[]) {
      if (!row.detachment_id) continue
      const set = presentByDet.get(row.detachment_id)
      if (set) set.add(row.guard_id)
      else presentByDet.set(row.detachment_id, new Set([row.guard_id]))
    }

    // 6. Evaluate each candidate (participating + active) that has IDOF coverage today
    const items: AnomalyItem[] = []
    for (const det of dets) {
      // Skip non-participants (not in trailing-7d soundoff history)
      if (!participantSet.has(det.id)) continue

      const saved = savedById.get(det.id)
      const idofs = countLedgerForStore(
        idofByDet.get(det.id) ?? [],
        { id: det.id, ds_count: saved?.ds_count ?? null, ns_count: saved?.ns_count ?? null, status: det.status ?? '', start_date: saved?.start_date ?? null },
        permanentCovered.has(det.id),
      )
      // Skip detachments with no IDOF covering today and no saved count — no authoritative count
      if (idofs.length === 0) continue

      // Judged against permanent + temporary authorization (owner decision
      // 2026-09-24) — an approved augmentation raises the bar this rule
      // checks against, and a temporary reduction lowers it, so neither
      // reads as a false understaffed flag. `permanent` (billed) itself is
      // unchanged — reported separately below for the subText.
      const dsAuthWithTemp = authorizedGdsForDateWithTemp(idofs, today, 'day')
      const nsAuthWithTemp = authorizedGdsForDateWithTemp(idofs, today, 'night')
      const authorized = dsAuthWithTemp.effective + nsAuthWithTemp.effective
      const authorizedTemporary = dsAuthWithTemp.temporary + nsAuthWithTemp.temporary

      // Skip if still no authorized count (all IDOFs net to 0)
      if (authorized === 0) continue

      const present = presentByDet.get(det.id)?.size ?? 0
      if (!isUnderstaffed(present, authorized)) continue

      const short = authorized - present
      const tempNote = authorizedTemporary > 0.05
        ? ` (incl. +${authorizedTemporary} augmentation)`
        : authorizedTemporary < -0.05
          ? ` (incl. ${authorizedTemporary} temporary reduction)`
          : ''
      items.push({
        id: det.id,
        name: detNameById.get(det.id) ?? det.name,
        subText: `${present}/${authorized} present · ${short} short${tempNote}`,
        href: '/dashboard/admin/anomalies/understaffed',
        mapHref: `/dashboard/admin/clients/detachments?view=map&lens=workforce&focus=${det.id}`,
        severity: 'danger',
      })
    }

    const count = items.length
    const severity = count > 0 ? 'danger' : 'ok'

    return {
      key: 'understaffed',
      label: 'Understaffed detachments',
      classification: 'deployment',
      count,
      severity,
      items,
      drillHref: '/dashboard/admin/anomalies/understaffed',
    }
  },
}
