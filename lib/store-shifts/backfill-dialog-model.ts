// lib/store-shifts/backfill-dialog-model.ts
//
// Pure view-model for BackfillWindowsDialog (spec §5.5): ordering, pre-tick, filter chips,
// the evidence sentence per shift, the review gate and the confirm-step summary. No React —
// the dialog renders what this module decides, and `summarize` reads the SAME `buildItem`
// output the dialog sends, so the confirm copy can never disagree with the write.

import { hoursBetween, dutyWindowError } from '@/app/dashboard/admin/master-lists/stores/duty-utils'
import { EVIDENCE_LOOKBACK_DAYS, hhmm } from './dq-evidence'
import {
  TIER_ORDER, MIN_SHARE, SOME_MIN_STARTS, isPreticked,
  type ShiftConfidence,
} from './evidence-strength'
import type { BackfillSuggestion } from './load-dq-fix-context'
import type { AskSaSummary, AskSaTarget } from './ask-sa-eligibility'

export type ModelSite = { detId: string; store: string; suggestion?: BackfillSuggestion }
export type Missing = { day: boolean; night: boolean }
export type SiteWindow = { dsStart: string; dsEnd: string; nsStart: string; nsEnd: string }
export type Chip = 'all' | 'strong' | 'needs'

const BOTH_MISSING: Missing = { day: true, night: true }

/** Which shifts are blank for this site — both when there is no suggestion. */
export function missingOf(s: ModelSite): Missing {
  return s.suggestion?.missing ?? BOTH_MISSING
}

/** The API item for a site: only the pairs that are missing AND complete. */
export function buildItem(s: ModelSite, w: SiteWindow, dayOnly: boolean) {
  const missing = missingOf(s)
  return {
    detId: s.detId,
    ...(missing.day && w.dsStart && w.dsEnd ? { dsStart: w.dsStart, dsEnd: w.dsEnd } : {}),
    ...(!dayOnly && missing.night && w.nsStart && w.nsEnd ? { nsStart: w.nsStart, nsEnd: w.nsEnd } : {}),
  }
}

/** The 12 h rule for the pairs this site would send (over 12 h, or start = end), naming the shift, or null when fine.
 *  The server refuses the whole batch for one such pair, so the dialog shows this on the row. */
export function windowErrorOf(s: ModelSite, w: SiteWindow, dayOnly: boolean): string | null {
  const item = buildItem(s, w, dayOnly)
  const day = dutyWindowError(item.dsStart, item.dsEnd)
  const night = dutyWindowError(item.nsStart, item.nsEnd)
  const errs = [day && `Day: ${day}`, night && `Night: ${night}`].filter(Boolean)
  return errs.length > 0 ? errs.join('; ') : null
}

/** The review gate: a selected site must have at least one complete, missing pair to send, and no sent
 *  pair may break the 12 h rule (see windowErrorOf). */
export function needsHours(s: ModelSite, w: SiteWindow, dayOnly: boolean): boolean {
  const item = buildItem(s, w, dayOnly)
  if (!('dsStart' in item) && !('nsStart' in item)) return true
  return windowErrorOf(s, w, dayOnly) !== null
}

const tierRank = (s: ModelSite) => (s.suggestion ? TIER_ORDER.indexOf(s.suggestion.strength) : -1)

/** strong → some → mixed → few → none, ties by store name; legacy sites (no suggestion) last, input order. */
export function sortSites<T extends ModelSite>(sites: T[]): T[] {
  const withSuggestion = sites.filter((s) => s.suggestion)
  const legacy = sites.filter((s) => !s.suggestion)
  withSuggestion.sort((a, b) => tierRank(b) - tierRank(a) || a.store.localeCompare(b.store, 'en-PH'))
  return [...withSuggestion, ...legacy]
}

/** Pre-tick strong + some; a legacy site (no suggestion) keeps today's all-selected behaviour. */
export function initialSelection(sites: ModelSite[]): Set<string> {
  return new Set(sites.filter((s) => !s.suggestion || isPreticked(s.suggestion.strength)).map((s) => s.detId))
}

/** null = legacy site without a suggestion (shown under "All" only). */
export function chipOf(s: ModelSite): 'strong' | 'needs' | null {
  if (!s.suggestion) return null
  return isPreticked(s.suggestion.strength) ? 'strong' : 'needs'
}

