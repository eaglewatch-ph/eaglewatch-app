// app/dashboard/reports/securityassistant/_shared/ai-grammar-actions.ts
'use server'
//
// AI grammar review server actions (spec §4, §17.4.6). Every export reaches
// a real gate: assertActiveAccount FIRST, then gateReport
// (assertCanEditCi / assertCanEditUir) so lint:authz sees both.
import { createHash } from 'node:crypto'
import { isNextControlFlowError } from '@/lib/pdf/error-response'
import { getAdminAccess } from '@/lib/admin-rbac/access'
import { requireSectionEdit, requireSectionView } from '@/lib/admin-rbac/require'
import { requireSaOrAdmin, type SaAccess } from '@/lib/auth'
import { isUirInOwnRowScope } from '@/lib/uir/row-scope'
import { isAdminRole } from '@/lib/roles'
import { assertActiveAccount } from '@/lib/ai-grammar/active'
import { gate } from '@/lib/rate-limit/wrap'
import { assertCanEditCi, assertCanEditUir } from '@/lib/reports/edit-gates'
import { narrativeFieldsFor, type ReportKind } from '@/lib/reports/narrative-fields'
import { createClient } from '@/lib/supabase/server'
import { createAdminClient, hasAdminClient } from '@/lib/supabase/admin'
import { fetchAllRows } from '@/lib/dashboard/fetch-all-rows'
import { phtDayBoundsUtc } from '@/lib/datetime/pht'
import { logAuditEvent, AUDIT_ACTIONS } from '@/lib/audit-log'
import { MAX_FINAL_TEXT_LENGTH, PENDING_COUNT_MAX_IDS } from '@/lib/ai-grammar/config'
import { isReviewKind, type ReviewKind } from '@/lib/ai-grammar/kinds'
import { modeAllowsUser } from '@/lib/ai-grammar/pilot'
import { matchNewlines } from '@/lib/ai-grammar/newlines'
import { classifyPendingRows } from '@/lib/ai-grammar/pending'
import { isDenial, resolveRatesScope } from '@/lib/ai-grammar/rates-scope'
import { getGrammarModes } from '@/lib/ai-grammar/settings'
import {
  buildGrammarReview, classifyForReport, loadFacts, readCurrentNarrative, type GrammarReviewView,
} from '@/lib/ai-grammar/review'
import { gateReport, reviewSwitchKey } from '@/lib/ai-grammar/report-gate'
import { UUID_RE } from '@/lib/uuid'
import { callApply, findApplyOp, callReject, readHistory, type HistoryField } from '@/lib/ai-grammar/store'

const CONFLICT = 'This text changed since the check — showing the latest.'
// B14 deviation: ai_grammar_apply returns an EMPTY set both when narrative_rev
// moved on (a real edit conflict) AND when the actor lost authority / the
// report left the reviewable state — so an empty result must never be worded
// as "someone else edited this".
const NO_LONGER_CHANGEABLE = "This report can no longer be changed here — refresh the page."
const AMBIGUOUS = "We couldn't confirm whether the correction was saved. Retry to check — it will not be applied twice."

/** Mutation responses never call the model (allowModelCall:false): say so
 *  truthfully when keyless, so unchecked fields are never shown as clean (3a, Codex #3). */
const withKeyless = (v: GrammarReviewView, keyless: boolean): GrammarReviewView =>
  v.status === 'ready' && keyless ? { ...v, notConfigured: true } : v

export type ApplyInput = { opId: string; rev: number; items: { checkId: string; finalText: string }[] }
export type ApplyResult =
  | { ok: true; data: { receipt: { newRev: number; appliedAt: string }; view: GrammarReviewView } }
  | { ok?: false; error: string; view?: GrammarReviewView; ambiguous?: boolean }

function fingerprint(kind: ReviewKind, id: string, actor: string, input: ApplyInput): string {
  const items = [...input.items].sort((a, b) => a.checkId.localeCompare(b.checkId)).map((i) => [i.checkId, i.finalText])
  return createHash('sha256').update(JSON.stringify({ kind, id, actor, rev: input.rev, items }), 'utf8').digest('hex')
}

function validApplyInput(input: unknown): input is ApplyInput {
  if (!input || typeof input !== 'object') return false
  const { opId, rev, items } = input as Partial<ApplyInput>
  if (typeof opId !== 'string' || !UUID_RE.test(opId) || typeof rev !== 'number' || !Number.isSafeInteger(rev) || rev < 0) return false
  if (!Array.isArray(items) || items.length === 0) return false
  const seen = new Set<string>()
  for (const it of items) {
    if (!it || typeof it !== 'object') return false
    const { checkId, finalText } = it as Partial<ApplyInput['items'][number]>
    if (typeof checkId !== 'string' || !UUID_RE.test(checkId) || seen.has(checkId.toLowerCase())) return false
    seen.add(checkId.toLowerCase())
    if (typeof finalText !== 'string' || finalText.trim() === '' || finalText.length > MAX_FINAL_TEXT_LENGTH) return false
  }
  return true
}

