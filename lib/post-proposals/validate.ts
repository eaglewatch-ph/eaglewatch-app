// lib/post-proposals/validate.ts — client-safe structural validation of a
// proposal's items, run against the live table before submit/approve.
import { applyItemsToPosts } from './apply-preview'
import { WEEKDAYS, type LivePost, type ProposalItem, type ProposalOp, type Weekday } from './types'
import { validateTemporaryPostFields } from '@/lib/detachment-posts/validate-fields'

export type ValidationIssue = { clientKey: string | null; field: string | null; message: string }

const WEEKDAY_SET = new Set<string>(WEEKDAYS)

/**
 * Deviation #1 nullability (see types.ts): on an `update` item, `null` on
 * post_code/post_name/days_active/shift_filter/post_type means "unchanged"
 * and is legitimate — NOT an error. A `create` or `reactivate` item must
 * carry every field, so `null` there is exactly as invalid as an empty string.
 * Only an *explicit* blank (non-null, empty/whitespace) string is ever an
 * error on an update.
 */
function isEmptyField(op: ProposalOp, value: string | null): boolean {
  if (value == null) return op !== 'update'
  return value.trim() === ''
}
function isEmptyDays(op: ProposalOp, days: Weekday[] | null): boolean {
  if (days == null) return op !== 'update'
  return days.length === 0
}

const codeKey = (code: string | null | undefined) => (code ?? '').trim().toLowerCase()

/** `canBringBack`: only where the editor's "Deactivated posts" list, with its Reactivate button, is on the same screen. */
export function deactivatedCodeMessage(code: string, canBringBack = false): string {
  return `Code "${code}" belongs to a deactivated post at this site. Use another code${canBringBack ? ', or bring that post back below' : ''}.`
}

/** Codes held by deactivated posts, and by posts this request deactivates. The database's unique code rule counts
 *  them, so no other post may take one. A post this request brings back is left out: its code is in use again, and
 *  the duplicate rule keeps every other row off it. */
export function deactivatedPostCodes(live: LivePost[], items: ProposalItem[]): string[] {
  const leaving = new Set(items.flatMap(i => (i.op === 'deactivate' && i.post_id ? [i.post_id] : [])))
  const back = new Set(items.flatMap(i => (i.op === 'reactivate' && i.post_id ? [i.post_id] : [])))
  return live.filter(p => (!p.is_active && !back.has(p.id)) || leaving.has(p.id)).map(p => p.post_code)
}

