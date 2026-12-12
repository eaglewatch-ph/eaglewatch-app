// lib/manhour/single-post-recon-escalate.ts — pure: group escalatable single-post
// flags and build an IasRecordDraft. No DB / framework deps (client-safe).
import type { Discrepancy, FlagCode, Severity } from '@/lib/manhour/single-post-recon'
import type { IasRecordDraft } from '@/lib/ias/types'

export const ESCALATABLE_FLAGS = new Set<FlagCode>([
  'unbacked_dtr', 'tamper_risk', 'duplicate_soundoff', 'day_off_conflict',
])

export const ESCALATE_DEVIATION_LABELS: Record<string, string> = {
  unbacked_dtr: 'Billing Integrity — No Sound-off Backing',
  tamper_risk: 'Billing Integrity — Missing GPS/Photo Evidence',
  duplicate_soundoff: 'Billing Integrity — Over-Complement Sound-off',
  day_off_conflict: 'Billing Integrity — Duty on Scheduled Day-Off',
}

export type EscDate = {
  work_date: string
  shift: 'DS' | 'NS' | null
  detail: string
  soundoffId: string | null
  photoPath: string | null
  latitude: number | null
  longitude: number | null
}

export type EscalatableGroup = {
  guard_id: string
  guard_name: string | null
  detachment_id: string
  detachment_name: string
  flag_code: FlagCode
  severity: Severity
  dates: EscDate[]
}

/** Group escalatable (guard-fault) discrepancies by (guard, flag_code). */
export function groupEscalatable(discrepancies: Discrepancy[]): EscalatableGroup[] {
  const byKey = new Map<string, EscalatableGroup>()
  for (const x of discrepancies) {
    if (!ESCALATABLE_FLAGS.has(x.flag)) continue
    const key = `${x.guard_id}|${x.flag}`
    let g = byKey.get(key)
    if (!g) {
      g = {
        guard_id: x.guard_id, guard_name: x.guard_name,
        detachment_id: x.detachment_id, detachment_name: x.detachment_name,
        flag_code: x.flag, severity: x.severity, dates: [],
      }
      byKey.set(key, g)
    }
    g.dates.push({
      work_date: x.work_date, shift: x.shift, detail: x.detail,
      soundoffId: x.soundoffId, photoPath: x.photoPath, latitude: x.latitude, longitude: x.longitude,
    })
  }
  for (const g of byKey.values()) g.dates.sort((a, b) => a.work_date.localeCompare(b.work_date))
  return Array.from(byKey.values()).sort(
    (a, b) => a.guard_id.localeCompare(b.guard_id) || a.flag_code.localeCompare(b.flag_code),
  )
}

const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec']
function fmtDate(iso: string): string {
  const [, m, d] = iso.split('-').map(Number)
  return `${MONTHS[m - 1]} ${d}`
}

/** "Jun 1, Jun 3, Jun 5 2026" — sorted, year appended once. */
export function formatDateList(dates: string[]): string {
  const sorted = [...dates].sort()
  if (sorted.length === 0) return ''
  const year = sorted[0].slice(0, 4)
  return `${sorted.map(fmtDate).join(', ')} ${year}`
}

function narrativeFor(flag: FlagCode, dateStr: string): string {
  switch (flag) {
    case 'unbacked_dtr':
      return `Billed for duty on ${dateStr} at a single-post detachment with no sound-off submitted as proof of presence.`
    case 'tamper_risk':
      return `Sound-off(s) on ${dateStr} are missing required GPS location and/or photo evidence.`
    case 'duplicate_soundoff':
      return `Sound-off recorded on ${dateStr} when the post headcount exceeded the authorized single-post complement (possible unauthorized presence).`
    case 'day_off_conflict':
      return `Recorded duty on ${dateStr}, which fell on a scheduled day-off.`
    default:
      return `Single-post billing-integrity flag on ${dateStr}.`
  }
}

export function prefillIASFromSinglePost(input: {
  group: EscalatableGroup
  workDates: string[]
  narrativeOverride?: string
}): IasRecordDraft {
  const { group, workDates, narrativeOverride } = input
  const sorted = [...workDates].sort()
  const earliest = sorted[0] ?? group.dates[0]?.work_date ?? null
  const dateStr = formatDateList(sorted)
  return {
    guard_id: group.guard_id,
    detachment_id: group.detachment_id,
    deviation: ESCALATE_DEVIATION_LABELS[group.flag_code] ?? group.flag_code,
    time_observed: null,
    incident_who: group.guard_name ?? '[Unknown guard]',
    incident_what: narrativeOverride ?? narrativeFor(group.flag_code, dateStr),
    incident_where: group.detachment_name,
    incident_when: earliest ? `${earliest}T00:00:00+08:00` : null,
    incident_why: '[To be filled by the guard during investigation]',
  }
}
