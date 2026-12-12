// lib/dar/duplicate-guard.ts
//
// §5.3 — "the same guard on two rows collapses to one payroll row".
//
// `dtr_entries` is UNIQUE(guard_id, work_date) (007_dtr.sql:22) and
// `upsert_dtr_from_dar` keys every row it writes on exactly that pair. So two
// signed `dar_entries` rows naming the same guard on the same date do not
// produce two payroll rows — they produce ONE, last writer wins:
//
//   * a guard filed on DS *and* NS is paid 12 hours for 24 worked;
//   * a guard filed on two posts loses one of them entirely;
//   * whichever row happens to be written last decides, and nothing anywhere
//     reports that the other one vanished.
//
// The database cannot express the rule as a constraint — see the "what is
// deliberately NOT here" section of
// supabase/migrations/20260911180000_dar_dtr_orphan_and_negative_hours.sql for
// why a partial unique index is unsafe (partial + DEFERRABLE do not coexist in
// Postgres, and an immediate index raises a spurious 23505 when a supervisor
// swaps two guards between two posts inside one upsert). So the rule lives here
// instead, and every application path that can put a guard on a NON-DRAFT row
// calls it: `performDarSubmit` (supervisor + admin submit), `saveDarEntry` (the
// amendment path of the supervisor cards and the admin draft button) and
// `amendDAR` (the admin single-field patch).
//
// Since 20270116210000 the DATABASE refuses the same thing for real: a side table
// `dar_payroll_claims` carries a deferred UNIQUE (guard_id, work_date), so two
// sites' signed lines for one guard-day cannot both commit even when the two
// saves race each other. The checks in this file stay as the friendly first line
// (they name the other site before anything is written); `isDarClaimRefusal`
// recognises the database's refusal for the race the check cannot see.
//
// Drafts are deliberately not policed. A draft asserts nothing to payroll, and
// refusing one would make the ordinary "assign, look again, move them" edit
// impossible without clearing the first cell.

export type DarGuardSlot = {
  postId: string
  shift: 'DS' | 'NS' | string
  guardId: string | null
  /**
   * Does this row claim the guard's one `dtr_entries` row for the day?
   * `BORROWED` does not (20260911200000) — the guard is at another detachment
   * and that site's DAR owns their payroll row, so naming them here is a roster
   * fact and clashes with nothing. Defaults to true: a caller that has not
   * thought about it gets the strict answer.
   */
  claimsPayroll?: boolean
}

export type DuplicateGuardGroup = {
  guardId: string
  slots: DarGuardSlot[]
}

/**
 * Slots inside ONE report that name the same guard more than once. Pure.
 *
 * Ignored: unmanned slots (several posts can legitimately be unmanned) and
 * slots that claim no payroll row — the rule exists only because
 * `dtr_entries` is UNIQUE(guard_id, work_date), so a row that writes nothing
 * cannot be half of a collision.
 */
export function findDuplicateGuardSlots(slots: DarGuardSlot[]): DuplicateGuardGroup[] {
  const byGuard = new Map<string, DarGuardSlot[]>()
  for (const s of slots) {
    if (!s.guardId) continue
    if (s.claimsPayroll === false) continue
    const list = byGuard.get(s.guardId)
    if (list) list.push(s)
    else byGuard.set(s.guardId, [s])
  }
  const out: DuplicateGuardGroup[] = []
  for (const [guardId, list] of byGuard) {
    if (list.length > 1) out.push({ guardId, slots: list })
  }
  return out
}

/** A signed DAR row, somewhere, that already owns this (guard, work_date). */
export type ExistingGuardClaim = {
  guardId: string
  detachmentId: string
  detachmentName: string | null
  postName: string | null
  shift: string
}

/** `Post 3 (NS)` — the phrase both messages below are built out of. */
function slotLabel(postName: string | null | undefined, postId: string, shift: string): string {
  return `${postName?.trim() || postId} (${shift})`
}

const PAYROLL_RULE =
  'Payroll keeps one attendance row per guard per day, so only one of them would be paid.'

/**
 * The message for a duplicate INSIDE the report being written. Fully
 * self-serviceable: every post named is on the page in front of the user.
 */
export function duplicateWithinReportMessage(
  groups: DuplicateGuardGroup[],
  guardName: (guardId: string) => string,
  postName: (postId: string) => string | null,
): string {
  const parts = groups.map(g => {
    const where = g.slots.map(s => slotLabel(postName(s.postId), s.postId, s.shift)).join(' and ')
    return `${guardName(g.guardId)} is on ${where}`
  })
  const shown = parts.slice(0, 3).join('; ') + (parts.length > 3 ? `; +${parts.length - 3} more` : '')
  return `${shown}. ${PAYROLL_RULE} Put a different guard on one of them, or mark it unmanned.`
}

/**
 * The message for a clash with a row that is NOT in this report — the same
 * detachment on a post that is no longer on the roster, or another detachment
 * entirely (a borrowed guard filed at both their home site and the site they
 * are covering). The second case is not self-serviceable, so the message says
 * where the other row is rather than asking for an edit the user cannot make.
 */
