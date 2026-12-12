'use server'

import { revalidatePath } from 'next/cache'
import { createClient } from '@/lib/supabase/server'
import { createAdminClient } from '@/lib/supabase/admin'
import { withRateLimit } from '@/lib/rate-limit/wrap'
import { isAdminRole, activeRolesOf } from '@/lib/roles'
import { requireSectionEdit } from '@/lib/admin-rbac/require'
import { logAuditEvent, AUDIT_ACTIONS } from '@/lib/audit-log'
import { MCDO_CLIENT_ID } from '@/lib/mcdo-stores/constants'
import { invalidateMcdoSendsForDetachments } from '@/lib/mcdo-stores/mcdo-sends'
import { resolveDerivedForDetachments } from '@/lib/mcdo-stores/derived'
import { rankCandidates, type StoreLite } from '@/lib/mcdo-stores/match'
import { fetchAllRows } from '@/lib/dashboard/fetch-all-rows'
import { isUuid } from '@/lib/uuid'
import { rpcRetryOnDeadlock, DEADLOCK } from '@/lib/mcdo-stores/rpc-deadlock-retry'
import { closedStoreLinkable, loadUnsentIncidentDays } from '@/lib/mcdo-stores/closed-store-link'
import { changeClassificationCore } from '@/lib/mcdo-stores/classify-detachment'
import { editRovingStoreCore } from '@/lib/mcdo-stores/roving'
import { RECON_CLASSIFICATIONS, type ReconClassification } from './types'

const STORES_PATH = '/dashboard/reports/securityassistant/mcdonalds/stores'
const RECON_PATH = `${STORES_PATH}/reconcile`
// Cap one bulk-confirm call so a runaway payload can't tie up the action; the
// High-confidence set is realistically well under this.
const BULK_MAX_PAIRS = 200

// `linkKept` rides with an error when the link IS committed but could not be re-checked: the client must re-sync its rows from the revalidated props and keep the notice up.
type LinkResult = { ok: true; data: { storeCode: string; saName: string | null } } | { error: string; linkKept?: true }
type OkResult = { ok: true } | { error: string }
// `listChanged` rides with a class-change refusal: the roving list is not the one the card showed (#2525), so the card must be re-read.
type ClassChangeResult = { ok: true } | { error: string; listChanged?: true }
type BulkResult =
  | { ok: true; data: { linked: number; skipped: { detachmentId: string; reason: string }[]; linkedPairs: { detachmentId: string; storeId: string }[] } }
  | { error: string }

// withRateLimit already resolved + authenticated the user; we only need to
// re-check the role (edit authority), so reuse that user id instead of a second
// auth.getUser() round-trip.
async function requireEditor(userId: string): Promise<{ ok: true } | { error: string }> {
  const supabase = await createClient()
  const { data: profile } = await supabase
    .from('profiles').select('roles, status').eq('id', userId).single<{ roles: string[]; status: string }>()
  const roles = activeRolesOf(profile)
  if (!(isAdminRole(roles) || roles.includes('supervisor'))) {
    return { error: 'You do not have permission to reconcile stores.' }
  }
  return { ok: true }
}

const NOT_MCDO_DET = 'Not a McDonald’s detachment.'

