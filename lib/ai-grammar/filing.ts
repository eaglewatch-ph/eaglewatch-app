// lib/ai-grammar/filing.ts
//
// checkFilingGrammar (spec §17.5.2): the filing-time review step. Never
// blocks filing — every non-'ready' status means "file without the step",
// which the caller does by simply proceeding with its normal save; this
// module is read-only and never touches the report/record being filed.
import 'server-only'
import { createAdminClient, hasAdminClient } from '@/lib/supabase/admin'
import { assertActiveAccount } from './active'
import { getGrammarModes, grammarConfigured, getBudgetState } from './settings'
import { reserveRuns } from './budget'
import { insertChecks, finalizeRun, type CheckInsertRow } from './store'
import { persistedForm } from './filing-normalise'
import { lfNewlines } from './newlines'
import { callModelRaw } from './claude'
import { apiKeyIdFor } from './keys'
import { apiKeyIdOfSlot, callWithSlotFailover } from './key-pool'
import { IAS_NARRATIVE_FIELDS, INSPECTION_NARRATIVE_FIELDS, DAR_NARRATIVE_FIELDS, GRAMMAR_MODELS, MIN_CHECK_LENGTH, MAX_FILING_SEGMENTS, MAX_FINAL_TEXT_LENGTH, estimateRequestCostUsd } from './config'
import { textHash } from './hash'
import { detectFactDrift } from './fact-drift'
import { gate as rateLimitGate } from '@/lib/rate-limit/wrap'
import { getAdminAccess } from '@/lib/admin-rbac/access'
import { createClient } from '@/lib/supabase/server'
import { periodLockState } from '@/lib/dtr-scope'
import {
  gateCiFiling, gateGuardUirFiling, gateGuardUirResubmit, gateIasSave, gateIasIncidentEdit,
  gateInspectionFiling, gateInspectionEdit, gateDarAdmin, gateDarSupervisor,
} from '@/lib/reports/filing-gates'
import {
  filingSystemPrompt, filingOutputSchema, buildFilingUserContent, validateFilingOutput,
  type FilingSegment,
} from './filing-prompt'
import { modeAllowsUser } from './pilot'
import type { GrammarKind, SwitchKey } from './kinds'
import type { Category } from './categories'
import { UUID_RE } from '@/lib/uuid'

export type FilingSurface =
  | 'ci-submit' | 'uir-submit' | 'uir-resubmit'
  | 'ias-save' | 'ias-edit'
  | 'inspection-mcdo-submit' | 'inspection-mcdo-edit'
  | 'inspection-ps-submit' | 'inspection-ps-edit'
  | 'dar-admin' | 'dar-supervisor'

export type FilingContext = {
  reportId?: string
  existingId?: string | null
  iasId?: string
  inspectionId?: string
  detachmentId?: string
  date?: string
}

export type FilingInputSegment = { field: string; rowKey?: string; text: string }

export type CheckFilingGrammarInput = {
  kind: GrammarKind
  surface: FilingSurface
  filingToken: string
  context: FilingContext
  segments: FilingInputSegment[]
}

export type FilingReadyItem = {
  checkId: string
  field: string
  rowKey?: string
  original: string
  suggested: string
  categories: Category[]
  drift: string[]
}

export type CheckFilingGrammarResult =
  // `notConfigured` / `paused` on a ready result = some segments could not be
  // checked (no API key / filing budget paused) and only the already-cached
  // suggestions are returned (owner rule: existing suggestions stay usable).
  | { status: 'ready'; items: FilingReadyItem[]; notConfigured?: true; paused?: true }
  | { status: 'hidden' | 'paused' | 'not_configured' | 'limited' | 'error' }

// Per-segment JSON envelope (key + quotes + categories array, in the request
// AND the echoed response) that 2b's chars/3 estimator doesn't model.
export const ENVELOPE_CHARS_PER_SEGMENT = 200

/** Chars the filing estimate prices: the sent texts plus a fixed envelope per segment. Shared with the live smoke. */
export function filingSentChars(texts: string[], segmentCount: number): number {
  return texts.join('').length + ENVELOPE_CHARS_PER_SEGMENT * segmentCount
}
const MAX_SEGMENTS = MAX_FILING_SEGMENTS
const MAX_SEGMENT_CHARS = MAX_FINAL_TEXT_LENGTH