export function validateProposal(live: LivePost[], items: ProposalItem[], { canBringBack = false }: { canBringBack?: boolean } = {}): ValidationIssue[] {
  const issues: ValidationIssue[] = []
  const retired = new Set(deactivatedPostCodes(live, items).map(codeKey))
  const liveById = new Map(live.map(p => [p.id, p]))

  // --- Per-item rules -------------------------------------------------
  for (const item of items) {
    if (item.op !== 'deactivate') {
      if (isEmptyField(item.op, item.post_code)) {
        issues.push({ clientKey: item.clientKey, field: 'post_code', message: 'Post code is required.' })
      }
      if (isEmptyField(item.op, item.post_name)) {
        issues.push({ clientKey: item.clientKey, field: 'post_name', message: 'Post name is required.' })
      }
      if (isEmptyDays(item.op, item.days_active)) {
        issues.push({ clientKey: item.clientKey, field: 'days_active', message: 'Select at least one day.' })
      } else if (item.days_active != null && item.days_active.some(d => !WEEKDAY_SET.has(d))) {
        issues.push({ clientKey: item.clientKey, field: 'days_active', message: 'Days active contains an invalid day.' })
      }
      // Only a new or changed code: a post keeping its own code takes nothing. A reactivate writes no code at all.
      const code = item.op === 'reactivate' ? '' : codeKey(item.post_code)
      const own = item.post_id ? liveById.get(item.post_id) : undefined
      if (code && code !== codeKey(own?.post_code) && retired.has(code)) {
        // Only a post that is inactive now is in the list to bring back; one this request deactivates is not.
        const listed = canBringBack && live.some(p => !p.is_active && codeKey(p.post_code) === code)
        issues.push({ clientKey: item.clientKey, field: 'post_code', message: deactivatedCodeMessage(item.post_code.trim(), listed) })
      }
    }

    if (item.op !== 'create') {
      const post = item.post_id ? liveById.get(item.post_id) : undefined
      if (!post) {
        issues.push({ clientKey: item.clientKey, field: 'post_id', message: 'This post no longer exists on the live table.' })
      } else if (item.op === 'reactivate' && post.is_active) {
        issues.push({ clientKey: item.clientKey, field: 'post_id', message: `Post ${post.post_code} is already active. Remove it from this request and send it again.` })
      } else if (item.op === 'update' && !post.is_active) {
        // No clientKey: a deactivated post has no grid row to scroll to.
        issues.push({ clientKey: null, field: 'post_id', message: `Post ${post.post_code} is deactivated. Use Reactivate to bring it back, then send the request again.` })
      } else if (item.op === 'deactivate' && !post.is_active) {
        // Reactivate replaces the old change with a row, and Undo on that row drops it.
        issues.push({ clientKey: null, field: 'post_id', message: `Post ${post.post_code} is already deactivated. To clear the old change, use Reactivate under Deactivated posts, then Undo on its row.` })
      }
    }

    // A post already deactivated has no row to give a reason on; it is flagged above.
    if (item.op === 'deactivate' && liveById.get(item.post_id ?? '')?.is_active !== false && (!item.note || item.note.trim() === '')) {
      issues.push({ clientKey: item.clientKey, field: 'note', message: 'A reason is required to deactivate a post.' })
    }

    // Half-filled duty-window pairs — both directions, both shifts.
    if (!!item.ds_start !== !!item.ds_end) {
      issues.push({ clientKey: item.clientKey, field: 'ds_start', message: 'Day-shift start and end must both be set, or both left blank.' })
    }
    if (!!item.ns_start !== !!item.ns_end) {
      issues.push({ clientKey: item.clientKey, field: 'ns_start', message: 'Night-shift start and end must both be set, or both left blank.' })
    }
  }

  // --- Table-level rules, against the after-apply table ---------------
  // (the after table already includes creates, so this covers "duplicate
  // across the after-apply table plus creates" in one pass.)
  const after = applyItemsToPosts(live, items).filter(p => p.is_active)

  // A post coming back holds its code first, so the other row (which can be edited) is the one flagged.
  const codeSeen = new Set<string>()
  for (const p of [...after].sort((a, b) => Number(b.fromItem?.op === 'reactivate') - Number(a.fromItem?.op === 'reactivate'))) {
    // A create item with a null/blank post_code is already flagged above by
    // isEmptyField — skip it here rather than crash on it.
    const key = (p.post_code ?? '').trim().toLowerCase()
    if (!key) continue
    if (codeSeen.has(key)) {
      issues.push({ clientKey: p.fromItem?.clientKey ?? null, field: 'post_code', message: `Duplicate post code "${p.post_code}".` })
    } else {
      codeSeen.add(key)
    }
  }

  const dcs = after.filter(p => p.command_role === 'dc')
  const adcs = after.filter(p => p.command_role === 'adc')
  if (dcs.length > 1) {
    issues.push({ clientKey: null, field: 'command_role', message: `More than one Detachment Commander post (${dcs.length}).` })
  }
  if (adcs.length > 1) {
    issues.push({ clientKey: null, field: 'command_role', message: `More than one Assistant Detachment Commander post (${adcs.length}).` })
  }

  for (const p of after) {
    if (p.command_role === 'dc' && !(p.post_type === 'permanent' && p.shift_filter === 'DS')) {
      issues.push({ clientKey: p.fromItem?.clientKey ?? null, field: 'command_role', message: 'The Detachment Commander post must be permanent day-shift.' })
    }
    if (p.command_role === 'adc' && !(p.post_type === 'permanent' && p.shift_filter === 'NS')) {
      issues.push({ clientKey: p.fromItem?.clientKey ?? null, field: 'command_role', message: 'The Assistant Detachment Commander post must be permanent night-shift.' })
    }
  }

  // A TEMPORARY post must carry every scheduling field explicitly — same
  // rule the Add-post forms + createDetachmentPost enforce
  // (lib/detachment-posts/validate-fields.ts). The approve RPC
  // (apply_post_proposal, supabase/migrations/20260915100100_post_proposal_rpcs.sql)
  // writes ds_start/ds_end/ns_start/ns_end straight from the item (create) or
  // unconditionally (update) with no server-side default, so an unvalidated
  // item creating/updating a post INTO temporary with a missing shift/days/
  // hours approves straight into the same "both hour fields null" row the
  // old Add-post form used to produce. Only posts a proposal item actually
  // TOUCHED are checked (`fromItem` non-null) — an already-live temporary
  // post nobody proposed changes to is out of scope for this proposal.
  for (const p of after) {
    if (!p.fromItem) continue
    const fieldsCheck = validateTemporaryPostFields(p)
    if (!fieldsCheck.ok) {
      issues.push({ clientKey: p.fromItem.clientKey, field: 'post_type', message: fieldsCheck.error })
    }
  }

  return issues
}