// Core link primitive (no rate-limit / no revalidate / no audit) so bulk can reuse it. ONE database function does the whole link
// (mcdo_link_store, migration 20261125100000): it locks the target store and this detachment's current store, re-verifies the target is
// free, moves any other store off the detachment, links, sets detachments.store_code and clears the recon row in a single transaction.
// As separate writes an unlink landing between the store write and the code write left store_code set on an unlinked detachment (#2013).
// 'detachment_taken' (migration 20261129100000, #2077): a Stores-page save moved ANOTHER store onto this detachment at the same moment; the database
// refuses (it writes nothing) and may name that store, exactly like the save's own refusal on the Stores page. A reload shows the current link.
// Returns the linked store's code on success, and whether THIS call made the link (`linkedHere`): the database reports the store's link as read under
// its row lock before the write (`prior_detachment_id`, migration 20261216120000): null = this call linked it, a string = it was already linked
// (an earlier or a concurrent identical request). Taken from the database contract, not a string compare (an upper-case id would differ from the
// lower-case answer). An answer without the key (the migration not applied yet) is `linkedHere: null`, unknown. `linkToken` is the store row's
// updated_at after the link (`link_token`): the closed-store compensation hands it back to the unlink so it can only undo THIS link, not a newer one.
// The caller owns auth, input validation (uuids) and audit.
// 'classified' (migration 20261226100000, p_expect_unclassified): each caller states what it saw. The Reconcile queue only offers unclassified posts, so its links pass
// true: a post that has a recon row by now (another operator classified it, e.g. franchise) is refused and left untouched, as the link would otherwise delete that decision.
// The import page's Done panel offers any unlinked post (classified or not, no recon filter) and passes false: linking a classified post whose store just arrived
// clears its recon row, as it always did, EXCEPT a franchise post: the database refuses that one whatever the flag says (a franchise decision is never erased by a
// link; the panel's list is a snapshot), so a 'classified' answer to a false-flag call can only mean franchise and gets its own message. An omitted flag means true.
const LINK_STATUSES = ['ok', 'not_mcdo', 'store_not_found', 'store_taken', 'detachment_taken', 'classified'] as const
type LinkRpc = {
  status: (typeof LINK_STATUSES)[number]
  store_id?: string
  store_code?: string
  taken_by_code?: string | null
  taken_by_name?: string | null
  prior_detachment_id?: string | null
  link_token?: string | null
  /** The recon row this link replaced (the post was classified): handed back to the unlink so an undo restores it. Absent = migration not applied. */
  prior_recon?: PriorRecon | null
}
// reviewed_at rides along so the restore keeps the original review time.
type PriorRecon = { classification: string; note: string | null; reviewed_by: string | null; reviewed_at: string }
const BAD_LINK_INPUT = 'Could not link the store: the request was incomplete. Reload the page and try again.'
async function linkOne(
  admin: ReturnType<typeof createAdminClient>,
  detachmentId: string,
  storeId: string,
  expectUnclassified: boolean,
): Promise<{ storeCode: string; linkedHere: boolean | null; linkToken: string | null; priorRecon: PriorRecon | null } | { error: string }> {
  // (admin as any): the generated Database type has no entry for this RPC yet.
  // NEVER retried on a deadlock (40P01): the rerun's fresh scan of the post would move a store a concurrent Stores-page save just put there, against
  // what the operator saw. The operator reloads and decides again.
  const { data, error } = await (admin as any).rpc('mcdo_link_store', {
    p_detachment_id: detachmentId, p_client_id: MCDO_CLIENT_ID, p_store_id: storeId, p_expect_unclassified: expectUnclassified,
  })
  const res = data as LinkRpc | null
  if (error || !res || !(LINK_STATUSES as readonly string[]).includes(res.status) || (res.status === 'ok' && typeof res.store_code !== 'string')) {
    // The screen only ever shows the fixed retry text, so say why here (missing function / grant after a deploy, lock timeout,
    // status mismatch). Allowlisted keys only, never the error message.
    console.error('[mcdo-recon] mcdo_link_store failed', {
      code: typeof error?.code === 'string' ? error.code : undefined,
      status: typeof res?.status === 'string' ? res.status.slice(0, 40) : undefined,
    })
    if (error?.code === DEADLOCK) return { error: 'Someone changed this store or post at the same moment. Reload and try again.' }
    return { error: 'Could not link the store. Please try again.' }
  }
  if (res.status === 'not_mcdo') return { error: "Not a McDonald’s detachment." }
  if (res.status === 'store_not_found') return { error: 'Store not found.' }
  if (res.status === 'store_taken') return { error: 'That store is already linked to another detachment.' }
  if (res.status === 'classified') {
    return { error: expectUnclassified ? 'This post was classified by someone else. Reload the page and try again.' : 'This post is marked franchise, so it is never linked to a McDonald’s store.' }
  }
  if (res.status === 'detachment_taken') {
    const holder = [res.taken_by_code, res.taken_by_name].filter((p): p is string => typeof p === 'string' && p !== '').join(' ')
    return {
      error: holder
        ? `That detachment was just linked to store ${holder}. Reload the page and try again.`
        : 'That detachment was just linked to another store. Reload the page and try again.',
    }
  }
  const prior = res.prior_detachment_id
  const linkedHere = prior === null ? true : typeof prior === 'string' ? false : null
  return { storeCode: res.store_code as string, linkedHere, linkToken: typeof res.link_token === 'string' ? res.link_token : null, priorRecon: res.prior_recon && typeof res.prior_recon === 'object' ? res.prior_recon : null }
}