function segmentKey(field: string, rowKey?: string): string {
  return rowKey ? `${field}:${rowKey}` : field
}

// ---------------------------------------------------------------------------
// Discriminated runtime schema (Codex P1-2): `surface` is the ONLY thing a
// caller chooses that determines authorization; `kind` is only ever CHECKED
// against the surface's fixed kind here, never trusted on its own. Before
// this fix a guard could submit `surface: 'uir-submit'` with `kind: 'ias'`:
// the guard gate would pass, but the IAS switch/model would be used without
// deployment authorization. This also fixes the field allow-list, context
// shape (uuid/date), unique segment keys, and row-key format — all missing
// before — and turns the old silent truncation of an oversized segment into
// a rejection. Reference pattern: lib/reports/narrative-fields.ts:38 (a
// per-kind field list this codebase already uses for CI/UIR).
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/
const DAR_ENTRY_ROW_KEY_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}:(DS|NS)$/i

const CI_FIELDS = ['who_text', 'what_text', 'when_text', 'where_text', 'why_text', 'how_text', 'investigation_result', 'actions_taken', 'recommendation'] as const
const UIR_FIELDS = ['who_text', 'what_text', 'where_text', 'why_text', 'how_text', 'actions_taken'] as const
const IAS_FIELDS = IAS_NARRATIVE_FIELDS
const INSPECTION_FIELDS = INSPECTION_NARRATIVE_FIELDS
const DAR_FIELDS = DAR_NARRATIVE_FIELDS

type ContextKind = 'uuid' | 'uuid-nullable' | 'date'

interface FilingSurfaceSpec {
  kind: GrammarKind
  fields: readonly string[]
  // Context keys THIS surface requires and how each is validated. A key not
  // listed here is ignored (not read) even if the caller sends it.
  context: Partial<Record<'reportId' | 'existingId' | 'iasId' | 'inspectionId' | 'detachmentId' | 'date', ContextKind>>
}

const FILING_SURFACES: Record<FilingSurface, FilingSurfaceSpec> = {
  'ci-submit': { kind: 'ci', fields: CI_FIELDS, context: {} },
  'uir-submit': { kind: 'uir', fields: UIR_FIELDS, context: {} },
  'uir-resubmit': { kind: 'uir', fields: UIR_FIELDS, context: { reportId: 'uuid' } },
  'ias-save': { kind: 'ias', fields: IAS_FIELDS, context: { existingId: 'uuid-nullable' } },
  'ias-edit': { kind: 'ias', fields: IAS_FIELDS, context: { iasId: 'uuid' } },
  'inspection-mcdo-submit': { kind: 'inspection', fields: INSPECTION_FIELDS, context: {} },
  'inspection-mcdo-edit': { kind: 'inspection', fields: INSPECTION_FIELDS, context: { inspectionId: 'uuid' } },
  'inspection-ps-submit': { kind: 'inspection', fields: INSPECTION_FIELDS, context: {} },
  'inspection-ps-edit': { kind: 'inspection', fields: INSPECTION_FIELDS, context: { inspectionId: 'uuid' } },
  'dar-admin': { kind: 'dar', fields: DAR_FIELDS, context: { detachmentId: 'uuid', date: 'date' } },
  'dar-supervisor': { kind: 'dar', fields: DAR_FIELDS, context: { detachmentId: 'uuid', date: 'date' } },
}

// Row-key rule depends on the (kind, field) pair, not the surface: within a
// single 'dar' surface, handover_notes uses the DS/NS key while entry_notes
// and unmanned_reason use the `<post_id uuid>:DS|NS` key (spec §17.5.2).
// Every other kind takes no row key at all.
function validateRowKey(kind: GrammarKind, field: string, rowKey: string | undefined): string | null {
  if (kind === 'dar' && field === 'handover_notes') {
    if (rowKey !== 'DS' && rowKey !== 'NS') return `handover_notes row key must be DS or NS, got ${String(rowKey)}`
    return null
  }
  if (kind === 'dar' && (field === 'entry_notes' || field === 'unmanned_reason')) {
    if (!rowKey || !DAR_ENTRY_ROW_KEY_RE.test(rowKey)) return `${field} row key must be <post_id uuid>:DS|NS, got ${String(rowKey)}`
    return null
  }
  if (rowKey !== undefined) return `${field} does not take a row key`
  return null
}