// authz-ok: delegates to gateReport in lib/ai-grammar/report-gate.ts, which calls assertActiveAccount then assertCanEditCi / assertCanEditUir
export async function applyGrammar(kind: string, id: string, input: ApplyInput): Promise<ApplyResult> {
  // Shape validation first: nothing below may see a null / duplicate / partial item.
  if (!validApplyInput(input)) return { error: 'Invalid request.' }
  // Set true only right before the apply RPC: a failure after that point may
  // have committed (AMBIGUOUS); before it, nothing was written (plain retry).
  let rpcMayHaveRun = false
  try {
    const g = await gateReport(kind, id, 'ai_grammar_write')
    if (!g.ok) return { error: g.error }
    if (input.items.length > narrativeFieldsFor(g.kind).length) return { error: 'Invalid request.' }
    const ctx = { kind: g.kind, id, userId: g.userId, eligible: g.eligible }
    const fp = fingerprint(g.kind, id, g.userId, input)
    const freshView = async () => withKeyless(await buildGrammarReview(ctx, { allowModelCall: false }), g.keyless)

    const existing = async (): Promise<ApplyResult | null> => {
      const op = await findApplyOp(input.opId)
      if (!op) return null
      if (op.kind !== g.kind || op.report_id !== id || op.actor !== g.userId || op.fingerprint !== fp) {
        return { error: 'This request was already used for a different change. Reload and try again.' }
      }
      return { ok: true, data: { receipt: { newRev: op.new_rev, appliedAt: op.created_at }, view: await freshView() } }
    }
    const conflict = async (message: string): Promise<ApplyResult> => (await existing()) ?? { error: message, view: await freshView() }

    const prior = await existing()
    if (prior) return prior
    if (!g.eligible) return { error: 'This report is no longer pending review.', view: { status: 'ineligible' } }

    const now = await readCurrentNarrative(g.kind, id)
    if (!now) return { error: 'This report no longer exists.' }
    const states = classifyForReport(g.kind, now.current, await loadFacts(g.kind, id, now.current))
    const rpcItems: { check_id: string; final_text: string }[] = []
    const audit: { field: string; source: string; checkId: string; before: number; after: number }[] = []
    for (const it of input.items) {
      const s = states.find((x) => x.state === 'pending' && x.check.id === it.checkId)
      if (!s || s.state !== 'pending' || now.rev !== input.rev) return conflict(CONFLICT)
      // An Edit comes back from the textarea in LF, while the column (multipart save) and the stored suggestion are
      // CRLF: take the original's line-break form, so an untouched Edit is still "ai_approved" (here and in the RPC)
      // and the report keeps one line-break form.
      const finalText = matchNewlines(it.finalText, s.check.original_text)
      // Re-checked after the conversion: an LF draft at the cap grows by one character per line break as CRLF.
      if (finalText.length > MAX_FINAL_TEXT_LENGTH) return { error: 'That text is too long — shorten it and try again.' }
      if (finalText === s.check.original_text) return { error: 'That is the original text — use Reject instead.' }
      rpcItems.push({ check_id: it.checkId, final_text: finalText })
      audit.push({
        field: s.field, checkId: it.checkId,
        source: finalText === s.check.suggested_text ? 'ai_approved' : 'ai_edited',
        before: s.check.original_text.length, after: finalText.length,
      })
    }

    let receipt: { newRev: number; appliedAt: string } | null
    rpcMayHaveRun = true
    try {
      receipt = await callApply({ kind: g.kind, reportId: id, opId: input.opId, actor: g.userId, expectedRev: input.rev, items: rpcItems, fingerprint: fp })
    } catch (e) {
      console.error('[ai-grammar] ai_grammar_apply transport error', e)
      return { error: AMBIGUOUS, ambiguous: true }
    }
    if (!receipt) {
      // Empty result is ambiguous (see NO_LONGER_CHANGEABLE). Re-read the
      // report through the USER client (RLS + deleted_at filter): still
      // visible with a DIFFERENT narrative_rev => genuine edit conflict;
      // otherwise (unchanged rev, or no longer readable) => lost access, a
      // state change, or (third cause) a concurrent rejection of one of the
      // suggestions — the latter is classified as a conflict just below. A
      // replayed op still wins over all of them, via existing().
      const after = await readCurrentNarrative(g.kind, id)
      if (after && after.rev !== input.rev) return conflict(CONFLICT)
      // 2d: same rev but a suggestion was rejected (or otherwise decided) while
      // we waited for the row lock — that is a decision conflict, not lost access.
      if (after) {
        const st = classifyForReport(g.kind, after.current, await loadFacts(g.kind, id, after.current))
        const stillPending = (checkId: string) => st.some((x) => x.state === 'pending' && x.check.id === checkId)
        if (!input.items.every((it) => stillPending(it.checkId))) return conflict(CONFLICT)
      }
      return (await existing()) ?? { error: NO_LONGER_CHANGEABLE }
    }

    // If the process dies after the RPC commits and before auditing, a replay
    // returns the stored receipt without re-auditing; report_text_history stays
    // the durable record of the change.
    for (const a of audit) {
      await logAuditEvent({
        action: AUDIT_ACTIONS.ai_grammar.apply,
        resourceType: g.kind === 'ci' ? 'sa_critical_incident' : 'guard_uir',
        resourceId: id,
        metadata: { field: a.field, source: a.source, check_id: a.checkId, new_rev: receipt.newRev, original_length: a.before, final_length: a.after, op_id: input.opId },
      })
    }
    return { ok: true, data: { receipt, view: await freshView() } }
  } catch (e) {
    if (isNextControlFlowError(e)) throw e
    console.error('[ai-grammar] applyGrammar failed', e)
    if (!rpcMayHaveRun) return { error: "Couldn't save the correction. Try again." }
    return { error: AMBIGUOUS, ambiguous: true }
  }
}

