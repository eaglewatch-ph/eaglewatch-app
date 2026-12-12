// Shared violation-type labels + data flattener.
// Plain data/util — NO 'server-only', NO React imports.
// Used by admin Crosscheck UI (ReconcileQueue, export-action) and
// supervisor Audits tab (AuditsClient).

export const TYPE_LABELS: Record<string, string> = {
  successive_do: 'Successive DO',
  workday_pattern: 'Workday Pattern',
  excessive_io: 'Excessive I/O',
  no_time_in: 'No Time IN',
  no_time_out: 'No Time OUT',
  wrong_io_setting: 'Wrong I/O',
  tardiness_mounting: 'Tardy — Mounting',
  tardiness_duty: 'Tardy — Duty',
  undertime: 'Undertime',
  relief_late_arrival: 'Relief Late',
  equitable_day_off_violation: 'Equitable DO',
}

/** Flatten violation_data into a human-readable summary string. */
export function flattenViolationData(d: Record<string, unknown>): string {
  return Object.entries(d)
    .map(([k, v]) => {
      // Humanise camelCase keys a bit
      const label = k.replace(/([A-Z])/g, ' $1').replace(/_/g, ' ').toLowerCase()
      return `${label}: ${v}`
    })
    .join(' · ')
}

// ---------------------------------------------------------------------------
// describeViolation — per-type plain-language sentences
// ---------------------------------------------------------------------------

/** Format an ISO timestamp (or HH:MM string) for display in PHT (Asia/Manila). */
function fmtTime(iso: string | null | undefined): string {
  if (!iso) return '—'
  // If it looks like a plain HH:MM already, return as-is
  if (/^\d{2}:\d{2}(:\d{2})?$/.test(iso)) return iso.slice(0, 5)
  try {
    return new Date(iso).toLocaleTimeString('en-PH', {
      hour: '2-digit',
      minute: '2-digit',
      hour12: false,
      timeZone: 'Asia/Manila',
    })
  } catch {
    return iso
  }
}

/** Format a YYYY-MM-DD date as a short "Mon D" string (e.g. "Feb 4"). */
function fmtDate(ymd: string): string {
  // Anchor to noon UTC so the calendar day is stable across timezones.
  const d = new Date(ymd + 'T12:00:00Z')
  return d.toLocaleDateString('en-PH', { month: 'short', day: 'numeric', timeZone: 'UTC' })
}

/**
 * Compress an array of YYYY-MM-DD date strings into a compact human range/list.
 * Consecutive dates are collapsed into a range (e.g. "Feb 4–5").
 * Non-consecutive dates are comma-joined (e.g. "Feb 4, Feb 8").
 * Keeps the output short; long lists are truncated at 4 items with "…".
 */
function compactDateRange(dates: string[]): string {
  if (!dates || dates.length === 0) return '—'
  const sorted = [...dates].sort()
  const groups: string[][] = []
  let cur: string[] = [sorted[0]]
  for (let i = 1; i < sorted.length; i++) {
    const prev = new Date(sorted[i - 1] + 'T12:00:00Z')
    const next = new Date(sorted[i] + 'T12:00:00Z')
    if (next.getTime() - prev.getTime() === 86_400_000) {
      cur.push(sorted[i])
    } else {
      groups.push(cur)
      cur = [sorted[i]]
    }
  }
  groups.push(cur)

  const parts = groups.map(g =>
    g.length === 1
      ? fmtDate(g[0])
      : `${fmtDate(g[0])}–${fmtDate(g[g.length - 1])}`
  )

  if (parts.length > 4) return parts.slice(0, 4).join(', ') + '…'
  return parts.join(', ')
}

/**
 * Return a plain-language sentence for a biometric violation.
 * Falls back to `flattenViolationData` for unknown types or missing keys.
 */