// Codex P2 finding 5: `context` (and every value below) crosses the server
// action wire as `unknown` — the `FilingContext` type is a compile-time
// promise only. A null context on an edit surface (e.g. `{ context: null }`)
// used to throw here (`c[key]` on null) BEFORE checkFilingGrammar's own
// try/catch was reached, so a malformed request could crash the action
// instead of returning `{ status: 'error' }`.
function validateFilingContext(spec: FilingSurfaceSpec['context'], context: unknown): string | null {
  if (typeof context !== 'object' || context === null || Array.isArray(context)) return 'context must be an object'
  const c = context as Record<string, unknown>
  for (const [key, contextKind] of Object.entries(spec)) {
    const value = c[key]
    if (contextKind === 'uuid') {
      if (typeof value !== 'string' || !UUID_RE.test(value)) return `context.${key} must be a uuid`
    } else if (contextKind === 'uuid-nullable') {
      if (value !== null && value !== undefined && (typeof value !== 'string' || !UUID_RE.test(value))) {
        return `context.${key} must be a uuid or null`
      }
    } else if (contextKind === 'date') {
      if (typeof value !== 'string' || !DATE_RE.test(value)) return `context.${key} must be YYYY-MM-DD`
    }
  }
  return null
}

/** Validates the WHOLE request against the surface's fixed schema before any
 *  gate call or spend. Returns an error string, or null when valid. Never
 *  truncates — an oversized segment is rejected, not silently shortened.
 *
 *  Codex P2 finding 5: `input` is typed `CheckFilingGrammarInput` for
 *  callers, but a server action's real argument crosses the wire as
 *  `unknown` — TypeScript types do not validate it. Every property below is
 *  read only after its container is confirmed to be a non-null, non-array
 *  object (or, for `segments`, an array of same), so a malformed request —
 *  `null` input, `segments: [null]`, a non-string `field` — returns a
 *  message instead of throwing a property-access TypeError. */
function validateFilingRequest(input: unknown): string | null {
  if (typeof input !== 'object' || input === null || Array.isArray(input)) return 'request must be an object'
  const req = input as Record<string, unknown>

  const spec = FILING_SURFACES[req.surface as FilingSurface]
  if (!spec) return `Unknown surface: ${String(req.surface)}`
  if (req.kind !== spec.kind) {
    return `kind ${String(req.kind)} does not match surface ${String(req.surface)} (expected ${spec.kind})`
  }

  const contextError = validateFilingContext(spec.context, req.context)
  if (contextError) return contextError

  if (!Array.isArray(req.segments)) return 'segments must be an array'
  if (req.segments.length > MAX_SEGMENTS) return `too many segments (max ${MAX_SEGMENTS})`

  const seenKeys = new Set<string>()
  for (const rawSeg of req.segments) {
    if (typeof rawSeg !== 'object' || rawSeg === null || Array.isArray(rawSeg)) return 'each segment must be an object'
    const seg = rawSeg as Record<string, unknown>
    if (typeof seg.field !== 'string' || !spec.fields.includes(seg.field as (typeof spec.fields)[number])) {
      return `field not allowed for ${String(req.kind)}: ${String(seg.field)}`
    }
    if (seg.rowKey !== undefined && typeof seg.rowKey !== 'string') return `segment ${seg.field} rowKey must be a string`
    const rowKeyError = validateRowKey(req.kind as GrammarKind, seg.field, seg.rowKey as string | undefined)
    if (rowKeyError) return rowKeyError
    const key = segmentKey(seg.field, seg.rowKey as string | undefined)
    if (seenKeys.has(key)) return `duplicate segment key: ${key}`
    seenKeys.add(key)
    if (typeof seg.text !== 'string') return `segment ${key} text must be a string`
    if (seg.text.length > MAX_SEGMENT_CHARS) return `segment ${key} exceeds ${MAX_SEGMENT_CHARS} chars`
  }
  return null
}

