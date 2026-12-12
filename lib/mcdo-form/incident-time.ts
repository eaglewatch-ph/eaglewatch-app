// Incident day/time for the McDo form (spec D19; plan Task 4). The ONLY place that turns a UIR's
// stored incident instant into a PHT day and clock time: backfill, ordering, chains, duplicate
// matching and the payload all go through incidentPht().
import { isoToPhtLocal, phtDateOf } from '@/lib/datetime/pht'

export type IncidentPht = {
  /** PHT calendar day, "YYYY-MM-DD" ('' when the stored value is unusable). */
  day: string
  /** PHT clock time "h:mm AM/PM", or null when the incident has no time (date-only value). */
  time: string | null
  /** The guard's free-text "when" (only when it is not a datetime-local value), else null. */
  whenProse: string | null
  /** The incident's PHT day is AFTER the filing PHT day (D19): a later time the same day is fine. */
  suspect: boolean
}

const DATE_ONLY = /^\d{4}-\d{2}-\d{2}$/
const LOCAL_DATETIME = /^(\d{4}-\d{2}-\d{2})T(\d{2}):(\d{2})(?::\d{2})?$/

/** "HH", "mm" (24 h) → "h:mm AM/PM"; null when out of range. */
function clock12(hh: string, mm: string): string | null {
  const h = Number(hh)
  const m = Number(mm)
  if (!Number.isInteger(h) || !Number.isInteger(m) || h < 0 || h > 23 || m < 0 || m > 59) return null
  const suffix = h >= 12 ? 'PM' : 'AM'
  return `${h % 12 === 0 ? 12 : h % 12}:${mm} ${suffix}`
}

/**
 * @param incidentDateIso `guard_uirs.incident_date` (a timestamptz; a bare date is accepted, no time)
 * @param whenText `guard_uirs.when_text`: a datetime-local ("YYYY-MM-DDTHH:mm", PHT wall clock) from the
 *   current picker, or older free text. A datetime-local supplies the TIME; free text is kept as prose.
 * @param filedAtIso the filing instant: coalesce(`guard_uirs.filed_at`, `guard_uirs.created_at`), the guard's real Submit time
 */
export function incidentPht(incidentDateIso: string, whenText: string | null, filedAtIso: string): IncidentPht {
  const stored = (incidentDateIso ?? '').trim()
  let day = ''
  let time: string | null = null
  if (DATE_ONLY.test(stored)) {
    day = stored
  } else {
    const local = LOCAL_DATETIME.exec(isoToPhtLocal(stored))
    if (local) {
      day = local[1]
      time = clock12(local[2], local[3])
    }
  }

  let whenProse: string | null = null
  const when = (whenText ?? '').trim()
  if (when) {
    const picked = LOCAL_DATETIME.exec(when)
    if (picked) time = clock12(picked[2], picked[3]) ?? time
    else whenProse = when
  }

  const filedDay = filedAtIso ? phtDateOf(filedAtIso) : ''
  const suspect = day !== '' && /^\d{4}-\d{2}-\d{2}$/.test(filedDay) && day > filedDay
  return { day, time, whenProse, suspect }
}