// authz-ok: delegates to gateReport in lib/ai-grammar/report-gate.ts, which calls assertActiveAccount then assertCanEditCi / assertCanEditUir
export async function rejectGrammar(kind: string, id: string, checkId: string): Promise<{ ok: true; data: { view: GrammarReviewView } } | { ok?: false; error: string; view?: GrammarReviewView }> {
  try {
    const g = await gateReport(kind, id, 'ai_grammar_write')
    if (!g.ok) return { error: g.error }
    if (!UUID_RE.test(checkId)) return { error: 'Invalid request.' }
    if (!g.eligible) return { error: 'This report is no longer pending review.' }
    const now = await readCurrentNarrative(g.kind, id)
    if (!now) return { error: 'This report no longer exists.' }
    const s = classifyForReport(g.kind, now.current, await loadFacts(g.kind, id, now.current))
      .find((x) => x.state === 'pending' && x.check.id === checkId)
    const freshView = async () => withKeyless(await buildGrammarReview({ kind: g.kind, id, userId: g.userId, eligible: g.eligible }, { allowModelCall: false }), g.keyless)
    if (!s || s.state !== 'pending') return { error: CONFLICT, view: await freshView() }
    const outcome = await callReject({ kind: g.kind, reportId: id, checkId, actor: g.userId, expectedRev: now.rev })
    if (outcome === 'ineligible') return { error: 'This report is no longer pending review.' }
    if (outcome === 'conflict') return { error: CONFLICT, view: await freshView() }
    await logAuditEvent({
      action: AUDIT_ACTIONS.ai_grammar.reject,
      resourceType: g.kind === 'ci' ? 'sa_critical_incident' : 'guard_uir',
      resourceId: id,
      metadata: { field: s.field, check_id: checkId },
    })
    return { ok: true, data: { view: await freshView() } }
  } catch (e) {
    if (isNextControlFlowError(e)) throw e
    console.error('[ai-grammar] rejectGrammar failed', e)
    return { error: "Couldn't record that. Try again." }
  }
}

/** Owner decision 2026-10-05 (supersedes spec §5.4 "admins with view access,
 *  any state and switch mode"): only someone who could REVIEW this report —
 *  its edit gate, which includes the requireSectionEdit('reports-sa')
 *  classification axis — and only while the kind's review switch admits
 *  them (Off ⇒ nobody; Pilot ⇒ super admins). Any report state. No rate
 *  limit and no model call (a read of stored history). UIR detail history
 *  arrives in 3c and inherits the same rule through assertCanEditUir. */