// A CLOSED store is linked only when none of the post's held / approved-unsent UIRs happened after the store closed (they would be held
// as `store_closed` for good): the same rule the manual picker offers it by (lib/mcdo-stores/closed-store-link.ts), re-checked here
// because the client is never trusted. Unlike the picker, a post with nothing waiting may take a closed store (the suggestions list
// already shows closed stores). Returns the refusal message, or null to go on. An unreadable store or UIR list refuses (fail closed);
// `unreadable` tells that apart from a real refusal.
const CLOSED_STORE_REFUSED =
  'That store closed before some of this post’s held reports happened, so they would stay held. Pick the store that was open then, or ask an admin to correct the closing date on the Stores page.'
const CLOSED_STORE_UNREADABLE = 'Could not check that store’s closing date. Please try again.'
type ClosedStoreRefusal = { message: string; unreadable: boolean }
async function refuseClosedStore(admin: ReturnType<typeof createAdminClient>, detachmentId: string, storeId: string): Promise<ClosedStoreRefusal | null> {
  try {
    const { data, error } = await admin.from('mcdo_stores').select('closed_at').eq('id', storeId).maybeSingle()
    if (error) throw error
    const closedAt = typeof data?.closed_at === 'string' ? data.closed_at : null
    if (!closedAt) return null
    const days = await loadUnsentIncidentDays(admin, detachmentId)
    return closedStoreLinkable(closedAt, days, { allowNoIncidents: true }) ? null : { message: CLOSED_STORE_REFUSED, unreadable: false }
  } catch (error) {
    console.error('[mcdo-recon] closed-store check failed', { error })
    return { message: CLOSED_STORE_UNREADABLE, unreadable: true }
  }
}
// The link stands but the recheck could not undo it or could not read: say so instead of the plain refusal, so the screen is not left saying nothing was linked.
const LINK_KEPT_UNCHECKED =
  'The store was linked, but its closing date could not be checked afterwards, so some held reports may stay held. Reload the page to see the current link, or ask an admin to check it.'

export const linkDetachmentToStore = withRateLimit(
  null,
  async (user, input: { detachmentId: string; storeId: string; expectUnclassified?: boolean }): Promise<LinkResult> => {
    const auth = await requireEditor(user.id)
    if ('error' in auth) return { error: auth.error }
    // requireEditor() above proves the role (admin OR supervisor; supervisors
    // pass through untouched); requireSectionEdit is the classification axis
    // on top, narrowing only an admin whose classification is read-only on
    // 'reports-sa', the section this McDonald's Stores Reconcile page lives
    // under (writes detachments/mcdo_stores, but the key tracks the calling page).
    const gate = await requireSectionEdit('reports-sa')
    if (!gate.ok) return { error: gate.error }
    // Server-action input is not type-checked at runtime: both ids must be real uuids before they reach the RPC.
    if (!isUuid(input?.detachmentId) || !isUuid(input?.storeId)) return { error: BAD_LINK_INPUT }
    const admin = createAdminClient()
    const pre = await refuseClosedStore(admin, input.detachmentId, input.storeId)
    if (pre) return { error: pre.message }
    const res = await linkOne(admin, input.detachmentId, input.storeId, input.expectUnclassified !== false)
    if ('error' in res) return { error: res.error }

    await logAuditEvent({
      action: AUDIT_ACTIONS.mcdo_recon.link,
      actor: { id: user.id },
      resourceType: 'detachment',
      resourceId: input.detachmentId,
      metadata: { storeId: input.storeId },
    })
    // The closed-store check above and the link are two separate calls, so a closing-date edit or a newly waiting report can land between
    // them. Check again now that the link exists: any change committing after this check is the same as one made after a sequential
    // link (the sends are re-checked below either way), so the race is closed. A refusal now undoes the link through the unlink path the
    // Undo button uses (audit and send invalidation included), but ONLY a link this call made: the database reports that from inside the
    // linking transaction (`linkedHere`), so a pair that was already linked (an earlier or a concurrent identical request) is left alone, and an
    // unreadable recheck is not a refusal, so it undoes nothing. (Another store the link moved off this detachment is not restored: that
    // needs the database to report it.) When the link stays, whether the undo failed, the check could not be read or the database did not say
    // whether the link was ours, the send invalidation below still runs and the caller is told the link was kept.
    const post = await refuseClosedStore(admin, input.detachmentId, input.storeId)
    if (post) {
      if (res.linkedHere === false) {
        revalidatePath(RECON_PATH); revalidatePath(STORES_PATH)
        return { error: post.message }
      }
      // No link_token (the migration not applied yet) = no way to tell our link from a newer one: keep the link, like an unknown owner.
      if (res.linkedHere === true && res.linkToken !== null && !post.unreadable) {
        const undone = await unlinkPairCore(admin, user.id, { detachmentId: input.detachmentId, storeId: input.storeId }, { undo: true, expectedUpdatedAt: res.linkToken, restoreRecon: res.priorRecon })
        // 'not_linked' = the pair is already gone (another request's undo got there first): the end state the undo wanted, so the plain refusal.
        // 'changed' (undone.changed) = the pair is linked again by a newer link (the token no longer matches): that link is not ours to remove, so it falls through to the link-kept path.
        if (!('error' in undone) || 'notLinked' in undone) {
          revalidatePath(RECON_PATH); revalidatePath(STORES_PATH)
          return { error: post.message }
        }
        console.error('[mcdo-recon] undo of a refused closed-store link failed')
      }
      await invalidateMcdoSendsForDetachments(admin, [input.detachmentId], 'store_linked')
      revalidatePath(RECON_PATH); revalidatePath(STORES_PATH)
      return { error: LINK_KEPT_UNCHECKED, linkKept: true }
    }
    // Held UIRs of this post can now find their store: re-check the unlocked ones (best effort; the 10-minute sweep is the backstop).
    await invalidateMcdoSendsForDetachments(admin, [input.detachmentId], 'store_linked')
    revalidatePath(RECON_PATH); revalidatePath(STORES_PATH)

    const supabase = await createClient()
    const derived = await resolveDerivedForDetachments(supabase, [input.detachmentId])
    return { ok: true, data: { storeCode: res.storeCode, saName: derived.get(input.detachmentId)?.sa_name ?? null } }
  },
)