export function chipCounts(sites: ModelSite[]): Record<Chip, number> {
  return {
    all: sites.length,
    strong: sites.filter((s) => chipOf(s) === 'strong').length,
    needs: sites.filter((s) => chipOf(s) === 'needs').length,
  }
}

export function matchesChip(s: ModelSite, chip: Chip): boolean {
  return chip === 'all' || chipOf(s) === chip
}

const plural = (n: number, one: string, many: string) => (n === 1 ? one : many)

/** What the suggested start alone would hide. Shared by the To fix row and the fill dialog. */
export function startNotes(c: ShiftConfidence): string[] {
  const latePct = Math.round((c.lateShare ?? 0) * 100)
  return [
    ...(latePct >= 1 ? [`would mark ${latePct}% of recent starts late`] : []),
    ...(c.weekendStartHour != null ? [`weekends usually start ${hhmm(c.weekendStartHour)}`] : []),
  ]
}

/** One shift's evidence sentence. No date — the row renders `<PhtDate ymd={c.lastDate} />` beside it. */
export function evidenceText(
  c: ShiftConfidence,
  shift: 'day' | 'night',
  window: { start: string; end: string } | null,
): string {
  return [timesText(c, shift, window), ...startNotes(c)].join(' · ')
}

function timesText(
  c: ShiftConfidence,
  _shift: 'day' | 'night',
  window: { start: string; end: string } | null,
): string {
  if (c.starts === 0) return `No sound-offs in ${EVIDENCE_LOOKBACK_DAYS} days — enter hours`
  const count = `${c.starts} ${plural(c.starts, 'sound-off', 'sound-offs')}`
  // No window despite sound-offs: they are all SA-entered date stamps, so there is no time to suggest.
  if (!window) return `${count} without a sign-in time — enter hours`
  const { start } = window
  if ((c.timedStarts ?? c.starts) < SOME_MIN_STARTS) {
    const timed = c.timedStarts == null ? '' : ` · ${c.timedStarts} ${plural(c.timedStarts, 'sign-in time', 'sign-in times')}`
    return `${count}${timed} · start ${start}`
  }
  const pct = Math.round((c.startShare ?? 0) * 100)
  const fit = `${pct}%${c.timedStarts == null ? '' : ` of ${c.timedStarts} sign-in times`} fit a ${start} start`
  if ((c.startShare ?? 0) < MIN_SHARE) return `Start times vary (${fit})`
  const head = `${count} · ${fit}`
  if (c.endBasis === 'clock_out') {
    const modal = Math.round((c.endShare ?? 0) * c.ends)
    return `${head} · ends ${window.end} (usual clock-out, ${modal} of ${c.ends})`
  }
  const hours = `start + ${hoursBetween(window.start, window.end)} h`
  const why = c.endBasis === 'rate' ? 'authorized'
    : c.endBasis === 'min_rate' ? 'shortest authorized rate'
      : 'no authorized rate'
  return `${head} · ends ${hours} (${why})`
}

export type Summary = { total: number; asSuggested: number; edited: number; dayOnlyFills: number; nightOnlyFills: number }

/** Confirm-step counts for the selected sites. "Edited" = any of the four window fields differs from the
 *  initial prefill (a blank-prefill row the admin typed into counts as edited). A site missing BOTH shifts
 *  with only one complete pair is a partial fill. */
export function summarize(
  selectedSites: ModelSite[],
  windows: Record<string, SiteWindow>,
  initial: Record<string, SiteWindow>,
  dayOnly: boolean,
): Summary {
  let edited = 0
  let dayOnlyFills = 0
  let nightOnlyFills = 0
  for (const s of selectedSites) {
    const w = windows[s.detId]
    const i = initial[s.detId]
    if (!w || !i || w.dsStart !== i.dsStart || w.dsEnd !== i.dsEnd || w.nsStart !== i.nsStart || w.nsEnd !== i.nsEnd) edited++
    const missing = missingOf(s)
    if (dayOnly || !missing.day || !missing.night || !w) continue
    const item = buildItem(s, w, dayOnly)
    const hasDay = 'dsStart' in item
    const hasNight = 'nsStart' in item
    if (hasDay && !hasNight) dayOnlyFills++
    else if (hasNight && !hasDay) nightOnlyFills++
  }
  return { total: selectedSites.length, asSuggested: selectedSites.length - edited, edited, dayOnlyFills, nightOnlyFills }
}

