// lib/dmc/dar-source.ts
//
// Pure, client-safe helpers for DMC cells at DAR sites. Ownership itself is
// decided in SQL (dar_owns_hours / dar_owned_dates) and arrives here as data —
// never recompute it in TypeScript. Threshold mirrors the spec (30 minutes).
import { formatPhtTimeIso } from '@/lib/datetime/pht'

export type CellSource = 'dar' | 'soundoff' | 'manual' | 'other'

export function cellSource(source: string | null | undefined, manuallyEdited: boolean): CellSource {
  if (manuallyEdited) return 'manual'
  if (source === 'dar') return 'dar'
  if (source === 'soundoff') return 'soundoff'
  return 'other'
}

export const CELL_SOURCE_BADGE: Record<CellSource, { text: string; title: string } | null> = {
  dar: { text: 'DAR', title: 'Hours from the DAR' },
  soundoff: { text: 'SO', title: 'Hours from sound-offs' },
  manual: { text: 'M', title: 'Corrected by hand' },
  other: null,
}

export type SoundoffSession = {
  guardId: string; guardName: string | null; workDate: string; detachmentId: string
  startAt: string | null; endAt: string | null; hours: number | null; isDayOff: boolean
  darClaims: number; darEntryId: string | null; darDetachmentId: string | null; darDrafts: number
}
export type DarSide = { status: string; timeIn: string | null; timeOut: string | null; hours: number | null }
export type ConflictField = 'status' | 'time_in' | 'time_out' | 'hours'
export type Comparison = { kind: 'no_soundoff' } | { kind: 'agree' } | { kind: 'conflict'; fields: ConflictField[] }

export const CONFLICT_TOLERANCE_MIN = 30
const ms = (iso: string) => Date.parse(iso)

export function spanHours(s: SoundoffSession): number | null {
  if (!s.startAt || !s.endAt) return null
  return Math.round(((ms(s.endAt) - ms(s.startAt)) / 3_600_000) * 100) / 100
}

/** Display only (suggestion label, panel). The conflict check uses s.hours (declared). */
export function sessionHours(s: SoundoffSession): number | null {
  return s.hours ?? spanHours(s)
}

export function isSessionComplete(s: SoundoffSession | null): boolean {
  if (!s) return false
  return s.isDayOff || (s.startAt !== null && s.endAt !== null)
}

export function compareDarToSoundoff(dar: DarSide, s: SoundoffSession | null, toleranceMin = CONFLICT_TOLERANCE_MIN): Comparison {
  if (!s) return { kind: 'no_soundoff' }
  if (dar.status !== (s.isDayOff ? 'day_off' : 'present')) return { kind: 'conflict', fields: ['status'] }
  if (s.isDayOff) return { kind: 'agree' }
  const tolMs = toleranceMin * 60_000
  const fields: ConflictField[] = []
  // A missing SOUND-OFF side is not compared; a missing DAR side against a present
  // sound-off time is a disagreement (a start-only DAR vs a complete sound-off — Decision 18).
  if (s.startAt && (!dar.timeIn || Math.abs(ms(dar.timeIn) - ms(s.startAt)) >= tolMs)) fields.push('time_in')
  if (s.endAt && (!dar.timeOut || Math.abs(ms(dar.timeOut) - ms(s.endAt)) >= tolMs)) fields.push('time_out')
  const soHours = s.hours // declared hours only (owner decision 2026-10-08)
  if (dar.hours !== null && soHours !== null && Math.abs(dar.hours - soHours) * 60 >= toleranceMin - 1e-9) fields.push('hours')
  return fields.length ? { kind: 'conflict', fields } : { kind: 'agree' }
}

export type ResolutionLite = {
  choice: 'keep_dar' | 'use_soundoff'; resolvedAt: string; resolvedByName: string | null; note: string | null
  dar: DarSide; soundoff: { startAt: string | null; endAt: string | null; isDayOff: boolean; hours: number | null }
}

const sameInstant = (a: string | null, b: string | null) => (a === null || b === null ? a === b : ms(a) === ms(b))
const sameHours = (a: number | null, b: number | null) => (a === null || b === null ? a === b : Math.abs(a - b) < 0.005)

