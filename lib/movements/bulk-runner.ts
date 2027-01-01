// lib/movements/bulk-runner.ts
//
// The client-driven run behind Guard Movements' bulk actions (spec §5.2, §5.4): resolve the
// selection on the server (one call, capped), then send the eligible rows to
// `bulkTransitionMovements` in sequential chunks of ≤ GM_CHUNK so no request is long, and
// classify EVERY row exactly once: applied, skipped (known not changed), or a warning (the
// movement may have changed and an admin must look). Client-safe: the two server actions
// are injected, so this is unit-testable and imports only types from server modules.
//
// A chunk call that REJECTS (network, a deploy) may still have committed some or all rows,
// and its request may still be running when we look, so a re-read can never prove "not
// changed": every such row becomes a warning, never a skip (Codex recheck R2).

import type { BulkProgress, BulkResult, BulkSelection } from '@/components/admin/queue-page/bulk-selection'
import {
  GM_ACTION_TARGET, GM_CHUNK,
  type GmBulkAction, type GmBulkRowResult,
} from '@/lib/movements/bulk-eligibility'
import { accountGateText, type AccountGateBody } from '@/lib/auth/account-gate'
import { isSignedOutRejection } from '@/lib/auth/signed-out'
import type { GmResolveResult } from '@/lib/movements/resolve-selection'
import type { MovementStatus } from '@/lib/movements/transitions-data'

export type GmResolveFn = (i: { selection: BulkSelection; action: GmBulkAction }) => Promise<GmResolveResult>
export type GmTransitionFn = (i: {
  ids: string[]
  toStatus: MovementStatus
  fromStatus?: MovementStatus
  reason?: string
}) => Promise<{ ok: true; results: GmBulkRowResult[] } | { ok: false; error: string }>

type Item = { id: string; reason: string; label?: string; href?: string }
type OkResult = Extract<BulkResult, { ok: true }>
/** GM-only: assignable to BulkResult (so `onBulk` can return it). `touched` tells the caller to
 *  refresh the page — true when ANY row may have changed (applied, partial, follow-up, parked,
 *  unknown, lost response). `rejected` is true when a chunk call REJECTED (the server may be unreachable): the
 *  caller must then refresh through useSafeRefresh, never a bare router.refresh(). `signedOut` is true when a chunk was rejected
 *  as signed out (the action ran no write): the caller must NOT re-read the page (it would redirect to /login) and shows the
 *  signed-out note instead. `gated` is the same case for an account-gate answer (#724): no re-read, and that sentence is
 *  shown instead. The shared BulkResult carries none of these. */
export type GmBulkResult = (OkResult & { touched: boolean; rejected?: true; signedOut?: true; gated?: AccountGateBody }) | Extract<BulkResult, { ok: false }>

// Fixed copy (global constraints). OUTCOME_UNKNOWN_MESSAGE is the same string
// status-transitions.ts returns for a lost database reply; a test pins the two together
// (that module is server-only, so it cannot be imported here).
export const GM_OUTCOME_UNKNOWN = 'Outcome unknown — open the movement to check'
export const GM_NOT_STARTED = 'Not started — the run stopped early. Re-run to continue.'
export const GM_LOST_RESPONSE_SAVED = "Saved, but the response was lost — open the movement to check the guard's record"
export const GM_PARKED_NEEDS_REVIEW = 'Parked in Needs review (possible duplicate) — open the movement to check'
export const GM_WARNINGS_TITLE = 'Check these movements'
export const GM_WARNINGS_HELP =
  'Each movement below was saved but not finished, was parked for review, or the reply was lost before we could confirm what happened. Open each one to see its current state and finish it there.'

const defaultHref = (id: string) => `/dashboard/admin/deployment/guard-movement/${id}`

function chunked<T>(xs: T[], n: number): T[][] {
  const out: T[][] = []
  for (let i = 0; i < xs.length; i += n) out.push(xs.slice(i, i + n))
  return out
}

/**
 * FILTER CHANGE MID-RUN (documented behaviour, pinned by a test): the run operates on the `selection` it was
 * CONFIRMED with — a captured query (filter + exclusions) or an id list — never on the page's live filter. The
 * selection is resolved once up front, so if the admin edits the filter or search while chunks are in flight the run
 * carries on against the confirmed query and finishes; only the shell's selection state reacts to the edit (it drops
 * the select-all, because it no longer describes what is on screen), and the one refresh at the end repaints the page.
 */