export async function getGrammarHistory(kind: string, id: string): Promise<{ ok: true; data: HistoryField[] } | { ok?: false; error: string }> {
  const active = await assertActiveAccount()
  if (!active.ok) return { ok: true, data: [] }
  if (!isReviewKind(kind) || !UUID_RE.test(id)) return { error: 'Unknown report.' }
  try {
    const [modes, access] = await Promise.all([getGrammarModes(), getAdminAccess()])
    if (!(await modeAllowsUser(modes[reviewSwitchKey(kind)], access))) return { ok: true, data: [] }
    if (!hasAdminClient()) return { ok: true, data: [] }
    // The edit gate reads the row through the USER client (RLS + deleted_at
    // filter) before the service-role readHistory, so it also proves the
    // caller can see a live report.
    const g = kind === 'ci' ? await assertCanEditCi(id) : await assertCanEditUir(id)
    if (!g.ok) return { ok: true, data: [] }
    return { ok: true, data: await readHistory(kind, id) }
  } catch (e) {
    if (isNextControlFlowError(e)) throw e
    if (isDenial(e)) return { ok: true, data: [] }   // assertCanEditUir → requireSaOrAdmin throws Forbidden
    console.error('[ai-grammar] getGrammarHistory failed', e)
    return { error: "Couldn't load the text history." }
  }
}

/** Undecided-suggestion counts for queue rows and send-email nudges. Unreadable / unreviewable ids get no entry. */
export async function getGrammarPendingCounts(kind: string, ids: string[]): Promise<{ ok: true; data: Record<string, number> } | { ok?: false; error: string }> {
  const active = await assertActiveAccount()
  if (!active.ok) return { ok: true, data: {} }
  if (!isReviewKind(kind) || !Array.isArray(ids)) return { error: 'Unknown report.' }
  return kind === 'uir' ? uirPendingCounts(ids) : ciPendingCounts(ids, active.userId)
}

async function uirPendingCounts(ids: string[]): Promise<{ ok: true; data: Record<string, number> } | { ok?: false; error: string }> {
  let access: SaAccess
  try {
    access = await requireSaOrAdmin()
  } catch (e) {
    if (isNextControlFlowError(e)) throw e
    if (isDenial(e)) return { ok: true, data: {} }
    throw e
  }
  // EDIT axis, not view (owner decision 2026-10-05, 3a did this for 'ci'; 3c moves the UIR path):
  // a count is only for someone who could act on it — the same classification axis
  // assertCanEditUir applies before getGrammarReview. requireSectionEdit alone passes every
  // non-admin; the requireSaOrAdmin above is the role gate it is paired with.
  const edit = await requireSectionEdit('reports-sa')
  if (!edit.ok) return { ok: true, data: {} }
  // Keyless = no NEW model calls; existing suggestions stay actionable
  // (owner decision 2026-09-30), so their counts stay visible. Only a missing
  // service-role client (facts unreadable) hides them. (2d, Codex #4)
  if (!hasAdminClient()) return { ok: true, data: {} }
  const [modes, admin] = await Promise.all([getGrammarModes(), getAdminAccess()])
  if (!(await modeAllowsUser(modes.uir_review, admin))) return { ok: true, data: {} }
  const clean = ids.filter((x) => UUID_RE.test(x)).slice(0, PENDING_COUNT_MAX_IDS)
  if (clean.length === 0) return { ok: true, data: {} }

  const supabase = await createClient()
  const cols = ['id', 'store_id', 'detachment_id', ...narrativeFieldsFor('uir')].join(', ')
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const { data, error } = await (supabase as any)
    .from('guard_uirs').select(cols).in('id', clean).is('deleted_at', null).eq('review_status', 'pending')
  if (error) {
    console.error('[ai-grammar] pending counts read failed', { error })
    return { error: "Couldn't load pending AI suggestions. Try again." }
  }
  // RLS alone is broader than the SA scope for an sa+supervisor account; apply
  // the same check the review action uses. (2d, Codex #3)
  const rows = ((data ?? []) as Record<string, string | null>[])
    .filter((r) => isUirInOwnRowScope(access, r.store_id, r.detachment_id))
  return countPending('uir', rows)
}

/** Shared tail: classify each row's current text against its stored facts (chunked by rows in classifyPendingRows). */
async function countPending(kind: ReportKind, rows: Record<string, string | null>[]): Promise<{ ok: true; data: Record<string, number> }> {
  return { ok: true, data: (await classifyPendingRows(kind, rows)).counts }
}