export function isConflictOpen(cmp: Comparison, dar: DarSide, s: SoundoffSession | null, latest: ResolutionLite | null): boolean {
  if (cmp.kind !== 'conflict' || !s) return false
  if (!latest) return true
  const sameDar = latest.dar.status === dar.status && sameInstant(latest.dar.timeIn, dar.timeIn)
    && sameInstant(latest.dar.timeOut, dar.timeOut) && sameHours(latest.dar.hours, dar.hours)
  const sameSo = latest.soundoff.isDayOff === s.isDayOff && sameInstant(latest.soundoff.startAt, s.startAt)
    && sameInstant(latest.soundoff.endAt, s.endAt) && sameHours(latest.soundoff.hours, s.hours)
  return !(sameDar && sameSo)
}

export type Suggestion = { label: string; title: string; complete: boolean }

export function suggestionFor(s: SoundoffSession): Suggestion {
  if (s.isDayOff) return { label: 'D', title: 'Sound-off says day off — no DAR entry yet', complete: true }
  if (s.startAt && s.endAt) {
    const h = sessionHours(s) ?? 0
    return { label: `≈${h.toFixed(1)}`, title: `Sounded off ${formatPhtTimeIso(s.startAt)}–${formatPhtTimeIso(s.endAt)} — no DAR entry yet`, complete: true }
  }
  if (s.startAt) return { label: 'in', title: `Sounded in at ${formatPhtTimeIso(s.startAt)} — no DAR entry yet`, complete: false }
  if (s.endAt) return { label: 'out', title: `Sounded out at ${formatPhtTimeIso(s.endAt)} — no DAR entry yet`, complete: false }
  return { label: '?', title: 'Sound-off recorded no times — no DAR entry yet', complete: false }
}

export type ConflictToken = { cell_updated_at: string | null; start_at: string | null; end_at: string | null; is_day_off: boolean; hours: number | null }

/** Never round-trip cell_updated_at through Date — Postgres keeps microseconds. */
export function conflictToken(cellUpdatedAt: string | null, s: SoundoffSession): ConflictToken {
  return { cell_updated_at: cellUpdatedAt, start_at: s.startAt, end_at: s.endAt, is_day_off: s.isDayOff, hours: s.hours }
}

export type DarConflictView = {
  guardId: string; workDate: string; detachmentId: string; darEntryId: string | null
  dar: DarSide; soundoff: SoundoffSession; fields: ConflictField[]; open: boolean
  blocked: null | 'multiple_dar_entries'; token: ConflictToken; history: ResolutionLite[]; cellEdited: boolean
}
export type MissingDarGuard = { guardId: string; guardName: string; dates: Array<{ date: string; draft: boolean }> }
export type DuplicateDarClaim = { guardId: string; guardName: string; date: string }
export type DarBlockInfo = {
  ownsFrom: string | null; ownedDates: Record<string, true>; canAmendDates: Record<string, true>
  openDate: string | null; missing: MissingDarGuard[]; suggestions: Record<string, Record<string, Suggestion>>
  /** Guards on 2+ DAR entries for a date with no local unedited DAR cell to hang a blocked view on (Decision 19). */
  duplicates: DuplicateDarClaim[]
}
export type CellFacts = {
  source: string | null; edited: boolean; status: string
  timeIn: string | null; timeOut: string | null; hours: number | null; updatedAt: string | null
}

export function darHrefPath(date: string): string {
  return `/dashboard/supervisors-portal/daily-reports/${date}/dar`
}

const asRecord = (xs: Iterable<string>) => Object.fromEntries([...xs].map((x) => [x, true as const])) as Record<string, true>

