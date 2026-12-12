// lib/store-shifts/backfill.ts
//
// Pure planner for the admin bulk duty-window backfill tool. Fills a shift's
// window ONLY when BOTH its start and end columns are currently null (empty
// string counts as null too) — it never overwrites an existing window, even
// partially. Each site (BackfillItem) carries its OWN target window, so sites
// can be given different DS/NS times (needed for McDonald's, where store
// hours genuinely vary) while the uniform case is still a one-click "apply
// the same window to every selected site" at the caller/UI layer. NS is
// considered only when !dayOnly and both nsStart/nsEnd are provided for that
// item. DS is considered only when the item carries a DS pair (dsStart and
// dsEnd), so a night-only item never touches a blank DS. A site with nothing
// fillable is reported in `skipped`.
//
// The server action (backfill-window-actions.ts) re-reads current values
// server-side and re-runs this planner so a stale client selection can never
// cause an overwrite.

export interface BackfillCurrent {
  id: string
  duty_ds_start: string | null
  duty_ds_end: string | null
  duty_ns_start: string | null
  duty_ns_end: string | null
}

export interface BackfillWindow {
  dsStart?: string
  dsEnd?: string
  nsStart?: string
  nsEnd?: string
}

const TIME_RE = /^([01]\d|2[0-3]):[0-5]\d$/

/** Server-side shape check shared by the action and its tests. Each item needs
 *  a detId and at least one COMPLETE pair (DS or NS); a half pair is an error,
 *  never silently dropped. For a day-only client (`dayOnly`) an NS-only item
 *  is rejected: planBackfill would ignore its NS pair and report a misleading
 *  "already set" skip. Returns the user-facing error or null. */
export function validateBackfillItems(
  items: { detId: string; dsStart?: string; dsEnd?: string; nsStart?: string; nsEnd?: string }[],
  dayOnly: boolean,
): string | null {
  for (const it of items) {
    const ds = [it.dsStart, it.dsEnd].filter(Boolean).length
    const ns = [it.nsStart, it.nsEnd].filter(Boolean).length
    if (!it.detId || ds === 1 || ns === 1 || (ds === 0 && ns === 0)) {
      return 'Each selected site needs a complete day or night window.'
    }
    if (dayOnly && ns === 2 && ds === 0) return 'This client has no night shift — send a day window.'
    for (const t of [it.dsStart, it.dsEnd, it.nsStart, it.nsEnd]) {
      if (t && !TIME_RE.test(t)) return 'Times must be HH:MM (24-hour).'
    }
  }
  return null
}

export interface BackfillItem {
  current: BackfillCurrent
  window: BackfillWindow
}

export interface BackfillUpdate {
  id: string
  payload: Record<string, string>
  before: Record<string, null>
}

export interface BackfillSkip {
  id: string
  reason: 'already_set'
}

export interface BackfillPlan {
  updates: BackfillUpdate[]
  skipped: BackfillSkip[]
}

const isNull = (v: string | null | undefined): boolean => v == null || v === ''

export function planBackfill(items: BackfillItem[], dayOnly: boolean): BackfillPlan {
  const updates: BackfillUpdate[] = []
  const skipped: BackfillSkip[] = []

  for (const { current: c, window } of items) {
    const payload: Record<string, string> = {}
    const before: Record<string, null> = {}

    if (window.dsStart && window.dsEnd && isNull(c.duty_ds_start) && isNull(c.duty_ds_end)) {
      payload.duty_ds_start = window.dsStart
      payload.duty_ds_end = window.dsEnd
      before.duty_ds_start = null
      before.duty_ds_end = null
    }

    if (
      !dayOnly &&
      window.nsStart &&
      window.nsEnd &&
      isNull(c.duty_ns_start) &&
      isNull(c.duty_ns_end)
    ) {
      payload.duty_ns_start = window.nsStart
      payload.duty_ns_end = window.nsEnd
      before.duty_ns_start = null
      before.duty_ns_end = null
    }

    if (Object.keys(payload).length === 0) {
      skipped.push({ id: c.id, reason: 'already_set' })
    } else {
      updates.push({ id: c.id, payload, before })
    }
  }

  return { updates, skipped }
}
