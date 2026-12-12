// lib/dar/soundoff-hint.ts
//
// Client-safe helpers for the DAR page's "Use sound-off times" button. The
// supervisor DAR is the source of truth for hours at DAR sites, but the guard's
// own sound-off is the best evidence of when they actually reported — so each
// card can offer it as a one-tap prefill. It is only ever an OFFER: applying it
// goes through the card's normal `patch` → debounced `saveDarEntry` path, so the
// amend rules and the duplicate-guard check still apply.
import { formatPhtTimeIso } from '@/lib/datetime/pht'
import { isPresentCode } from '@/lib/dar/status-codes'

export type DarSoundoffHint = {
  startAt: string | null
  endAt: string | null
  hours: number | null
  isDayOff: boolean
}

type CardLike = { statusCode: string; timeIn: string | null; timeOut: string | null }

/** Times closer than this are the same minute as far as a person can tell. */
const MIN_DIFF_MS = 60_000

const differs = (hint: string | null, card: string | null): boolean => {
  // A sound-off side that was never filed offers nothing to apply.
  if (hint === null) return false
  if (card === null) return true
  const a = Date.parse(hint)
  const b = Date.parse(card)
  if (Number.isNaN(a) || Number.isNaN(b)) return hint !== card
  return Math.abs(a - b) >= MIN_DIFF_MS
}

/** Would applying the hint change the card? False hides the button. */
export function hintDiffers(hint: DarSoundoffHint, card: CardLike): boolean {
  if (hint.isDayOff) return card.statusCode !== 'day_off'
  if (!hint.startAt && !hint.endAt) return false
  // A sound-off proves the guard was on duty: any non-present status (a leave
  // code, AWOL, …) disagrees with it. AUGMENT counts as present.
  if (!isPresentCode(card.statusCode)) return true
  return differs(hint.startAt, card.timeIn) || differs(hint.endAt, card.timeOut)
}

/** "08:02–20:05", "Day off", "in 08:02" (start only), "out 20:05" (end only). */
export function hintLabel(hint: DarSoundoffHint): string {
  if (hint.isDayOff) return 'Day off'
  const start = hint.startAt ? formatPhtTimeIso(hint.startAt, false) : null
  const end = hint.endAt ? formatPhtTimeIso(hint.endAt, false) : null
  if (start && end) return `${start}–${end}`
  if (start) return `in ${start}`
  if (end) return `out ${end}`
  return ''
}

/** The card fields to merge into the card state when the hint is applied. */
export function hintPatch(hint: DarSoundoffHint, card: CardLike): {
  statusCode: string
  statusOverride: boolean
  timeIn: string | null
  timeOut: string | null
  timePrefilled: false
} {
  if (hint.isDayOff) {
    return { statusCode: 'day_off', statusOverride: true, timeIn: null, timeOut: null, timePrefilled: false }
  }
  // Keep AUGMENT (it is a present code); anything else becomes plain present.
  const statusCode = isPresentCode(card.statusCode) ? card.statusCode : 'present'
  return {
    statusCode,
    // The status picker stays open whenever the status is not the default.
    statusOverride: statusCode !== 'present',
    timeIn: hint.startAt ?? card.timeIn,
    timeOut: hint.endAt ?? card.timeOut,
    timePrefilled: false,
  }
}