export function buildDarBlock(input: {
  detachmentId: string; ownsFrom: string | null; ownedDates: Set<string>; amendableDates: Set<string>
  dates: string[]; today: string
  cells: Map<string, Map<string, CellFacts>>; sessions: SoundoffSession[]; resolutions: Map<string, ResolutionLite[]>
}): { block: DarBlockInfo | null; conflicts: Map<string, DarConflictView> } {
  const conflicts = new Map<string, DarConflictView>()
  const owned = input.dates.filter((d) => input.ownedDates.has(d))
  if (owned.length === 0) return { block: null, conflicts }
  const ownedInRange = new Set(owned)
  const suggestions: Record<string, Record<string, Suggestion>> = {}
  const missing = new Map<string, MissingDarGuard>()
  const duplicates: DuplicateDarClaim[] = []

  for (const s of input.sessions) {
    if (s.detachmentId !== input.detachmentId || !ownedInRange.has(s.workDate)) continue
    const key = `${s.guardId}|${s.workDate}`
    const cell = input.cells.get(s.guardId)?.get(s.workDate) ?? null

    if (s.darClaims === 0) {
      if (!cell && input.cells.has(s.guardId)) (suggestions[s.guardId] ??= {})[s.workDate] = suggestionFor(s)
      // A day-off sound-off claims no attendance, so there is nothing to "miss" on the DAR: it is not listed (the faded D
      // suggestion above still shows on an empty cell, the way the grid already renders a day off).
      if (!s.isDayOff) {
        const m = missing.get(s.guardId) ?? { guardId: s.guardId, guardName: s.guardName ?? 'Unknown guard', dates: [] }
        m.dates.push({ date: s.workDate, draft: s.darDrafts > 0 })
        missing.set(s.guardId, m)
      }
      continue
    }
    const darCell = cell && !cell.edited && cell.source === 'dar' ? cell : null
    // Resolutions are site-scoped: a "Keep DAR" made at another site must not close this site's conflict.
    const history = input.resolutions.get(`${input.detachmentId}|${key}`) ?? []
    // Before the local-cell check: a competing claim may have moved the only cell to
    // another site, and that site may show nothing (Decision 19).
    if (s.darClaims > 1) {
      if (darCell) {
        conflicts.set(key, { guardId: s.guardId, workDate: s.workDate, detachmentId: input.detachmentId, darEntryId: null,
          dar: { status: darCell.status, timeIn: darCell.timeIn, timeOut: darCell.timeOut, hours: darCell.hours },
          soundoff: s, fields: [], open: true, blocked: 'multiple_dar_entries',
          token: conflictToken(darCell.updatedAt, s), history, cellEdited: false })
      } else {
        duplicates.push({ guardId: s.guardId, guardName: s.guardName ?? 'Unknown guard', date: s.workDate })
      }
      continue
    }
    if (!darCell) continue
    const darSide: DarSide = { status: darCell.status, timeIn: darCell.timeIn, timeOut: darCell.timeOut, hours: darCell.hours }
    if (s.darDetachmentId !== input.detachmentId) continue
    const cmp = compareDarToSoundoff(darSide, s)
    if (cmp.kind !== 'conflict') continue
    conflicts.set(key, { guardId: s.guardId, workDate: s.workDate, detachmentId: input.detachmentId, darEntryId: s.darEntryId,
      dar: darSide, soundoff: s, fields: cmp.fields, open: isConflictOpen(cmp, darSide, s, history[0] ?? null),
      blocked: null, token: conflictToken(darCell.updatedAt, s), history, cellEdited: false })
  }

  const amendOwned = [...owned].sort().filter((d) => input.amendableDates.has(d))
  const openDate = amendOwned.length === 0 ? null
    : amendOwned.includes(input.today) ? input.today
    : (amendOwned.filter((d) => d < input.today).pop() ?? amendOwned[0])
  return {
    block: {
      ownsFrom: input.ownsFrom, ownedDates: asRecord(owned), canAmendDates: asRecord(amendOwned), openDate,
      missing: [...missing.values()].map((m) => ({ ...m, dates: [...m.dates].sort((a, b) => a.date.localeCompare(b.date)) }))
        .sort((a, b) => a.guardName.localeCompare(b.guardName)),
      suggestions,
      duplicates: duplicates.sort((a, b) => a.guardName.localeCompare(b.guardName) || a.date.localeCompare(b.date)),
    },
    conflicts,
  }
}