export function describeViolation(type: string, data: Record<string, unknown>): string {
  try {
    switch (type) {

      // --- DAR-blind: 3 types ---

      case 'excessive_io': {
        const threshold = Number(data?.threshold ?? 5)
        const sizeIn = Number(data?.clusterSizeIn ?? 0)
        const sizeOut = Number(data?.clusterSizeOut ?? 0)
        const inOver = sizeIn > threshold
        const outOver = sizeOut > threshold
        if (inOver && outOver) {
          return `${sizeIn} IN / ${sizeOut} OUT scans at once (limit ${threshold})`
        }
        if (inOver) return `${sizeIn} IN scans at once (limit ${threshold})`
        if (outOver) return `${sizeOut} OUT scans at once (limit ${threshold})`
        // Both at threshold exactly — show whichever is larger
        if (sizeIn >= sizeOut) return `${sizeIn} IN scans at once (limit ${threshold})`
        return `${sizeOut} OUT scans at once (limit ${threshold})`
      }

      case 'successive_do': {
        const pattern = String(data?.pattern ?? '?')
        const missing = Array.isArray(data?.missingDates) ? (data.missingDates as string[]) : []
        const rangeStr = compactDateRange(missing)
        return `Broke the ${pattern} day-off pattern — missed ${rangeStr}`
      }

      case 'workday_pattern': {
        const pattern = String(data?.pattern ?? '?')
        const periodDays = Number(data?.periodDays ?? '?')
        const expectedMin = Number(data?.expectedMin ?? '?')
        const workDaysScanned = Number(data?.workDaysScanned ?? '?')
        return `Worked ${workDaysScanned} of ${expectedMin} expected days (${pattern} over ${periodDays} days)`
      }

      // --- DAR-coupled: 8 types ---

      case 'tardiness_mounting': {
        const minutesLate = Number(data?.minutesLate)
        const scanIn = fmtTime(data?.scanInAt as string | undefined)
        const cutoff = fmtTime(data?.mountingCutoffPHT as string | undefined)
        return `${minutesLate} min late at mounting (in ${scanIn}, cutoff ${cutoff})`
      }

      case 'tardiness_duty': {
        const minutesLate = Number(data?.minutesLate)
        const scanIn = fmtTime(data?.scanInAt as string | undefined)
        const shiftStart = fmtTime(data?.shiftStartPHT as string | undefined)
        return `${minutesLate} min late on duty (in ${scanIn}, expected ${shiftStart})`
      }

      case 'no_time_in': {
        const scanOut = fmtTime(data?.scanOutAt as string | undefined)
        const darIn = data?.darTimeIn ? ` (DAR time-in ${fmtTime(data.darTimeIn as string)})` : ''
        return `No time-in scan (timed out ${scanOut})${darIn}`
      }

      case 'no_time_out': {
        const scanIn = fmtTime(data?.scanInAt as string | undefined)
        const darOut = data?.darTimeOut ? ` (DAR time-out ${fmtTime(data.darTimeOut as string)})` : ''
        return `No time-out scan (timed in ${scanIn})${darOut}`
      }

      case 'wrong_io_setting': {
        const scanIn = fmtTime(data?.scanInAt as string | undefined)
        const scanOut = fmtTime(data?.scanOutAt as string | undefined)
        return `Wrong I/O setting — scans out-of-order (in ${scanIn}, out ${scanOut})`
      }

      case 'undertime': {
        const rendered = Number(data?.hoursRendered)
        const prescribed = Number(data?.prescribed)
        const shortfall = Number(data?.shortfallHours)
        return `Rendered ${rendered}h of ${prescribed}h (short ${shortfall}h)`
      }

      case 'relief_late_arrival': {
        const minutesLate = Number(data?.minutesLate)
        const expected = fmtTime(data?.reliefExpectedAt as string | undefined)
        const arrived = fmtTime(data?.reliefArrivedAt as string | undefined)
        return `Relief arrived ${minutesLate} min late (${arrived} vs ${expected})`
      }

      case 'equitable_day_off_violation': {
        const taken = Number(data?.dayOffsTaken)
        const expected = Number(data?.expectedMin)
        const periodDays = Number(data?.periodDays)
        return `Only ${taken} day-off${taken !== 1 ? 's' : ''} taken of ${expected} required (in ${periodDays}-day period)`
      }

      default:
        // Unknown type — fall back to flat dump
        return flattenViolationData(data)
    }
  } catch {
    // Defensive: missing/partial keys or any parse error → flat dump
    return flattenViolationData(data)
  }
}