// Gate mirrors assertCanEditCi (which gates getGrammarReview): assertActiveAccount
// (in the export) + requireSectionEdit('reports-sa') + the admin / submitter /
// assignee row filter below. Deliberately NOT requireSaOrAdmin — a supervisor
// who is the case's assignee may review it, so they get a count too.
async function ciPendingCounts(ids: string[], userId: string): Promise<{ ok: true; data: Record<string, number> } | { ok?: false; error: string }> {
  // EDIT axis, not view (owner decision 2026-10-05, Codex 3a finding 5): a
  // count is only for someone who could act on it — the same classification
  // axis assertCanEditCi applies before getGrammarReview.
  const edit = await requireSectionEdit('reports-sa')
  if (!edit.ok) return { ok: true, data: {} }
  // Keyless = no NEW model calls; existing suggestions stay actionable (owner
  // decision 2026-09-30). Only a missing service-role client hides them.
  if (!hasAdminClient()) return { ok: true, data: {} }
  const [modes, admin] = await Promise.all([getGrammarModes(), getAdminAccess()])
  if (!(await modeAllowsUser(modes.ci_review, admin))) return { ok: true, data: {} }
  const clean = ids.filter((x) => UUID_RE.test(x)).slice(0, PENDING_COUNT_MAX_IDS)
  if (clean.length === 0) return { ok: true, data: {} }

  const supabase = await createClient()
  const cols = ['id', 'submitted_by', 'assigned_to', ...narrativeFieldsFor('ci')].join(', ')
  // eslint-disable-next-line @typescript-eslint/no-explicit-any -- generated Database type is stale (repo convention)
  const { data, error } = await (supabase as any)
    .from('sa_critical_incidents').select(cols).in('id', clean).is('deleted_at', null).eq('status', 'resolved')
  if (error) {
    console.error('[ai-grammar] ci pending counts read failed', { error })
    return { error: "Couldn't load pending AI suggestions. Try again." }
  }
  // RLS also admits shared-audience and detachment viewers, who cannot review
  // (getGrammarReview's gate is assertCanEditCi: admin, submitter or assignee).
  // Same admin-tier test as assertCanEditCi: isAdminRole (admin, super_admin,
  // department_manager), the same test AdminAccess.isAdmin uses.
  const isAdmin = isAdminRole(admin?.roles)
  const rows = ((data ?? []) as Record<string, string | null>[])
    .filter((r) => isAdmin || r.submitted_by === userId || r.assigned_to === userId)
  return countPending('ci', rows)
}

// ---------------------------------------------------------------------------
// Per-guard correction rates + coaching (spec §17.1, §17.4.4 O11/O13). STAFF
// ONLY: requireSaOrAdmin THROWS Forbidden for a guard or a supervisor, so a
// guard can never reach these reads; admins are then narrowed by classification
// (requireSectionView). The SQL functions run as service_role and BYPASS RLS,
// so the store/detachment arrays below are the only scoping defence.
// ---------------------------------------------------------------------------

// contract-v2 #5: callers pass PHT CALENDAR DATES with an EXCLUSIVE upper
// bound — never raw strings forwarded to a `timestamptz` RPC parameter
// (that implicitly parses as UTC midnight, not PHT midnight: under a UTC
// session a September range would drop September 1's first 8 PHT hours and
// include October 1's first 8). `toExclusive` is the first day OUTSIDE the
// range (e.g. `{ from: '2026-09-01', toExclusive: '2026-10-01' }` for all of
// September) so the boundary is always phtDayBoundsUtc(day).gteUtc — never
// someone's `.lteUtc`, which would need a fragile "last instant" reasoning.
export type DateRange = { from: string; toExclusive: string }
const ISO_DAY = /^\d{4}-\d{2}-\d{2}$/
const isRealDay = (d: unknown): d is string =>
  typeof d === 'string' && ISO_DAY.test(d) && (() => {
    const t = new Date(`${d}T12:00:00Z`).getTime()
    return !Number.isNaN(t) && new Date(t).toISOString().slice(0, 10) === d
  })()
// A bounded span keeps one call from scanning every UIR ever filed.
const MAX_RANGE_DAYS = 400
const validRange = (r: unknown): r is DateRange =>
  !!r && typeof r === 'object' && isRealDay((r as DateRange).from) && isRealDay((r as DateRange).toExclusive)
  && (r as DateRange).from < (r as DateRange).toExclusive
  && (Date.parse(`${(r as DateRange).toExclusive}T12:00:00Z`) - Date.parse(`${(r as DateRange).from}T12:00:00Z`)) / 86_400_000 <= MAX_RANGE_DAYS
function phtRangeToUtc(range: DateRange): { pFrom: string; pTo: string } {
  return { pFrom: phtDayBoundsUtc(range.from).gteUtc, pTo: phtDayBoundsUtc(range.toExclusive).gteUtc }
}

export type GuardRateRow = { guardId: string; checked: number; proposed: number; accepted: number }

/** Per-guard Proposed/Accepted rates over a UIR incident-date range (spec
 *  §17.4.4 O11). Admins see every guard; a non-admin SA is scoped to their
 *  own SaAccess store/detachment ids (never both arrays null for a
 *  non-admin — see resolveRatesScope). Pure supervisors cannot call this
 *  (requireSaOrAdmin throws). */