// Link, unlink and Undo are each ONE database function call: mcdo_link_store (20261125100000, #2013) and mcdo_unlink_store
// (20261124100000, #1984) run their whole work in a single transaction and lock the mcdo_stores row(s) before the detachment row, so a
// concurrent link and unlink queue behind one another and a late write can never undo the other's (store_code on an unlinked
// detachment, or a nulled code on a linked one). That now holds for EVERY writer, not just these two: the triggers of migration
// 20261127100000 keep detachments.store_code equal to the linked store's code in the same statement as any link change, recode, insert or
// delete of an mcdo_stores row (the Stores-page save, the import commit and its Undo included), and coerce any direct write of the copy; the
// Stores save (mcdo_save_store) and classify (mcdo_classify_detachment) are one locked call each, in the same lock order (mcdo_stores rows by
// id, then detachments, then mcdo_detachment_recon). Both unlink actions below call the unlink function in PAIR mode (store given);
// its detachment mode (store null) is no longer used by the app. The callers own auth, rate limit, audit and revalidation.
const UNLINK_STATUSES = ['ok', 'not_mcdo', 'not_linked', 'changed'] as const
type UnlinkRpc = { status: (typeof UNLINK_STATUSES)[number]; store_id?: string; store_code?: string }
const UNLINK_REFUSED = 'That store is no longer linked to this detachment, so nothing was changed. Reload the page to see the current links.'
const UNDO_REFUSED = 'Undo did nothing: someone else changed this link since. Reload the page to see the current link.'
// Server-action input is not type-checked at runtime. A null/undefined/malformed id must never reach the RPC: a null store
// id there selects detachment mode (unlink whatever store the detachment has), which the pair-bound action must never do.
const BAD_UNLINK_INPUT = 'Could not unlink the store: the request was incomplete. Reload the page and try again.'
async function unlinkAtomic(
  admin: ReturnType<typeof createAdminClient>,
  detachmentId: string,
  storeId: string | null,
  expectedUpdatedAt?: string,
  restoreRecon?: PriorRecon | null,
): Promise<UnlinkRpc | { error: string }> {
  // (admin as any): the generated Database type has no entry for this RPC yet.
  // p_expected_updated_at (migration 20261216120000) is sent only by the closed-store compensation; every other caller's arguments are unchanged.
  // A deadlock (40P01) rolled the whole call back. It is rerun once ONLY with the token (the closed-store undo, #2529): the token is rechecked under the
  // row lock, so a rerun acts only on this call's own link and otherwise answers 'changed'. Without a token (Linked tab, undo toast, bulk undo) a rerun could
  // unlink a link someone else made meanwhile, so the operator reloads instead.
  const callUnlink = () => (admin as any).rpc('mcdo_unlink_store', {
    p_detachment_id: detachmentId, p_client_id: MCDO_CLIENT_ID, p_store_id: storeId,
    ...(expectedUpdatedAt === undefined ? {} : { p_expected_updated_at: expectedUpdatedAt }),
    // p_restore_recon (Franchise migration): only with the token; the unlink restores the post's recon row inside the same transaction.
    ...(expectedUpdatedAt === undefined || !restoreRecon ? {} : { p_restore_recon: restoreRecon }),
  })
  const { data, error } = expectedUpdatedAt === undefined ? await callUnlink() : await rpcRetryOnDeadlock(callUnlink)
  const res = data as UnlinkRpc | null
  if (error || !res || !(UNLINK_STATUSES as readonly string[]).includes(res.status)) {
    // The screen only ever shows the fixed retry text, so say why here: a missing function (PGRST202) or grant (42501) after a
    // deploy, a lock timeout (55P03), or an app/function status mismatch. Allowlisted keys only, never the error message.
    console.error('[mcdo-recon] mcdo_unlink_store failed', {
      code: typeof error?.code === 'string' ? error.code : undefined,
      status: typeof res?.status === 'string' ? res.status.slice(0, 40) : undefined,
    })
    // Not a notLinked refusal: the closed-store undo treats it as "link kept, could not be undone", and still re-checks the sends.
    if (error?.code === DEADLOCK) return { error: 'Someone changed this link at the same moment. Reload and try again.' }
    return { error: 'Could not unlink the store. Please try again.' }
  }
  return res
}