// One try/catch around the whole gate dispatch, deliberately: a gate that
// redirects/throws (unauthenticated, forbidden) is a deny for THIS optional
// step only — it must never hijack navigation or surface an error the real
// save action didn't raise. See this plan's ground rules.
async function surfaceGateOk(input: CheckFilingGrammarInput): Promise<boolean> {
  try {
    switch (input.surface) {
      case 'ci-submit': return (await gateCiFiling()).ok
      case 'uir-submit': return (await gateGuardUirFiling()).ok
      case 'uir-resubmit': return (await gateGuardUirResubmit(input.context.reportId!)).ok
      case 'ias-save': return (await gateIasSave(input.context.existingId ?? null)).ok
      case 'ias-edit': return (await gateIasIncidentEdit(input.context.iasId!)).ok
      case 'inspection-mcdo-submit': return (await gateInspectionFiling('sa_inspections_sp')).ok
      case 'inspection-mcdo-edit': return (await gateInspectionEdit('sa_inspections_sp', input.context.inspectionId!)).ok
      case 'inspection-ps-submit': return (await gateInspectionFiling('sa_inspections_planet_sports_sp')).ok
      case 'inspection-ps-edit': return (await gateInspectionEdit('sa_inspections_planet_sports_sp', input.context.inspectionId!)).ok
      case 'dar-admin': return (await gateDarAdmin(input.context.detachmentId!, input.context.date!)).ok
      case 'dar-supervisor': {
        const { access } = await gateDarSupervisor(input.context.detachmentId!, input.context.date!)
        // Same closed-period rule as submitDarForDate (lib/dar/submit-actions.ts): never spend budget on a submit that will be refused.
        // Fail closed: anything but a confirmed 'open' lock skips the check (the real submit says why).
        // admin-literal-ok: DarRole enum, derived from the admin tier in lib/dar-scope.ts
        if (access.role !== 'admin' && await periodLockState(await createClient(), input.context.detachmentId!, input.context.date!) !== 'open') return false
        return true
      }
      default: return false
    }
  } catch {
    return false
  }
}

