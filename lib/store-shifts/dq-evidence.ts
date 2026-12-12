// lib/store-shifts/dq-evidence.ts
//
// Pure aggregation of guard_soundoffs rows into per-(detachment, shift)
// evidence for the store-shifts Data-quality Fix dialog: how many shifts were
// actually worked in the lookback window, when guards usually clock in/out
// (PHT, rounded to the nearest hour, modal), and the last day anyone sounded
// off. guard_soundoffs.shift is 'DS' | 'NS'; type is 'start' | 'end' | 'day_off'.

import { phtDateOf } from '@/lib/datetime/pht'

export type EvShift = 'day' | 'night'

export interface SoundoffEvidenceRow {
  detachment_id: string
  shift: string | null
  type: string | null
  submitted_at: string
}

export interface ShiftEvidence {
  /** count of `start` sound-offs in the lookback window */
  soundoffs45d: number
  modalStartHour: number | null
  /** how many of those start sound-offs fall on modalStartHour */
  modalStartCount: number
  /** count of `end` sound-offs in the lookback window */
  ends: number
  /** how many of those end sound-offs fall on modalEndHour */
  modalEndCount: number
  modalEndHour: number | null
  /** PHT date of the latest sound-off of any type on this shift */
  lastSoundoffDate: string | null
}

export const EMPTY_SHIFT_EVIDENCE: ShiftEvidence = {
  soundoffs45d: 0, modalStartHour: null, modalStartCount: 0, ends: 0, modalEndCount: 0, modalEndHour: null, lastSoundoffDate: null,
}

/** How many PHT calendar days of sound-offs feed the evidence, counting today
 *  (today − 44 … today). Every user-facing "45 days" string interpolates this. */
export const EVIDENCE_LOOKBACK_DAYS = 45

// lib/datetime/pht.ts exports no offset constant or hour helper (its own
// helpers inline 8 * 3600 * 1000); this is the single local copy, for the
// rounded-hour helper below only. Dates go through phtDateOf.
const PHT_OFFSET_MS = 8 * 3600 * 1000

export function phtRoundedHour(iso: string): number {
  const d = new Date(new Date(iso).getTime() + PHT_OFFSET_MS)
  const h = d.getUTCHours() + (d.getUTCMinutes() >= 30 ? 1 : 0)
  return h % 24
}

export function hhmm(hour: number): string {
  return `${String(hour).padStart(2, '0')}:00`
}

function modal(hours: number[]): { hour: number | null; count: number } {
  if (hours.length === 0) return { hour: null, count: 0 }
  const counts = new Map<number, number>()
  for (const h of hours) counts.set(h, (counts.get(h) ?? 0) + 1)
  let best: number | null = null
  let bestN = -1
  for (const [h, n] of [...counts.entries()].sort((a, b) => a[0] - b[0])) {
    if (n > bestN) { best = h; bestN = n }
  }
  return { hour: best, count: Math.max(bestN, 0) }
}

const SHIFT_OF: Record<string, EvShift> = { DS: 'day', NS: 'night' }

export function aggregateSoundoffEvidence(rows: SoundoffEvidenceRow[]): Map<string, Record<EvShift, ShiftEvidence>> {
  type Acc = { starts: number[]; ends: number[]; last: string | null }
  const acc = new Map<string, Record<EvShift, Acc>>()
  for (const r of rows) {
    // hasOwn: a plain-object lookup would hand back Object.prototype members
    // ('constructor', 'toString') for those shift strings.
    const shift = r.shift && Object.hasOwn(SHIFT_OF, r.shift) ? SHIFT_OF[r.shift] : undefined
    if (!shift) continue
    // An unparseable timestamp would throw a RangeError in the date helpers.
    if (Number.isNaN(new Date(r.submitted_at).getTime())) continue
    let byShift = acc.get(r.detachment_id)
    if (!byShift) {
      byShift = { day: { starts: [], ends: [], last: null }, night: { starts: [], ends: [], last: null } }
      acc.set(r.detachment_id, byShift)
    }
    const a = byShift[shift]
    if (r.type === 'start') a.starts.push(phtRoundedHour(r.submitted_at))
    else if (r.type === 'end') a.ends.push(phtRoundedHour(r.submitted_at))
    const d = phtDateOf(r.submitted_at)
    if (!a.last || d > a.last) a.last = d
  }
  const out = new Map<string, Record<EvShift, ShiftEvidence>>()
  for (const [detId, byShift] of acc) {
    const toEv = (a: Acc): ShiftEvidence => {
      const start = modal(a.starts)
      const end = modal(a.ends)
      return {
        soundoffs45d: a.starts.length,
        modalStartHour: start.hour,
        modalStartCount: start.count,
        ends: a.ends.length,
        modalEndCount: end.count,
        modalEndHour: end.hour,
        lastSoundoffDate: a.last,
      }
    }
    out.set(detId, { day: toEv(byShift.day), night: toEv(byShift.night) })
  }
  return out
}