export function existingClaimMessage(
  claims: ExistingGuardClaim[],
  guardName: (guardId: string) => string,
): string {
  const parts = claims.map(c => {
    const where = slotLabel(c.postName, 'another post', c.shift)
    return c.detachmentName
      ? `${guardName(c.guardId)} is already on the signed DAR for ${c.detachmentName} — ${where}`
      : `${guardName(c.guardId)} is already on another signed DAR for this date — ${where}`
  })
  const shown = parts.slice(0, 3).join('; ') + (parts.length > 3 ? `; +${parts.length - 3} more` : '')
  return `${shown}. ${PAYROLL_RULE} Take the guard off one of the two reports, or ask the office which site they are counted at.`
}

/**
 * Read every SIGNED dar_entries row that already claims one of `guardIds` on
 * `workDate`, minus the rows the caller is itself writing.
 *
 * MUST be given a service-role client. A supervisor's own session can only
 * SELECT dar_entries for detachments they cover, so the clash that matters most
 * — the same guard signed for at a DIFFERENT detachment — would be filtered
 * away by RLS and the check would pass vacuously. The probe is read-only and
 * narrowed to one date and an explicit id list.
 *
 * `ignore` receives each candidate's natural key so the caller can drop the
 * rows its own write is about to overwrite.
 *
 * A guard whose guard-day has the office's PENDING decision "count at <detachmentId>" (Count at B, B has not filed yet) is dropped from the
 * result: the database completes the move when this very save lands, so refusing here would block B before it can. The read is the
 * service-role `dar_pending_claim_moves`; if it fails the holders are KEPT (today's refusal; a retry works).
 *
 * `payrollCodes` is the set of status codes that actually write a dtr_entries
 * row — `dar_status_codes.propagates_to_dtr`, read via `loadPayrollClaimingCodes`.
 * A `BORROWED` row elsewhere is NOT a clash: the guard is on loan and that
 * row claims nothing. Passing the set explicitly (rather than looking it up in
 * here) keeps the hot submit path to the one fetch it already makes.
 */
export async function loadExistingGuardClaims(
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  adminClient: any,
  args: {
    workDate: string
    guardIds: string[]
    payrollCodes: string[]
    /** The site the caller is writing for: a pending "count at" decision for this site lets its guards through. */
    detachmentId: string
    ignore: (key: { detachmentId: string; postId: string; shift: string }) => boolean
  },
): Promise<ExistingGuardClaim[]> {
  const ids = Array.from(new Set(args.guardIds.filter(Boolean)))
  if (ids.length === 0) return []
  // An empty set would silently make every row a non-claim, which is the
  // failure mode this whole check exists to prevent. Treat it as "unknown" and
  // fall back to the strict reading: every non-draft row claims.
  const codes = Array.from(new Set(args.payrollCodes.filter(Boolean)))

  // One DAR is at most ~21 posts x 2 shifts, so this list stays far under the
  // URL-length ceiling the wide-scope rule is about; the filter is on guard_id,
  // not on a scope column.
  let q = adminClient
    .from('dar_entries')
    .select('guard_id, detachment_id, post_id, shift, status_code, post_name_at_submit, detachments(name)')
    .eq('work_date', args.workDate)
    .in('guard_id', ids)
    .neq('draft_or_submitted', 'draft')
  if (codes.length > 0) q = q.in('status_code', codes)
  const { data, error } = await q
  if (error || !data) return []

  const out: ExistingGuardClaim[] = []
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  for (const r of data as any[]) {
    const key = {
      detachmentId: String(r.detachment_id),
      postId: String(r.post_id),
      shift: String(r.shift),
    }
    if (args.ignore(key)) continue
    out.push({
      guardId: String(r.guard_id),
      detachmentId: key.detachmentId,
      detachmentName: r.detachments?.name ?? null,
      postName: r.post_name_at_submit ?? null,
      shift: key.shift,
    })
  }
  if (out.length === 0) return out

  // Pending moves TO the writing site pass (C9). Any failure keeps the holders.
  try {
    const { data: pending, error: pendingErr } = await adminClient.rpc('dar_pending_claim_moves', {
      p_detachment: args.detachmentId,
      p_date: args.workDate,
      p_guards: Array.from(new Set(out.map(c => c.guardId))),
    })
    if (!pendingErr && Array.isArray(pending) && pending.length > 0) {
      const passes = new Set((pending as unknown[]).map(v => String(v)))
      return out.filter(c => !passes.has(c.guardId))
    }
  } catch {
    // keep the holders
  }
  return out
}

/**
 * The status codes that write a `dtr_entries` row — i.e. the ones that can
 * collide on `UNIQUE(guard_id, work_date)`. `dar_status_codes` is 16 rows, so
 * this is a cheap read; `performDarSubmit` already fetches the table and passes
 * its own copy instead of calling this.
 *
 * Returns `[]` when the read fails, which `loadExistingGuardClaims` reads as
 * "unknown" and resolves strictly (every non-draft row claims) rather than
 * waving the write through.
 */