export async function runGmBulk(opts: {
  selection: BulkSelection
  action: Exclude<GmBulkAction, 'print'>
  reason?: string
  resolve: GmResolveFn
  transition: GmTransitionFn
  progress?: BulkProgress
  labelFor?: (id: string) => string | undefined
  hrefFor?: (id: string) => string
  chunkSize?: number
}): Promise<GmBulkResult> {
  const { selection, action, reason, resolve, transition, progress, labelFor } = opts
  const hrefFor = opts.hrefFor ?? defaultHref
  const chunkSize = opts.chunkSize ?? GM_CHUNK
  const toStatus = GM_ACTION_TARGET[action]

  progress?.preparing()
  const r = await resolve({ selection, action })
  if (!r.ok) return { ok: false, error: r.error }

  // id → the resolver's human label, for rows that are not on the rendered page.
  const resolvedLabel = new Map<string, string>()
  for (const e of r.eligible) if (e.label) resolvedLabel.set(e.id, e.label)
  for (const s of r.skipped) if (s.label) resolvedLabel.set(s.id, s.label)
  const labelOf = (id: string) => labelFor?.(id) ?? resolvedLabel.get(id)
  const item = (id: string, reasonText: string, withHref: boolean): Item => {
    const it: Item = { id, reason: reasonText }
    const label = labelOf(id)
    if (label) it.label = label
    if (withHref) it.href = hrefFor(id)
    return it
  }

  const skipped: Item[] = r.skipped.map((s) => item(s.id, s.reason, false))
  const warnings: Item[] = []
  let applied = 0
  let rejected = false
  let signedOut = false
  let gated: AccountGateBody | null = null

  const eligibleIds = r.eligible.map((e) => e.id)
  const originalStatus = new Map(r.eligible.map((e) => [e.id, e.review_status as string]))
  const chunks = chunked(eligibleIds, chunkSize)
  const total = eligibleIds.length
  let done = 0

  /** One re-read of a chunk whose call rejected. null = the read itself failed. */
  async function reconcile(ids: string[]): Promise<Map<string, string | null> | null> {
    try {
      const rr = await resolve({ selection: { mode: 'ids', ids }, action })
      if (!rr.ok) return null
      const status = new Map<string, string | null>()
      for (const e of rr.eligible) { status.set(e.id, e.review_status); if (e.label) resolvedLabel.set(e.id, e.label) }
      for (const s of rr.skipped) { status.set(s.id, s.status); if (s.label) resolvedLabel.set(s.id, s.label) }
      return status
    } catch {
      return null
    }
  }

  for (let c = 0; c < chunks.length; c++) {
    const ids = chunks[c]
    let res: Awaited<ReturnType<GmTransitionFn>>
    try {
      res = await transition({ ids, toStatus, reason })
    } catch (err) {
      if (isSignedOutRejection(err)) {
        // Turned away (signed out, or an account gate): the action rejected before it wrote anything (the middleware 401/403 /
        // throwSignedOut), so this chunk is KNOWN not changed. No reconcile read: it would be turned away too, and the caller must not
        // re-read the page either.
        gated = accountGateText(err)
        if (!gated) signedOut = true
        for (const later of chunks.slice(c)) {
          for (const id of later) skipped.push(item(id, GM_NOT_STARTED, false))
        }
        break
      }
      rejected = true
      // The call rejected: some or all of these rows may have committed, and the request
      // may still be running. Re-read once and classify EVERY id; never claim "not changed".
      const seen = await reconcile(ids)
      for (const id of ids) {
        const st = seen?.get(id) ?? null
        if (st === toStatus) warnings.push(item(id, GM_LOST_RESPONSE_SAVED, true))
        // "Parked" only if the row MOVED into Needs review. A row that was already there (Cancel is allowed from
        // needs_review) and still is proves nothing: the request may still be running -> Outcome unknown.
        else if (st === 'needs_review' && originalStatus.get(id) !== 'needs_review') warnings.push(item(id, GM_PARKED_NEEDS_REVIEW, true))
        else warnings.push(item(id, GM_OUTCOME_UNKNOWN, true))
      }
      for (const later of chunks.slice(c + 1)) {
        for (const id of later) skipped.push(item(id, GM_NOT_STARTED, false))
      }
      break
    }

    if (!res.ok) {
      // The whole chunk ended on the server without a write: known not changed. Carry on.
      for (const id of ids) skipped.push(item(id, res.error, false))
    } else {
      const byId = new Map(res.results.map((x) => [x.id, x]))
      for (const id of ids) {
        const x = byId.get(id)
        if (!x) warnings.push(item(id, GM_OUTCOME_UNKNOWN, true))
        else if (x.ok) {
          if (x.flaggedAsDuplicate) warnings.push(item(id, GM_PARKED_NEEDS_REVIEW, true))
          else if (x.followUp) warnings.push(item(id, x.followUp, true))
          else applied++
        } else if (x.outcomeUnknown) warnings.push(item(id, GM_OUTCOME_UNKNOWN, true))
        else skipped.push(item(id, x.error ?? 'Not changed', x.storeClosed === true))
      }
    }
    done += ids.length
    progress?.(done, total)
  }

  const out: OkResult & { touched: boolean; rejected?: true; signedOut?: true; gated?: AccountGateBody } = { ok: true, applied, touched: applied > 0 || warnings.length > 0 }
  if (rejected) out.rejected = true
  if (signedOut) out.signedOut = true
  if (gated) out.gated = gated
  if (skipped.length > 0) out.skipped = skipped
  if (warnings.length > 0) {
    out.warnings = warnings
    out.warningsTitle = GM_WARNINGS_TITLE
    out.warningsHelp = GM_WARNINGS_HELP
  }
  return out
}