export async function getUirGuardCorrectionRates(range: DateRange): Promise<{ ok: true; data: GuardRateRow[] } | { ok?: false; error: string }> {
  const active = await assertActiveAccount()
  if (!active.ok) return { error: active.error }
  if (!validRange(range)) return { error: 'Invalid date range.' }
  const scope = await resolveRatesScope()
  if (scope.kind === 'error') return { error: scope.error }
  if (scope.kind === 'deny') return { ok: true, data: [] }
  const { pFrom, pTo } = phtRangeToUtc(range)
  // The report set is what THIS viewer's RLS lets them read; the scope arrays only narrow it further (see readableUirIds).
  // A read-all viewer skips the id pre-read: the RPC applies the same rule in SQL (p_all_readable, see viewerReadsAll).
  const readsAll = await viewerReadsAll('uir')
  const readable = readsAll ? null : await readableUirIds(pFrom, pTo)
  if (!readsAll) {
    if (!readable) return { error: "Couldn't load correction rates. Try again." }
    if (readable.length === 0) return { ok: true, data: [] }
  }
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const db = createAdminClient() as any
  // Codex recheck finding 6: the RPC returns ONE jsonb value — a JSON array of
  // per-guard objects (Task B5) — so a range spanning 1,001+ guards can never
  // lose rows to PostgREST's 1,000-row cap. supabase-js hands back that JSON
  // array as `data` directly.
  const { data, error } = await db.rpc('ai_grammar_uir_guard_rates', {
    p_from: pFrom, p_to: pTo,
    p_store_ids: scope.storeIds,
    p_detachment_ids: scope.detachmentIds,
    p_report_ids: readable, p_all_readable: readsAll,
  })
  if (error) {
    console.error('[ai-grammar] ai_grammar_uir_guard_rates failed', { error })
    return { error: "Couldn't load correction rates. Try again." }
  }
  return { ok: true, data: ((data ?? []) as { guard_id: string; checked: number; proposed: number; accepted: number }[]).map((r) => ({
    guardId: r.guard_id, checked: Number(r.checked), proposed: Number(r.proposed), accepted: Number(r.accepted),
  })) }
}

/** Does the CALLER's own SELECT policy read EVERY row of this report kind? (admin tier for CI; supervisor/admin for UIR.)
 *  Asked of the DB with the viewer's COOKIE client (never the admin client — the helper answers about auth.uid()).
 *  True only on an exact boolean `true` with no error; an error, a non-boolean or a throw is false, so the caller falls
 *  back to the id pre-read (correct, just slower). Next control-flow errors are rethrown. When true the rates / coaching
 *  RPCs get `p_report_ids: null, p_all_readable: true` and skip the ids filter in SQL — the same result as the full id
 *  list, minus tens of thousands of ids over PostgREST. Equal to RLS by construction: ai_grammar_viewer_reads_all copies
 *  the read-all arms of "guard_uirs: read scoped" / "sa_critical_incidents: read own or higher", and a CI catalog check
 *  (scripts/check-ai-grammar-read-all.mjs) pins those policies and the helper body together, so a policy change cannot
 *  leave the shortcut wider than RLS. */
async function viewerReadsAll(kind: 'uir' | 'ci'): Promise<boolean> {
  try {
    const supabase = await createClient()
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const { data, error } = await (supabase as any).rpc('ai_grammar_viewer_reads_all', { p_kind: kind })
    if (error) {
      console.error('[ai-grammar] viewer reads-all check failed', { error })
      return false
    }
    return data === true
  } catch (e) {
    if (isNextControlFlowError(e)) throw e
    console.error('[ai-grammar] viewer reads-all check failed', e instanceof Error ? { error: e } : { tag: 'non-error-throw' })
    return false
  }
}

/** The Critical Incident ids the CALLER can SELECT in [pFrom, pTo) (optionally one SA's), read with the caller's own
 *  cookie client so the CI RLS policy decides. Only used when viewerReadsAll('ci') is false: a read-all viewer (admin
 *  tier) skips this pre-read because the RPC then applies the same read-all arm in SQL (p_all_readable).
 *  The CI rates / coaching RPCs run as service role and take this set as their REQUIRED p_report_ids: the broader
 *  resolveRatesScope store/detachment arrays (own + head-client) are only an extra AND, never the access rule
 *  (a head SA must not read counts or narrative text of a peer's private incident they cannot open).
 *  Paged by fetchAllRows (unique id ordering; PostgREST caps a page at 1,000 rows). Returns null on a read failure
 *  (logged with a constant message + the Error object, never shown). */