export async function checkFilingGrammar(input: CheckFilingGrammarInput): Promise<CheckFilingGrammarResult> {
  // `CheckFilingGrammarInput` is a compile-time promise only: the real caller
  // is a 'use server' action, so `input` crosses the wire as `unknown`.
  // Everything — including the first shape guard — lives inside this one
  // try/catch, so no malformed request or unexpected throw (insertChecks
  // after a billed call, a transport shape the union misses) can escape as an
  // exception: every non-'ready' status means "file without the step".
  //
  // Gate order mirrors the REVIEW path (gateReportInner in
  // securityassistant/_shared/ai-grammar-actions.ts): active account → per-user
  // rate limit (before anything that can reserve budget or call the model) →
  // request validation → surface gate → switch → hasAdminClient (fully not
  // configured) → keyless / budget (only block NEW model calls; cached
  // suggestions for this token are still returned).
  try {
    const raw: unknown = input
    if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) return { status: 'error' }
    const token = (raw as Record<string, unknown>).filingToken
    if (typeof token !== 'string' || !UUID_RE.test(token)) return { status: 'error' }

    const active = await assertActiveAccount()
    if (!active.ok) return { status: 'hidden' }

    const limit = await rateLimitGate('ai_grammar_filing', `user:${active.userId}`, { userId: active.userId, resourceType: 'ai_grammar' })
    if (!limit.allowed) return { status: 'limited' }

    // Discriminated schema (Codex P1-2) — before the surface gate, the
    // switch, or any budget/model spend: surface → kind, field allow-list,
    // context uuid/date shape, unique segment keys, row-key format, and a hard
    // reject (never a silent truncation) on an oversized segment.
    if (validateFilingRequest(input)) return { status: 'error' }

    if (!(await surfaceGateOk(input))) return { status: 'hidden' }

    const modes = await getGrammarModes()
    const mode = modes[`${input.kind}_filing` as SwitchKey]
    // pilot: super admins and the pilot-tester list (#2546); the access snapshot is only read for pilot.
    if (!(await modeAllowsUser(mode, mode === 'pilot' ? await getAdminAccess() : null))) return { status: 'hidden' }

    // No service-role client => nothing below can work (token/cache reads,
    // reservation, checks all need it).
    if (!hasAdminClient()) return { status: 'not_configured' }

    const segments = input.segments.filter((seg) => seg.text.trim().length >= MIN_CHECK_LENGTH)
    if (segments.length === 0) return { status: 'ready', items: [] }

    const admin = createAdminClient()

    // Single-use tokens (Codex P2 finding 1): refuse a RECORDED token before
    // any cache lookup or reservation. "Recorded" = the token already exists
    // in ai_grammar_filing_tokens (written once, under the same advisory lock
    // ai_grammar_insert_checks takes for filing rows). Best-effort against a
    // genuinely concurrent recorder (a plain SELECT); the DB-side lock makes
    // that race harmless — a check inserted after the recorder wins lands
    // unbound and is never shown to a reviewer.
    // `as any`: the new ai_grammar_* tables are not in the generated types yet.
    const { data: tokenRow, error: tokenLookupError } = await (admin as any)
      .from('ai_grammar_filing_tokens')
      .select('token')
      .eq('token', token)
      .maybeSingle()
    if (tokenLookupError) return { status: 'error' }
    if (tokenRow) return { status: 'error' }

    // `as any`: same reason — ai_grammar_checks is not in the generated types.
    const { data: existingChecks, error: cacheError } = await (admin as any)
      .from('ai_grammar_checks')
      .select('field, row_key, source_hash')
      .eq('kind', input.kind)
      .eq('filing_token', input.filingToken)
    // supabase-js returns errors, it does not throw — a cache lookup failure
    // must stop here as 'error', not treat every segment as uncached and
    // re-spend on ones that already have a check.
    if (cacheError) return { status: 'error' }

    const cached = new Set(
      ((existingChecks ?? []) as Array<{ field: string; row_key: string | null; source_hash: string }>)
        .map((c) => `${segmentKey(c.field, c.row_key ?? undefined)}:${c.source_hash}`),
    )
    const toCall = segments.filter((seg) => !cached.has(`${segmentKey(seg.field, seg.rowKey)}:${textHash(seg.text)}`))

    if (toCall.length === 0) {
      return { status: 'ready', items: await fetchReadyItems(admin, input.kind, input.filingToken, segments) }
    }

    // From here on a NEW model call is needed. Missing key / paused budget
    // only skip that call ("file normally") — they never block filing.
    const cachedSegments = segments.filter((seg) => !toCall.includes(seg))
    const partial = async (flag: 'notConfigured' | 'paused'): Promise<CheckFilingGrammarResult> =>
      cachedSegments.length > 0
        ? { status: 'ready', items: await fetchReadyItems(admin, input.kind, input.filingToken, cachedSegments), [flag]: true }
        : { status: flag === 'paused' ? 'paused' : 'not_configured' }

    if (!grammarConfigured()) return partial('notConfigured')

    // getBudgetState fails CLOSED (unavailable ⇒ filingPaused).
    const budget = await getBudgetState()
    if (budget.filingPaused) return partial('paused')

    const model = GRAMMAR_MODELS[input.kind]
    const sentTexts: Record<string, string> = {}
    for (const seg of toCall) sentTexts[segmentKey(seg.field, seg.rowKey)] = seg.text
    const estimatedCostUsd = estimateRequestCostUsd(
      model,
      filingSentChars(Object.values(sentTexts), toCall.length),
    )

    const reserved = await reserveRuns('filing', active.userId, [{
      kind: input.kind, reportId: null, filingToken: input.filingToken, model,
      fieldCount: toCall.length, estimatedCostUsd, sentTexts,
      // Recorded on the run right after it is reserved (budget.ts), so it is attributed while pending too.
      apiKey: apiKeyIdFor(input.kind),
    }])
    if (reserved.status === 'paused') return partial('paused')
    const runId = reserved.runIds[0]

    // The model works in LF: a FormData field arrives in its persisted CRLF form, and a model that echoes an unchanged
    // segment with LF line breaks would otherwise read as "changed with no categories" and fail the whole output. The
    // suggestion goes back to the persisted form below (persistedForm), so the check row still matches the saved bytes.
    const filingSegments: FilingSegment[] = toCall.map((seg) => ({ key: segmentKey(seg.field, seg.rowKey), text: lfNewlines(seg.text) }))
    // The key this call is made with (callModelRaw picks the same one via clientFor, or the key pool slot's client), recorded on the run.
    const rawParams = {
      kind: input.kind,
      model,
      system: filingSystemPrompt(input.kind),
      userContent: buildFilingUserContent(filingSegments),
      schema: filingOutputSchema(),
    }
    const started = Date.now()
    // Key pool (plan Task 17): a credit / billing / auth failure moves the run to the other slot and retries once there.
    // With one key (reserved.keySlot undefined) this is the plain call it always was.
    const out = await callWithSlotFailover({
      runId, slot: reserved.keySlot ?? null,
      call: (client) => (client ? callModelRaw(rawParams, { client }) : callModelRaw(rawParams)),
    })
    const result = out.result
    const apiKey = apiKeyIdOfSlot(out.slot) ?? apiKeyIdFor(input.kind)
    const latencyMs = Date.now() - started

    if (!result.ok) {
      await finalizeRun(runId, model, {
        outcome: result.outcome,
        errorCode: result.errorCode,
        usage: result.usage,
        latencyMs,
        // contract-v2 item 1: 'none' billing is a proven-unbilled 4xx (never
        // uncertain even with usage null); any other failure with usage still
        // null (timeout, connection, 5xx, unknown) keeps the reserved
        // estimate. Usage present prices from usage.
        costUncertain: result.billing === 'uncertain' && result.usage === null,
        apiKey,
      })
      return { status: 'error' }
    }

    let parsed: unknown
    try { parsed = JSON.parse(result.text) } catch {
      await finalizeRun(runId, model, { outcome: 'error', errorCode: 'invalid_json', usage: result.usage, latencyMs, apiKey })
      return { status: 'error' }
    }
    const validated = validateFilingOutput(parsed, filingSegments)
    if ('error' in validated) {
      await finalizeRun(runId, model, { outcome: 'error', errorCode: 'invalid_output', usage: result.usage, latencyMs, apiKey })
      return { status: 'error' }
    }

    // P2-7: finalize from the KNOWN usage BEFORE insertChecks — a billed
    // call must be costed even if persisting its checks then fails. One run
    // per live request, so skipAlerts stays unset (alerts evaluate).
    await finalizeRun(runId, model, { outcome: 'ok', errorCode: null, usage: result.usage, latencyMs, apiKey })

    const byKey = new Map(toCall.map((seg) => [segmentKey(seg.field, seg.rowKey), seg]))
    const rows = validated.segments.map((seg) => {
      const sent = byKey.get(seg.key)!
      // 3b (Codex plan review F7): store the suggestion in the PERSISTED form of its field — the recorder derives
      // "use" only on exact equality with what the save action stores, and the check row is immutable.
      const suggested = persistedForm(sent.field, seg.text) ?? seg.text
      const row: CheckInsertRow = {
        kind: input.kind, stage: 'filing', report_id: null, report_ref: null,
        filing_token: input.filingToken, field: sent.field, row_key: sent.rowKey ?? null,
        source_hash: textHash(sent.text), original_text: sent.text, suggested_text: suggested,
        drift_flags: detectFactDrift(sent.text, suggested).flags, categories: seg.categories, run_id: runId,
      }
      return row
    })
    await insertChecks(rows)

    return { status: 'ready', items: await fetchReadyItems(admin, input.kind, input.filingToken, segments) }
  } catch {
    return { status: 'error' }
  }
}