export async function loadPayrollClaimingCodes(
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  client: any,
): Promise<string[]> {
  const { data } = await client
    .from('dar_status_codes').select('code').eq('propagates_to_dtr', true)
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  return ((data ?? []) as any[]).map(c => String(c.code)).filter(Boolean)
}

/**
 * `full_name` for a small set of employee ids, for the messages above. Falls
 * back to the raw id so a lookup failure degrades to something still
 * identifiable rather than to "undefined".
 */
export async function loadGuardNames(
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  client: any,
  guardIds: string[],
): Promise<(guardId: string) => string> {
  const ids = Array.from(new Set(guardIds.filter(Boolean)))
  const byId = new Map<string, string>()
  if (ids.length > 0) {
    const { data } = await client.from('employees').select('id, full_name').in('id', ids)
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    for (const e of ((data ?? []) as any[])) {
      if (e?.id && e?.full_name) byId.set(String(e.id), String(e.full_name))
    }
  }
  return (guardId: string) => byId.get(guardId) ?? guardId
}

// ── The database's own refusal (dar_payroll_claims) ───────────────────────────
//
// Task 0 findings (private stack 2026-12-02, real user JWTs, supabase-js maps the PostgREST body 1:1):
//
//   path                                              HTTP  error.code  message                                                    details
//   (a) batch upsert (performDarSubmit shape)         409   23505       duplicate key ... "dar_payroll_claims_guard_day_key"        null
//   (b) rpc dar_save_entry_locked amending a signed   409   23505       same                                                       null
//   (c) admin PATCH (amendDAR shape)                  409   23505       same                                                       null
//   (d) control: unrelated 23505 (dar_entries_pkey)   409   23505       names a different constraint                               null
//   (e) control: stale optimistic lock                200   (none)      comes back as DATA (conflict: true), never an error        -
//
// In (a)-(c) nothing was written (the whole batch rolled back). The constraint name rides in `message`; `details` is null today and is checked
// too, defensively. Any OTHER 23505 (case d) is not a claim refusal and keeps the generic already-saved copy.
export const DAR_CLAIM_CONSTRAINT = 'dar_payroll_claims_guard_day_key'

export function isDarClaimRefusal(
  error: { code?: string | null; message?: string | null; details?: string | null } | null | undefined,
): boolean {
  if (!error || error.code !== '23505') return false
  return `${error.message ?? ''}${error.details ?? ''}`.includes(DAR_CLAIM_CONSTRAINT)
}

export type ClaimHoldersResult = { ok: true; claims: ExistingGuardClaim[] } | { ok: false }

/**
 * Who holds each guard's claim for the day, read from `dar_payroll_claims` after the database refused a write. MUST be given a
 * service-role client (the table admits no session role). FAIL-CLOSED: a read error returns `{ ok: false }` so the caller shows the
 * lookup-failed copy and records nothing; an empty `claims` means the holder released between the refusal and this read.
 * Names come from separate `.in()` reads (no FK embedding); a failed NAME read only degrades the wording.
 */
export async function loadClaimHolders(
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  adminClient: any,
  args: {
    workDate: string
    guardIds: string[]
    ignore: (key: { detachmentId: string; postId: string; shift: string }) => boolean
  },
): Promise<ClaimHoldersResult> {
  const ids = Array.from(new Set(args.guardIds.filter(Boolean)))
  if (ids.length === 0) return { ok: true, claims: [] }
  const { data, error } = await adminClient
    .from('dar_payroll_claims')
    .select('guard_id, detachment_id, post_id, shift')
    .eq('work_date', args.workDate)
    .in('guard_id', ids)
  if (error || !data) return { ok: false }
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const rows = (data as any[]).filter(r => !args.ignore({
    detachmentId: String(r.detachment_id), postId: String(r.post_id), shift: String(r.shift),
  }))
  if (rows.length === 0) return { ok: true, claims: [] }
  const detIds = Array.from(new Set(rows.map(r => String(r.detachment_id))))
  const postIds = Array.from(new Set(rows.map(r => String(r.post_id))))
  const [dets, posts] = await Promise.all([
    adminClient.from('detachments').select('id, name').in('id', detIds),
    adminClient.from('detachment_posts').select('id, post_name').in('id', postIds),
  ])
  const detName = new Map<string, string>()
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  for (const d of ((dets?.data ?? []) as any[])) if (d?.id && d?.name) detName.set(String(d.id), String(d.name))
  const postName = new Map<string, string>()
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  for (const p of ((posts?.data ?? []) as any[])) if (p?.id && p?.post_name) postName.set(String(p.id), String(p.post_name))
  return {
    ok: true,
    claims: rows.map(r => ({
      guardId: String(r.guard_id),
      detachmentId: String(r.detachment_id),
      detachmentName: detName.get(String(r.detachment_id)) ?? null,
      postName: postName.get(String(r.post_id)) ?? null,
      shift: String(r.shift),
    })),
  }
}