async function readableCiIds(pFrom: string, pTo: string, saId?: string): Promise<string[] | null> {
  return readableReportIds('sa_critical_incidents', '[ai-grammar] readable CI ids failed', pFrom, pTo, saId ? { column: 'sa_id', id: saId } : undefined)
}

/** The UIR twin of readableCiIds: the guard_uirs ids the CALLER can SELECT in [pFrom, pTo) (optionally one guard's),
 *  read with their own cookie client so "guard_uirs: read scoped" decides. Skipped for a read-all viewer
 *  (viewerReadsAll('uir'): supervisor / admin), whose RPC call carries p_all_readable instead.
 *  resolveRatesScope is own + head-client stores/detachments but that policy has no head-client arm (a head SA gets the wider reach only through a
 *  supervisor role), so the scope arrays alone could hand an SA-only head SA counts and narrative text for UIRs they
 *  cannot open. The UIR rates / coaching RPCs take this set as their REQUIRED p_report_ids. Null on a read failure. */
async function readableUirIds(pFrom: string, pTo: string, guardId?: string): Promise<string[] | null> {
  return readableReportIds('guard_uirs', '[ai-grammar] readable UIR ids failed', pFrom, pTo, guardId ? { column: 'guard_id', id: guardId } : undefined)
}

/** Shared pager behind readableCiIds / readableUirIds: the live ids of one table the CALLER's RLS lets them SELECT in
 *  the window. Never called for a read-all viewer (see viewerReadsAll). */
async function readableReportIds(
  table: 'sa_critical_incidents' | 'guard_uirs', failureLog: '[ai-grammar] readable CI ids failed' | '[ai-grammar] readable UIR ids failed', pFrom: string, pTo: string, owner?: { column: 'sa_id' | 'guard_id'; id: string },
): Promise<string[] | null> {
  try {
    const supabase = await createClient()
    const rows = await fetchAllRows<{ id: string }>(() => {
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      let q = (supabase as any).from(table).select('id')
        .is('deleted_at', null).gte('incident_date', pFrom).lt('incident_date', pTo)
      if (owner) q = q.eq(owner.column, owner.id)
      return q
    })
    return rows.map((r) => r.id)
  } catch (e) {
    if (isNextControlFlowError(e)) throw e
    // log-args-ok: failureLog is typed as one of two constant literals (no free text)
    console.error(failureLog, e instanceof Error ? { error: e } : { tag: 'non-error-throw' })
    return null
  }
}

export type SaRateRow = { saId: string; checked: number; proposed: number; accepted: number }

/** Per-SA Proposed/Accepted rates over a CI incident-date range (3d-2). Same scope + gates as the UIR guard
 *  rates (resolveRatesScope: staff, reports-sa VIEW, reports-admin VIEW for admins), counted over ONLY the CIs the
 *  caller can SELECT (readableCiIds -> p_report_ids), plus the CI review switch:
 *  Off, or Pilot for a non-super-admin, reads as "no data" (an empty list — denied and empty look the same).
 *  Never makes a model call. */
export async function getCiSaCorrectionRates(range: DateRange): Promise<{ ok: true; data: SaRateRow[] } | { ok?: false; error: string }> {
  const active = await assertActiveAccount()
  if (!active.ok) return { error: active.error }
  if (!validRange(range)) return { error: 'Invalid date range.' }
  const [modes, access] = await Promise.all([getGrammarModes(), getAdminAccess()])
  if (!(await modeAllowsUser(modes.ci_review, access))) return { ok: true, data: [] }
  const scope = await resolveRatesScope()
  if (scope.kind === 'error') return { error: scope.error }
  if (scope.kind === 'deny') return { ok: true, data: [] }
  const { pFrom, pTo } = phtRangeToUtc(range)
  // R1-B1: the report set is what THIS viewer's RLS lets them read; the scope arrays only narrow it further.
  const readsAll = await viewerReadsAll('ci')
  const readable = readsAll ? null : await readableCiIds(pFrom, pTo)
  if (!readsAll) {
    if (!readable) return { error: "Couldn't load correction rates. Try again." }
    if (readable.length === 0) return { ok: true, data: [] }
  }
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const db = createAdminClient() as any
  // One jsonb array (like the guard rates), so a wide range can never lose rows to PostgREST's 1,000-row cap.
  const { data, error } = await db.rpc('ai_grammar_ci_sa_rates', {
    p_from: pFrom, p_to: pTo,
    p_store_ids: scope.storeIds,
    p_detachment_ids: scope.detachmentIds,
    p_report_ids: readable, p_all_readable: readsAll,
  })
  if (error) {
    console.error('[ai-grammar] ai_grammar_ci_sa_rates failed', { error })
    return { error: "Couldn't load correction rates. Try again." }
  }
  return { ok: true, data: ((data ?? []) as { sa_id: string; checked: number; proposed: number; accepted: number }[]).map((r) => ({
    saId: r.sa_id, checked: Number(r.checked), proposed: Number(r.proposed), accepted: Number(r.accepted),
  })) }
}