async function fetchReadyItems(
  admin: ReturnType<typeof createAdminClient>,
  kind: GrammarKind,
  filingToken: string,
  segments: FilingInputSegment[],
): Promise<FilingReadyItem[]> {
  // `as any`: the new ai_grammar_* tables are not in the generated types yet.
  const { data, error } = await (admin as any)
    .from('ai_grammar_checks')
    .select('id, field, row_key, original_text, suggested_text, categories, drift_flags, source_hash')
    .eq('kind', kind)
    .eq('filing_token', filingToken)
  if (error) return []
  const rows = (data ?? []) as Array<{
    id: string; field: string; row_key: string | null; original_text: string; suggested_text: string
    categories: Category[]; drift_flags: string[]; source_hash: string
  }>
  const bySourceKey = new Map(rows.map((r) => [`${segmentKey(r.field, r.row_key ?? undefined)}:${r.source_hash}`, r]))
  const items: FilingReadyItem[] = []
  for (const seg of segments) {
    const row = bySourceKey.get(`${segmentKey(seg.field, seg.rowKey)}:${textHash(seg.text)}`)
    if (!row) continue
    items.push({
      checkId: row.id, field: row.field, rowKey: row.row_key ?? undefined,
      original: row.original_text, suggested: row.suggested_text,
      categories: row.categories, drift: row.drift_flags,
    })
  }
  return items
}