// Unlink from the Linked tab: bound to the exact pair the confirmation showed. It refuses when the store is no longer linked to THAT
// detachment (another editor moved it).
// Undo of a link (the queue toast, the import panel's single and bulk toasts) is bound to the exact link it made: it passes the store the
// link made, so it refuses ('not_linked') instead of unlinking whatever store another editor has put on the detachment since (#2015).
// Both run the same pair-mode unlink; only the refusal text and the audit metadata differ.
// The per-pair core shared by the single actions and bulkUndoLinks: pair-mode RPC, status -> error text, audit. No gates, no revalidation:
// the callers own those (the bulk path runs them once for every pair).
// `notLinked` marks the one refusal that means "the pair is already gone" (the database answered not_linked), for the closed-store undo above.
async function unlinkPairCore(
  admin: ReturnType<typeof createAdminClient>,
  userId: string,
  input: { detachmentId: unknown; storeId: unknown },
  mode: { undo: boolean; expectedUpdatedAt?: string; restoreRecon?: PriorRecon | null },
): Promise<OkResult | { error: string; notLinked: true } | { error: string; changed: true }> {
  // Both ids must be real uuids: a missing store id would make the RPC unlink whatever the detachment has (detachment mode).
  if (!isUuid(input?.detachmentId) || !isUuid(input?.storeId)) return { error: BAD_UNLINK_INPUT }
  const res = await unlinkAtomic(admin, input.detachmentId, input.storeId, mode.expectedUpdatedAt, mode.restoreRecon)
  if ('error' in res) return { error: res.error }
  if (res.status === 'changed') return { error: UNDO_REFUSED, changed: true }
  if (res.status === 'not_mcdo') return { error: "Not a McDonald’s detachment." }
  if (res.status === 'not_linked') return { error: mode.undo ? UNDO_REFUSED : UNLINK_REFUSED, notLinked: true }
  if (res.status !== 'ok') return { error: 'Could not unlink the store. Please try again.' }
  await logAuditEvent({
    action: AUDIT_ACTIONS.mcdo_recon.unlink,
    actor: { id: userId },
    resourceType: 'detachment', resourceId: input.detachmentId,
    metadata: mode.undo ? { storeId: input.storeId, undo: true } : { storeId: input.storeId },
  })
  // Rows already sent stay as they are (the RPC only touches unlocked rows); the rest now hold for a missing link. Single unlink, Undo and
  // bulk Undo all land here, only after the RPC reported 'ok' (a refused pair returned above; best effort, the 10-minute sweep is the backstop).
  await invalidateMcdoSendsForDetachments(admin, [input.detachmentId], 'store_unlinked')
  return { ok: true }
}
async function unlinkPair(
  userId: string,
  input: { detachmentId: string; storeId: string },
  mode: { undo: boolean },
): Promise<OkResult> {
  const auth = await requireEditor(userId)
  if ('error' in auth) return { error: auth.error }
  // See linkDetachmentToStore for why this pairing and this section key.
  const gate = await requireSectionEdit('reports-sa')
  if (!gate.ok) return { error: gate.error }
  const res = await unlinkPairCore(createAdminClient(), userId, input, mode)
  if ('error' in res) return { error: res.error }
  revalidatePath(RECON_PATH); revalidatePath(STORES_PATH)
  return { ok: true }
}