export type GuardCoaching = { categories: Record<string, number>; monthlyTrend: { month: string; checked: number; proposed: number }[]; pairs: { original: string; suggested: string }[] }

/** One guard's coaching card data (spec §17.4.4 O13). Same scope + gates as
 *  the rates action; staff only, never guards. */
export async function getGuardCoaching(guardId: string, range: DateRange): Promise<{ ok: true; data: GuardCoaching } | { ok?: false; error: string }> {
  const empty: GuardCoaching = { categories: {}, monthlyTrend: [], pairs: [] }
  const active = await assertActiveAccount()
  if (!active.ok) return { error: active.error }
  if (typeof guardId !== 'string' || !UUID_RE.test(guardId) || !validRange(range)) return { error: 'Invalid request.' }
  const scope = await resolveRatesScope()
  if (scope.kind === 'error') return { error: scope.error }
  if (scope.kind === 'deny') return { ok: true, data: empty }
  const { pFrom, pTo } = phtRangeToUtc(range)
  // Only this guard's UIRs the viewer's own RLS lets them read (see readableUirIds).
  const readsAll = await viewerReadsAll('uir')
  const readable = readsAll ? null : await readableUirIds(pFrom, pTo, guardId)
  if (!readsAll) {
    if (!readable) return { error: "Couldn't load coaching data. Try again." }
    if (readable.length === 0) return { ok: true, data: empty }
  }
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const db = createAdminClient() as any
  const { data, error } = await db.rpc('ai_grammar_guard_coaching', {
    p_guard_id: guardId, p_from: pFrom, p_to: pTo,
    p_store_ids: scope.storeIds,
    p_detachment_ids: scope.detachmentIds,
    p_report_ids: readable, p_all_readable: readsAll,
  })
  if (error) {
    console.error('[ai-grammar] ai_grammar_guard_coaching failed', { error })
    return { error: "Couldn't load coaching data. Try again." }
  }
  return { ok: true, data: (data as GuardCoaching) ?? empty }
}

/** One SA's Critical Incident coaching data (3d-2). Same scope + gates as getCiSaCorrectionRates: the CI review
 *  switch (Off, or Pilot for a non-super-admin, reads as "no data"), then resolveRatesScope. Denied and "no data"
 *  are the same empty shape. Never makes a model call. */
export async function getSaCoaching(saId: string, range: DateRange): Promise<{ ok: true; data: GuardCoaching } | { ok?: false; error: string }> {
  const empty: GuardCoaching = { categories: {}, monthlyTrend: [], pairs: [] }
  const active = await assertActiveAccount()
  if (!active.ok) return { error: active.error }
  if (typeof saId !== 'string' || !UUID_RE.test(saId) || !validRange(range)) return { error: 'Invalid request.' }
  const [modes, access] = await Promise.all([getGrammarModes(), getAdminAccess()])
  if (!(await modeAllowsUser(modes.ci_review, access))) return { ok: true, data: empty }
  const scope = await resolveRatesScope()
  if (scope.kind === 'error') return { error: scope.error }
  if (scope.kind === 'deny') return { ok: true, data: empty }
  const { pFrom, pTo } = phtRangeToUtc(range)
  // R1-B1: only incidents of this SA that the viewer's own RLS lets them read (see readableCiIds).
  const readsAll = await viewerReadsAll('ci')
  const readable = readsAll ? null : await readableCiIds(pFrom, pTo, saId)
  if (!readsAll) {
    if (!readable) return { error: "Couldn't load coaching data. Try again." }
    if (readable.length === 0) return { ok: true, data: empty }
  }
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const db = createAdminClient() as any
  const { data, error } = await db.rpc('ai_grammar_sa_coaching', {
    p_sa_id: saId, p_from: pFrom, p_to: pTo,
    p_store_ids: scope.storeIds,
    p_detachment_ids: scope.detachmentIds,
    p_report_ids: readable, p_all_readable: readsAll,
  })
  if (error) {
    console.error('[ai-grammar] ai_grammar_sa_coaching failed', { error })
    return { error: "Couldn't load coaching data. Try again." }
  }
  return { ok: true, data: (data as GuardCoaching) ?? empty }
}
