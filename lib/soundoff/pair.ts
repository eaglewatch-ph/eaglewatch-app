// Pure helper: groups raw guard_soundoffs rows into duty Sessions.
//
// A Session is one row in the Sound-off History table:
//   - kind='session'  → a Start of Duty (and optionally its matching End)
//   - kind='day_off'  → a single day-off entry
//
// Walking algorithm (per guard, ascending by submitted_at):
//   - On 'start': if a current open Start exists, emit it as an open session
//                 (end=null) and start tracking the new one.
//   - On 'end' with a current open Start: emit the paired session and reset.
//   - On 'end' with no open Start: emit as orphan-end (start=null, end=row).
//   - On 'day_off': emit as a day-off session.
//   - At end of timeline: any leftover Start emits as an open session.
//
// This is shared by both the Guard list page and the SA dashboard so the two
// portals agree on what counts as "open" / "orphan" / "paired".

export type SoundoffRowMin = {
  id: string
  type: 'start' | 'end' | 'day_off'
  shift: string | null
  hours_rendered: number | null
  photo_url: string | null
  // Set when the photo file was deleted by the old orphan cleanup (photo_url kept).
  photo_lost_at?: string | null
  photo_lost_reason?: string | null
  latitude: number | null
  longitude: number | null
  submitted_at: string
  updated_at: string | null
  detachment_id: string | null
  // owner — generic so the same helper works for guard or SA rows
  owner_id: string
  // submitted_by + filed_on_behalf feed the per-leg write rights (own report = submitted by the viewer AND not filed on behalf)
  submitted_by: string
  filed_on_behalf?: boolean | null
  // the guard the sound-off is for (the page's `owner_id`), needed to resolve a staff leg's authoritative anchor
  guard_id?: string
}

export type GuardMeta = {
  id: string
  full_name: string
  guard_code: string | null
  position: string | null
}

export type DetachmentMeta = {
  id: string
  name: string
  city: string | null
}

export type Session = {
  // Stable React key. For paired/open sessions this is the start row id; for
  // orphan-end it's `orphan-end:${end.id}`; for day-off it's `day_off:${row.id}`.
  key: string
  kind: 'session' | 'day_off'
  // Owner — guard or SA row. Resolved to display name by the caller.
  owner: GuardMeta
  detachment: DetachmentMeta | null
  sa_name: string | null
  shift: 'DS' | 'NS' | null
  hours_rendered: number | null
  start: SoundoffRowMin | null
  end: SoundoffRowMin | null
  day_off: SoundoffRowMin | null
  // True when a Start exists but no End yet — drives the amber Pending pill.
  is_open: boolean
  // True when an End exists with no preceding Start in the visible window —
  // drives a Risk flag.
  is_orphan_end: boolean
  // Sort key — DESC by this in the caller.
  sort_at: string
}

export function pairSoundoffs({
  rows,
  ownerById,
  detachmentById,
  saByDetachment,
}: {
  rows: SoundoffRowMin[]
  ownerById: Map<string, GuardMeta>
  detachmentById: Map<string, DetachmentMeta>
  saByDetachment: Map<string, string>
}): Session[] {
  // Group rows per owner (guard_id or sa_id), ascending by submitted_at.
  const byOwner = new Map<string, SoundoffRowMin[]>()
  for (const r of rows) {
    if (!byOwner.has(r.owner_id)) byOwner.set(r.owner_id, [])
    byOwner.get(r.owner_id)!.push(r)
  }
  for (const list of byOwner.values()) {
    list.sort((a, b) => a.submitted_at.localeCompare(b.submitted_at))
  }

  function buildSession(start: SoundoffRowMin | null, end: SoundoffRowMin | null, kind: 'session' = 'session'): Session {
    const detachmentRef = (start ?? end)?.detachment_id ?? null
    const detachment = detachmentRef ? detachmentById.get(detachmentRef) ?? null : null
    const owner = ownerById.get((start ?? end)!.owner_id) ?? {
      id: (start ?? end)!.owner_id, full_name: '—', guard_code: null, position: null,
    }
    const sa_name = detachmentRef ? saByDetachment.get(detachmentRef) ?? null : null

    const shift = (start?.shift ?? end?.shift ?? null) as 'DS' | 'NS' | null
    const hours = end?.hours_rendered ?? null
    return {
      key: start?.id ?? `orphan-end:${end!.id}`,
      kind,
      owner,
      detachment,
      sa_name,
      shift,
      hours_rendered: hours,
      start,
      end,
      day_off: null,
      is_open: !!start && !end,
      is_orphan_end: !start && !!end,
      sort_at: end?.submitted_at ?? start?.submitted_at ?? '',
    }
  }

  function buildDayOff(row: SoundoffRowMin): Session {
    const detachment = row.detachment_id ? detachmentById.get(row.detachment_id) ?? null : null
    const owner = ownerById.get(row.owner_id) ?? {
      id: row.owner_id, full_name: '—', guard_code: null, position: null,
    }
    return {
      key: `day_off:${row.id}`,
      kind: 'day_off',
      owner,
      detachment,
      sa_name: detachment ? saByDetachment.get(detachment.id) ?? null : null,
      shift: null,
      hours_rendered: null,
      start: null,
      end: null,
      day_off: row,
      is_open: false,
      is_orphan_end: false,
      sort_at: row.submitted_at,
    }
  }

  const sessions: Session[] = []
  for (const timeline of byOwner.values()) {
    let currentStart: SoundoffRowMin | null = null
    for (const r of timeline) {
      if (r.type === 'day_off') {
        sessions.push(buildDayOff(r))
        continue
      }
      if (r.type === 'start') {
        if (currentStart) sessions.push(buildSession(currentStart, null))
        currentStart = r
        continue
      }
      if (r.type === 'end') {
        if (currentStart) {
          sessions.push(buildSession(currentStart, r))
          currentStart = null
        } else {
          sessions.push(buildSession(null, r))
        }
      }
    }
    if (currentStart) sessions.push(buildSession(currentStart, null))
  }

  // DESC by latest event time so newest sessions appear first.
  sessions.sort((a, b) => b.sort_at.localeCompare(a.sort_at))
  return sessions
}

// Detect whether a guard / SA has an open Start with no later End.
// Used by submitGuardSoundoff and submitSASoundoff before allowing a new Start.
//
// NOTE: callers pass the rows already filtered by owner. This is a pure helper
// — DB queries live in the actions.
export function findOpenSession(rowsAsc: SoundoffRowMin[]): SoundoffRowMin | null {
  let currentStart: SoundoffRowMin | null = null
  for (const r of rowsAsc) {
    if (r.type === 'start') {
      currentStart = r
    } else if (r.type === 'end' && currentStart) {
      currentStart = null
    }
  }
  return currentStart
}