export const unlinkStorePair = withRateLimit(
  null,
  async (user, input: { detachmentId: string; storeId: string }): Promise<OkResult> => unlinkPair(user.id, input, { undo: false }),
)

export const undoLink = withRateLimit(
  null,
  async (user, input: { detachmentId: string; storeId: string }): Promise<OkResult> => unlinkPair(user.id, input, { undo: true }),
)

// The Undo of a bulk confirm (#2047): ONE action for up to BULK_MAX_PAIRS pairs instead of one server action per pair (each with its own gates,
// audit lookup and two revalidations). Every distinct valid pair runs the same pair-mode undo as undoLink, 10 at a time (distinct pairs touch
// distinct store rows, so they do not contend), results in input order. A pair someone else changed since (or already undone by an earlier,
// partly finished run) is refused for THAT pair only: the call itself never fails for it. One audit row per undone pair, one revalidation per path.
const BULK_UNDO_BATCH = 10
type BulkUndoPair = { detachmentId: string; storeId: string }
type BulkUndoResult =
  | { ok: true; data: { results: { detachmentId: string; storeId: string; ok: boolean; error?: string }[] } }
  | { error: string }
export const bulkUndoLinks = withRateLimit(
  null,
  async (user, input: { pairs: BulkUndoPair[] }): Promise<BulkUndoResult> => {
    const auth = await requireEditor(user.id)
    if ('error' in auth) return { error: auth.error }
    // See linkDetachmentToStore for why this pairing and this section key.
    const gate = await requireSectionEdit('reports-sa')
    if (!gate.ok) return { error: gate.error }
    // De-duplicate (a valid pair once; an invalid one is reported where it stands), then cap.
    const seen = new Set<string>()
    const pairs: { detachmentId: string; storeId: string; valid: boolean }[] = []
    for (const p of Array.isArray(input?.pairs) ? input.pairs : []) {
      const valid = isUuid(p?.detachmentId) && isUuid(p?.storeId)
      if (valid) {
        const key = `${p.detachmentId}|${p.storeId}`
        if (seen.has(key)) continue
        seen.add(key)
      }
      pairs.push({ detachmentId: typeof p?.detachmentId === 'string' ? p.detachmentId : '', storeId: typeof p?.storeId === 'string' ? p.storeId : '', valid })
      if (pairs.length >= BULK_MAX_PAIRS) break
    }
    if (pairs.length === 0) return { ok: true, data: { results: [] } }
    const admin = createAdminClient()
    const results: { detachmentId: string; storeId: string; ok: boolean; error?: string }[] = []
    for (let i = 0; i < pairs.length; i += BULK_UNDO_BATCH) {
      const batch = pairs.slice(i, i + BULK_UNDO_BATCH)
      results.push(...await Promise.all(batch.map(async (p) => {
        const res = p.valid ? await unlinkPairCore(admin, user.id, p, { undo: true }) : { error: BAD_UNLINK_INPUT }
        return 'error' in res
          ? { detachmentId: p.detachmentId, storeId: p.storeId, ok: false, error: res.error }
          : { detachmentId: p.detachmentId, storeId: p.storeId, ok: true }
      })))
    }
    revalidatePath(RECON_PATH); revalidatePath(STORES_PATH)
    return { ok: true, data: { results } }
  },
)