/**
 * The (store, shift) pairs worth asking an SA about: the shift is still blank AND the evidence window
 * holds exactly zero sound-off starts (so the office has nothing to fill it from). A missing evidence
 * entry is never read as zero, a site without a suggestion has none, and night is never listed on a
 * day-only client. A pair whose SA was already asked inside the dedupe window (`suggestion.asked`) is left out:
 * asking again only returns already_sent and burns a rate-limit token. The server re-derives eligibility; this
 * only decides what the button offers.
 */
export function askSaTargets(sites: ModelSite[], dayOnly: boolean): AskSaTarget[] {
  return partitionAskSaTargets(sites, dayOnly).targets
}

/** `askSaTargets` plus the pairs it left out because they were already asked this week. */
export function partitionAskSaTargets(sites: ModelSite[], dayOnly: boolean): { targets: AskSaTarget[]; alreadyAsked: AskSaTarget[] } {
  const targets: AskSaTarget[] = []
  const alreadyAsked: AskSaTarget[] = []
  const add = (s: ModelSite, shift: AskSaTarget['shift'], asked: boolean | undefined) => {
    ;(asked ? alreadyAsked : targets).push({ detId: s.detId, shift })
  }
  for (const s of sites) {
    const sg = s.suggestion
    if (!sg) continue
    if (sg.missing.day && sg.evidence.day?.starts === 0) add(s, 'day', sg.asked?.day)
    if (!dayOnly && sg.missing.night && sg.evidence.night?.starts === 0) add(s, 'night', sg.asked?.night)
  }
  return { targets, alreadyAsked }
}

/** Distinct stores in a target list. */
export function distinctStores(targets: AskSaTarget[]): number {
  return new Set(targets.map((t) => t.detId)).size
}

/** The muted note beside the Ask SAs button; `stores` is the number of DISTINCT stores left out. Empty at 0. */
export function askSaAlreadyAskedText(stores: number): string {
  return stores > 0 ? `${stores} already asked this week` : ''
}

/** `n` is the number of DISTINCT stores. */
export function askSaButtonLabel(stores: number): string {
  return `Ask SAs about ${stores} ${plural(stores, 'store', 'stores')} with no sound-offs`
}

/** `stores` is the number of DISTINCT stores in THIS call (a call carries at most ASK_SA_CAP (store, shift) targets);
 *  `more` is true when targets are left over for another press. The server sends each SA ONE message listing all of
 *  that SA's stores, so the text counts stores, not messages. */
export function askSaConfirmText(stores: number, more: boolean = false): string {
  const base = stores === 1
    ? 'Ask the SAs of this store? Each SA gets one message.'
    : `Ask the SAs of ${stores} stores? Each SA gets one message listing their stores.`
  return more ? `${base} Asking the first ${stores} ${plural(stores, 'store', 'stores')}; press again for the rest.` : base
}

/** How many names one bucket lists before it says "and N more" (the counts always cover every store). */
export const ASK_SA_NAMES_SHOWN = 10

function namesText(names: string[]): string {
  if (names.length <= ASK_SA_NAMES_SHOWN) return names.join(', ')
  return `${names.slice(0, ASK_SA_NAMES_SHOWN).join(', ')} and ${names.length - ASK_SA_NAMES_SHOWN} more`
}

/**
 * The result line. X = distinct stores that were asked; Y = distinct stores NAMED in the parenthesis,
 * counted from the buckets (not from `skipped`): a partly-sent store is in `sent` and in
 * `buckets.not_started` but not in `skipped`, and must still be named so nothing is silently dropped.
 * An empty bucket is omitted; with Y = 0 there is no parenthesis.
 */
export function askSaResultText(r: AskSaSummary): string {
  const x = r.sent.length
  const groups: [string, string[]][] = [
    ['already asked this week', r.buckets.already_sent],
    ['no SA login', r.buckets.no_login],
    ['other', r.buckets.other],
    ['not asked yet — ran out of time, press again', r.buckets.not_started],
  ]
  const named = groups.filter(([, names]) => names.length > 0)
  const y = named.reduce((n, [, names]) => n + names.length, 0)
  const head = `Sent to SAs of ${x} ${plural(x, 'store', 'stores')}`
  if (y === 0) return head
  return `${head} · ${y} skipped (${named.map(([label, names]) => `${label}: ${namesText(names)}`).join('; ')})`
}