export const classifyDetachment = withRateLimit(
  null,
  async (user, input: { detachmentId: string; classification: ReconClassification; note?: string | null }): Promise<OkResult> => {
    const auth = await requireEditor(user.id)
    if ('error' in auth) return { error: auth.error }
    // See linkDetachmentToStore for why this pairing and this section key.
    const gate = await requireSectionEdit('reports-sa')
    if (!gate.ok) return { error: gate.error }
    if (!RECON_CLASSIFICATIONS.includes(input.classification)) return { error: 'Invalid classification.' }
    if (!isUuid(input.detachmentId)) return { error: NOT_MCDO_DET }

    // Queue cards are unclassified, so the expected current value is null: a card another operator already classified comes back stale.
    // The core is ONE compare-and-set database call (mcdo_change_classification); the franchise reset is the recon row's trigger.
    const res = await changeClassificationCore(createAdminClient(), {
      detachmentId: input.detachmentId, expected: null, to: input.classification,
      note: (input.note ?? '').trim() || null, reviewerId: user.id,
    })
    if ('error' in res) return { error: res.error }
    revalidatePath(RECON_PATH); revalidatePath(STORES_PATH)
    return { ok: true }
  },
)

// Change a post's classification from what the page showed (`expected`) to `to` (null = back to the queue). Same two gates as classifyDetachment.
export const changeClassification = withRateLimit(
  null,
  async (user, input: { detachmentId: string; expected: ReconClassification | null; to: ReconClassification | null; note?: string | null; seenStoreIds?: string[] }): Promise<ClassChangeResult> => {
    const auth = await requireEditor(user.id)
    if ('error' in auth) return { error: auth.error }
    const gate = await requireSectionEdit('reports-sa')
    if (!gate.ok) return { error: gate.error }
    const valid = (c: unknown) => c === null || RECON_CLASSIFICATIONS.includes(c as ReconClassification)
    if (!valid(input.expected) || !valid(input.to)) return { error: 'Invalid classification.' }
    if (!isUuid(input.detachmentId)) return { error: NOT_MCDO_DET }
    // The roving list the card showed: every id must be a uuid, or the whole request is refused (never a silent "no check"). Leaving roving REQUIRES it
    // (an empty array = the card showed no stores); only roving -> roving (a no-op) and the other directions may omit it.
    const seen = input.seenStoreIds
    const leavesRoving = input.expected === 'roving' && input.to !== 'roving'
    if ((leavesRoving || seen !== undefined) && (!Array.isArray(seen) || !seen.every((id) => isUuid(id)))) return { error: 'Could not save: the request was incomplete. Reload the page and try again.' }

    const res = await changeClassificationCore(createAdminClient(), {
      detachmentId: input.detachmentId, expected: input.expected, to: input.to,
      note: (input.note ?? '').trim() || null, reviewerId: user.id, seenStoreIds: seen,
    })
    if ('error' in res) return res.listChanged ? { error: res.error, listChanged: true } : { error: res.error }
    revalidatePath(RECON_PATH); revalidatePath(STORES_PATH)
    return { ok: true }
  },
)

// Add (add: true) or remove (add: false) one store of a roving post's list. Same two gates as the classification actions: a supervisor may
// edit the list as they may reclassify or link the post (owner-approved design). `add` must be a real boolean: server-action input is not
// type-checked at runtime, and a missing value must never turn an add into a remove.
export const editRovingStore = withRateLimit(
  null,
  async (user, input: { detachmentId: string; storeId: string; add: boolean }): Promise<OkResult> => {
    const auth = await requireEditor(user.id)
    if ('error' in auth) return { error: auth.error }
    const gate = await requireSectionEdit('reports-sa')
    if (!gate.ok) return { error: gate.error }
    if (!isUuid(input?.detachmentId) || !isUuid(input?.storeId) || typeof input?.add !== 'boolean') {
      return { error: 'Could not save the store list: the request was incomplete. Reload the page and try again.' }
    }
    const res = await editRovingStoreCore(createAdminClient(), {
      detachmentId: input.detachmentId, storeId: input.storeId, add: input.add, actorId: user.id,
    })
    if ('error' in res) return { error: res.error }
    revalidatePath(RECON_PATH); revalidatePath(STORES_PATH)
    return { ok: true }
  },
)

export const bulkConfirmHighConfidence = withRateLimit(
  null,
  async (user, input: { pairs: { detachmentId: string; storeId: string }[]; expectUnclassified?: boolean }): Promise<BulkResult> => {
    const auth = await requireEditor(user.id)
    if ('error' in auth) return { error: auth.error }
    // See linkDetachmentToStore for why this pairing and this section key.
    const gate = await requireSectionEdit('reports-sa')
    if (!gate.ok) return { error: gate.error }
    const admin = createAdminClient()

    // Re-derive High band server-side from live names — never trust client scores.
    // Paged (the table passes 1,000 rows): a truncated read would skip pairs as "store missing". A failed read
    // stops the whole batch: ranking against a partial list could pick the wrong store.
    let allStores: (StoreLite & { detachment_id: string | null })[]
    try {
      allStores = await fetchAllRows<StoreLite & { detachment_id: string | null }>(
        () => admin.from('mcdo_stores').select('id, store_code, store_name, region, pc, agency, detachment_id, closed_at'),
      )
    } catch (e) {
      console.error('[mcdo-recon] loading stores for bulk confirm failed', e)
      return { error: 'Could not read the current stores, so nothing was linked. Please try again.' }
    }
    // Ranked over closed stores too, exactly like the queue's candidates: if a closed store outranks the open ones
    // the pair is not "high-confidence to an open store" and is skipped below, never silently re-pointed.
    // Snapshot of unlinked stores taken once before the loop. As pairs link, this
    // array goes stale — but linkOne's "store already linked" guard is the backstop,
    // so a store consumed earlier in the batch is safely skipped if it reappears.
    const unlinked = allStores.filter((s) => !s.detachment_id)
    const storeById = new Map(allStores.map((s) => [s.id, s]))

    const skipped: { detachmentId: string; reason: string }[] = []
    const linkedPairs: { detachmentId: string; storeId: string }[] = []
    let linked = 0
    for (const pair of (input.pairs ?? []).slice(0, BULK_MAX_PAIRS)) {
      if (!isUuid(pair?.detachmentId) || !isUuid(pair?.storeId)) {
        skipped.push({ detachmentId: typeof pair?.detachmentId === 'string' ? pair.detachmentId : '', reason: 'invalid ids' }); continue
      }
      const store = storeById.get(pair.storeId)
      if (!store) { skipped.push({ detachmentId: pair.detachmentId, reason: 'store missing' }); continue }
      if (store.detachment_id && store.detachment_id !== pair.detachmentId) {
        skipped.push({ detachmentId: pair.detachmentId, reason: 'store already linked' }); continue
      }
      const { data: det } = await admin
        .from('detachments').select('id, name, client_id, store_code').eq('id', pair.detachmentId)
        .single<{ id: string; name: string; client_id: string; store_code: string | null }>()
      if (!det || det.client_id !== MCDO_CLIENT_ID) { skipped.push({ detachmentId: pair.detachmentId, reason: 'not McDo' }); continue }
      if (det.store_code) { skipped.push({ detachmentId: pair.detachmentId, reason: 'already linked' }); continue }
      const top = rankCandidates(det.name, unlinked, { limit: 1 })[0]
      if (!top || top.band !== 'high' || top.store.id !== pair.storeId) {
        skipped.push({ detachmentId: pair.detachmentId, reason: 'no longer high-confidence' }); continue
      }
      if (top.store.closed_at) { skipped.push({ detachmentId: pair.detachmentId, reason: 'store closed' }); continue }
      const res = await linkOne(admin, pair.detachmentId, pair.storeId, input.expectUnclassified !== false)
      if ('error' in res) { skipped.push({ detachmentId: pair.detachmentId, reason: res.error }); continue }
      linked++
      linkedPairs.push({ detachmentId: pair.detachmentId, storeId: pair.storeId })
    }

    await logAuditEvent({
      action: AUDIT_ACTIONS.mcdo_recon.bulk_confirm,
      actor: { id: user.id },
      resourceType: 'mcdo_store', resourceId: 'bulk',
      metadata: { linked, skipped: skipped.length },
    })
    // One re-check per affected detachment (not per pair).
    await invalidateMcdoSendsForDetachments(admin, linkedPairs.map((p) => p.detachmentId), 'store_linked')
    revalidatePath(RECON_PATH); revalidatePath(STORES_PATH)
    return { ok: true, data: { linked, skipped, linkedPairs } }
  },
)
