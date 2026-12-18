// Server-side loaders for the admin McDo UIR Stats tabs (Overview, Settings, Alerts: each loads only what it shows). Every value is PROJECTED by name (hard rule h23): the settings row, the
// form targets and the notification rows carry more than the browser needs (form addresses and ids, pause-reason internals),
// so nothing is passed through whole. Counts and the AI budget come from `loadMcdoProgress` (already projected). The Progress and Held
// tabs read through `loadMcdoProgress` and the shared held loader (uir/mcdo/held/load-held.ts).
import 'server-only'

import { createAdminClient } from '@/lib/supabase/admin'
import { createClient } from '@/lib/supabase/server'
import { selectAllInChunks } from '@/lib/supabase/chunked-in'
import { fetchAllRows } from '@/lib/dashboard/fetch-all-rows'
import { createLoader } from '@/lib/mcdo-form/load'
import { countFranchise } from '@/lib/mcdo-form/franchise-load'
import { getRequestNow } from '@/lib/datetime/request-now'
import { readImportSummary } from '@/lib/mcdo-form/import/chunks'
import { readLoosePreview } from '@/lib/mcdo-form/import/loose'
import { loadMcdoProgress } from '@/lib/mcdo-form/progress'
import { normalizeText, QUESTION_TITLES, resolveQuestions } from '@/lib/mcdo-form/definition'
import { MCDO_COLOURS, type FormDefinition, type McdoColour } from '@/lib/mcdo-form/types'
import { blockReasons } from './block-reasons'
import type { LoosePreviewView } from '@/lib/mcdo-form/import/loose-view'
import type { McdoTabCounts } from './McdoSendingTabs'
import { LIST_KEYS, parseListPageSize, type AlertRow, type AlertsData, type AttentionView, type EarlierLooseImport, type ImportView, type ListKey, type ListRow, type MappingView, type McdoSettingsData, type OverviewData, type SettingsView, type TargetView, type TypeChoice } from './types'

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Row = Record<string, any>

export const ALERT_PAGE_SIZE = 25

const SEND_PAUSE_TEXT: Record<string, string> = {
  form_changed: "McDo's form changed",
  rejected_by_form: 'the form rejected a submit',
  uncertain_streak: 'two answers in a row were unclear',
  new_cap_reached: "today's new-report safety limit was reached",
}
const AI_PAUSE_TEXT: Record<string, string> = {
  provider_error: 'the AI service returned errors',
  timeout: 'the AI service did not answer in time',
  budget_paused: 'the AI budget is used up',
  no_key_slot: 'no AI account has room left',
  missing_key: 'no AI key is set up',
  grammar_off: 'the AI grammar check is switched off',
  permission: 'the AI tidy-up was refused by the database',
}

const KIND_LABELS: Record<string, string> = {
  form_changed: 'Form changed',
  send_failing: 'Sending failing',
  ai_unavailable: 'AI unavailable',
  uncertain: 'Unclear answer from McDo',
  canary_ready: 'First sends ready to check',
  stalled: 'Sending stalled',
  new_cap_reached: 'New-report limit reached',
  reconcile_repaired: 'Daily repair fixed something',
}

const str = (v: unknown): string | null => (typeof v === 'string' && v !== '' ? v : null)
const bool = (v: unknown): boolean => v === true

function fail(what: string, error: { code?: string } | null): never {
  console.error('[mcdo-uir-stats] page read failed', { what, code: error?.code })
  throw new Error('McDo UIR Stats page unavailable')
}

function settingsView(r: Row): SettingsView {
  return {
    newEnabled: bool(r.new_enabled),
    newEnabledAt: str(r.new_enabled_at),
    backlogEnabled: bool(r.backlog_enabled),
    backlogPaused: bool(r.backlog_paused),
    backlogStartedOn: str(r.backlog_started_on),
    continueAt: str(r.backlog_continue_at),
    aiPausedAt: str(r.ai_paused_at),
    aiPausedReasonText: r.ai_paused_reason ? (AI_PAUSE_TEXT[r.ai_paused_reason] ?? 'see the alert history') : null,
    sendPausedAt: str(r.send_paused_at),
    sendPausedReasonText: r.send_paused_reason ? (SEND_PAUSE_TEXT[r.send_paused_reason] ?? 'see the alert history') : null,
    backoffUntil: str(r.backoff_until),
    importConfirmedAt: str(r.import_confirmed_at),
    mappingVersion: Number(r.mapping_version) || 1,
    pace: {
      rampDay1: Number(r.ramp_day1),
      rampDays2to4: Number(r.ramp_days2to4),
      rampAfter: Number(r.ramp_after),
      windowStart: String(r.window_start ?? '07:00').slice(0, 5),
      windowEnd: String(r.window_end ?? '21:00').slice(0, 5),
      newCapRun: Number(r.new_cap_run),
      newCapDay: Number(r.new_cap_day),
    },
  }
}

function targetView(target: 'test' | 'mcdo', r: Row | undefined): TargetView {
  const def = (r?.definition ?? null) as FormDefinition | null
  const hash = str(r?.definition_hash)
  const approvedHash = str(r?.approved_hash)
  return {
    target,
    hasAddress: target === 'test' ? Boolean(r?.form_url) : false,
    hash: hash ? hash.slice(0, 12) : null,
    fullHash: hash,
    approved: Boolean(hash) && approvedHash === hash,
    changed: Boolean(approvedHash) && approvedHash !== hash,
    checkedAt: str(r?.checked_at),
    questionCount: def?.questions ? def.questions.length : null,
    resolves: def?.questions ? resolveQuestions(def).ok : null,
  }
}

function typeChoicesOf(def: FormDefinition | null): TypeChoice[] {
  if (!def?.questions) return []
  const resolved = resolveQuestions(def)
  if (!resolved.ok) return []
  const keys: Record<McdoColour, 'typeBlue' | 'typeRed' | 'typeOrange' | 'typeGreen'> = {
    blue: 'typeBlue', red: 'typeRed', orange: 'typeOrange', green: 'typeGreen',
  }
  return MCDO_COLOURS.flatMap((colour) => resolved.q[keys[colour]].choices.map((value) => ({ value, colour })))
}

/** The rows of each list: a state filter, applied AFTER select() (the filters live on the builder it returns, not on from()). */
const LIST_FILTER: Record<ListKey, { filter: (q: Row) => Row; withCode: boolean }> = {
  failed: { filter: (q) => q.eq('state', 'failed'), withCode: true },
  uncertain: { filter: (q) => q.eq('state', 'uncertain'), withCode: false },
  duplicates: { filter: (q) => q.eq('state', 'skipped_duplicate'), withCode: false },
  'ai-failed': { filter: (q) => q.eq('state', 'held').contains('hold_reasons', ['ai_failed']), withCode: false },
  repeats: { filter: (q) => q.eq('state', 'skipped_repeat'), withCode: false },
}

/** Exact count of one list (a head query: no rows travel). */
async function countList(admin: Row, key: ListKey): Promise<number> {
  const res = await LIST_FILTER[key].filter(admin.from('uir_mcdo_sends').select('uir_id', { count: 'exact', head: true }))
  if (res.error) fail('list count', res.error)
  return Number(res.count) || 0
}

/** McDo's answer to an attempt, in plain words (the Uncertain list's "McDo's reply" column). Every row here is one we could NOT prove
 *  was refused (a proven refusal is Failed), and a missing status is a timeout, a dropped connection or a crash: the words stay neutral. */
function replyText(status: number | null, outcome: string | null): string {
  if (status === null || status === undefined) return 'No reply'
  if (status === 503) return 'Busy (503)'
  if (status === 429) return 'Too many requests (429)'
  if (status >= 500) return `Server error (${status})`
  if (status >= 400) return `Unclear answer (${status})`
  return outcome === 'uncertain' ? `Unclear answer (${status})` : `Answered (${status})`
}

/** One page of a list (`offset`/`limit` -> `.range()`), oldest incident first. The order ends in the primary key so a page
 *  boundary never repeats or drops a row (h17). Report ref and colour/type come from the facts query; the store is the one the sender
 *  uses (`createLoader().uirFacts`: linked by detachment, a roving post's pick), since guard_uirs.store_id is empty on live rows. */
async function loadList(admin: Row, key: ListKey, { offset, limit }: { offset: number; limit: number }): Promise<ListRow[]> {
  const { filter, withCode } = LIST_FILTER[key]
  const rows = await filter(admin.from('uir_mcdo_sends').select('uir_id, incident_day, filed_at, last_error_code'))
    .order('incident_day', { ascending: true })
    .order('filed_at', { ascending: true })
    .order('uir_id', { ascending: true })
    .range(offset, offset + limit - 1)
  if (rows.error) fail('list rows', rows.error)
  const sends = (rows.data ?? []) as Row[]
  const ids = sends.map((s) => s.uir_id as string)
  const facts = new Map<string, Row>()
  const storeNames = new Map<string, string | null>()
  const lastAttempt = new Map<string, Row>()
  if (ids.length > 0) {
    let uirs: Row[]
    let attempts: Row[] = []
    let sendFacts: Awaited<ReturnType<ReturnType<typeof createLoader>['uirFacts']>>
    try {
      ;[uirs, sendFacts, attempts] = await Promise.all([
        selectAllInChunks<Row>(ids, (chunk) => admin.from('guard_uirs').select('id, uir_ref, risk_category, incident_type').in('id', chunk)),
        createLoader(admin).uirFacts(ids),
        // Uncertain list only: the latest REAL attempt (never a test send) per report, one query for the page (its payload snapshot
        // holds the store name that was actually posted).
        key === 'uncertain'
          ? selectAllInChunks<Row>(ids, (chunk) => admin.from('uir_mcdo_attempts').select('id, uir_id, outcome, http_status, started_at, payload').eq('target', 'mcdo').in('uir_id', chunk))
          : Promise.resolve([] as Row[]),
      ])
    } catch (e) {
      fail('list facts', e as { code?: string })
    }
    for (const f of uirs) facts.set(f.id, f)
    for (const [id, f] of sendFacts) storeNames.set(id, str(f.store?.storeName))
    for (const a of attempts) {
      const seen = lastAttempt.get(a.uir_id)
      if (!seen || String(a.started_at) > String(seen.started_at) || (String(a.started_at) === String(seen.started_at) && String(a.id) > String(seen.id))) lastAttempt.set(a.uir_id, a)
    }
  }
  return sends.map((s): ListRow => {
    const f = facts.get(s.uir_id)
    const a = lastAttempt.get(s.uir_id)
    // Uncertain list: the store the report was actually sent for (its latest attempt's snapshot, keyed by the question TITLE the sender
    // used, which always normalizes to the canonical one). An attempt whose snapshot lacks it shows no store; the current mapping
    // (which may have been remapped since) is only for a report with no attempt.
    const snapshot = a ? (a.payload as Row | null) ?? {} : null
    const postedKey = snapshot ? Object.keys(snapshot).find((k) => normalizeText(k) === normalizeText(QUESTION_TITLES.storeName)) : undefined
    const posted = snapshot ? (postedKey !== undefined ? str(snapshot[postedKey]) : null) : undefined
    return {
      uirId: s.uir_id,
      uirRef: str(f?.uir_ref),
      storeName: posted !== undefined ? posted : (storeNames.get(s.uir_id) ?? null),
      incidentDay: String(s.incident_day),
      filedAt: String(s.filed_at),
      colour: str(f?.risk_category),
      ourType: str(f?.incident_type),
      code: withCode ? str(s.last_error_code) : null,
      sentAt: a ? str(a.started_at) : null,
      reply: key === 'uncertain' && a ? replyText(a.http_status ?? null, str(a.outcome)) : null,
      attemptId: a ? str(a.id) : null,
    }
  })
}

const isListKey = (v: unknown): v is ListKey => (LIST_KEYS as readonly string[]).includes(v as string)

/** The five counts, the selected list (the URL's, else the first one with something in it, else Failed) and one page of it. */
export async function loadAttention(admin: Row, params: { list?: string; page?: number; size?: unknown }): Promise<AttentionView> {
  const found = await Promise.all(LIST_KEYS.map((k) => countList(admin, k)))
  const counts = Object.fromEntries(LIST_KEYS.map((k, i) => [k, found[i]])) as Record<ListKey, number>
  const selected: ListKey = isListKey(params.list) ? params.list : (LIST_KEYS.find((k) => counts[k] > 0) ?? 'failed')
  const total = counts[selected]
  const pageSize = parseListPageSize(params.size)
  const page = Math.min(Math.max(params.page ?? 1, 1), Math.max(1, Math.ceil(total / pageSize)))
  const rows = total === 0 ? [] : await loadList(admin, selected, { offset: (page - 1) * pageSize, limit: pageSize })
  return { counts, selected, page, pageSize, total, rows }
}

function latestImportView(r: Row | undefined, loose: LoosePreviewView | null): ImportView | null {
  const summary = r ? readImportSummary(r.summary) : null
  if (!r || !summary) return null
  return { id: String(r.id), filename: String(r.filename ?? ''), confirmed: r.status === 'confirmed', finishedAt: str(r.finished_at), summary, loose }
}

/** The tab-bar badges, the same on every tab: Held counts every lane (the Progress figures cover the backlog lane only), Needs
 *  attention is failed + uncertain + AI tidy-up failed, Franchise is the franchise reports the viewer's session can see (never in Held).
 *  Head counts: no rows travel. Franchise reads through the SESSION client like the list and the export, so the badge and the list share
 *  one scope; the others keep the service-role client they always had. */
export async function loadTabCounts(): Promise<McdoTabCounts> {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const admin = createAdminClient() as any
  const [held, failed, uncertain, aiFailed, franchise] = await Promise.all([
    admin.from('uir_mcdo_sends').select('uir_id', { count: 'exact', head: true }).eq('state', 'held'),
    countList(admin, 'failed'),
    countList(admin, 'uncertain'),
    countList(admin, 'ai-failed'),
    createClient().then(countFranchise),
  ])
  if (held.error) fail('held count', held.error)
  return { held: Number(held.count) || 0, attention: failed + uncertain + aiFailed, franchise }
}

/** Overview tab: lane chips, the progress figures (banners, AI budget, today) and the attention lists. */
export async function loadOverviewPage(args: { canEdit: boolean; list?: string; page?: number; size?: unknown }): Promise<OverviewData> {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const admin = createAdminClient() as any
  const [progress, settingsRes, attention] = await Promise.all([
    loadMcdoProgress(),
    admin.from('mcdo_form_settings').select('new_enabled, backlog_enabled, backlog_paused').eq('id', true).maybeSingle(),
    loadAttention(admin, { list: args.list, page: args.page, size: args.size }),
  ])
  if (settingsRes.error || !settingsRes.data) fail('settings', settingsRes.error)
  return {
    progress,
    newEnabled: bool(settingsRes.data.new_enabled),
    backlogEnabled: bool(settingsRes.data.backlog_enabled),
    backlogPaused: bool(settingsRes.data.backlog_paused),
    attention,
    canEdit: args.canEdit,
  }
}

/** How many earlier imports with undoable likely-duplicate links are listed (newest first). Imports are weekly, so 10 reaches back about ten weeks
 *  when each has links; older ones are rarely worth undoing. */
const EARLIER_IMPORTS_SHOWN = 10

/** Every finished or confirmed import, newest first (weekly, so a short list; paged past the 1,000-row cap). */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
async function loadFinishedImports(admin: any): Promise<Row[]> {
  try {
    return await fetchAllRows<Row>(
      () => admin.from('mcdo_form_imports').select('id, filename, status, finished_at, summary').in('status', ['finished', 'confirmed']).order('created_at', { ascending: false }).order('id', { ascending: false }),
      1000,
      { tiebreak: null }, // already ordered by a unique (created_at, id)
    )
  } catch (e) {
    return fail('imports', e as { code?: string })
  }
}

/**
 * The newest `EARLIER_IMPORTS_SHOWN` earlier imports that still have likely-duplicate links, with their counts. The links are checked BEFORE the
 * display limit applies: a batch with links is listed even when newer imports have none.
 *
 * ONE paged read of every live loose link (what `countLooseLinks` counts per import), grouped by import here: the request count follows the
 * number of live loose links (one more request per 1,000), no longer the number of earlier imports. Links are normally undone or resolved, so the
 * set is small; never an `.in('import_id', …)` over the history (URL-length cap).
 */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
async function loadEarlierLooseImports(admin: any, earlier: Row[]): Promise<EarlierLooseImport[]> {
  if (earlier.length === 0) return []
  let links: Array<{ import_id: string }>
  try {
    links = await fetchAllRows<{ import_id: string }>(
      () => admin.from('mcdo_form_import_rows').select('id, import_id').eq('link_kind', 'duplicate_loose').not('linked_uir_id', 'is', null),
      1000,
      { tiebreak: 'id' },
    )
  } catch (e) {
    return fail('loose links', e as { code?: string })
  }
  const perImport = new Map<string, number>()
  for (const l of links) perImport.set(String(l.import_id), (perImport.get(String(l.import_id)) ?? 0) + 1)
  const found: EarlierLooseImport[] = []
  for (const r of earlier) {
    const looseLinks = perImport.get(String(r.id)) ?? 0
    if (looseLinks > 0) found.push({ id: String(r.id), filename: String(r.filename ?? ''), finishedAt: str(r.finished_at), looseLinks })
    if (found.length >= EARLIER_IMPORTS_SHOWN) break
  }
  return found
}

/** Settings tab: everything an admin edits. Loads no lists and no alerts. */
export async function loadSettingsPage(args: { canEdit: boolean }): Promise<McdoSettingsData> {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const admin = createAdminClient() as any
  const nowMs = getRequestNow()

  const [progress, settingsRes, targetsRes, mappingsRes, importRows, mappingStateRes] = await Promise.all([
    loadMcdoProgress(),
    admin.from('mcdo_form_settings').select('*').eq('id', true).maybeSingle(),
    admin.from('mcdo_form_targets').select('target, form_url, definition, definition_hash, approved_hash, checked_at'),
    admin.from('mcdo_type_mappings').select('id, our_colour, our_type, mcdo_type, ongoing, send_case_closed, active').order('our_colour').order('our_type').order('id'),
    loadFinishedImports(admin),
    // the mapping version lives in its own row since the McDo lock-order migration (the old mcdo_form_settings.mapping_version column was dropped, #2248)
    admin.from('mcdo_mapping_state').select('mapping_version').eq('id', true).maybeSingle(),
  ])
  if (settingsRes.error || !settingsRes.data) fail('settings', settingsRes.error)
  if (mappingStateRes.error || !mappingStateRes.data) fail('mapping state', mappingStateRes.error)
  if (targetsRes.error) fail('targets', targetsRes.error)
  if (mappingsRes.error) fail('mappings', mappingsRes.error)

  const latestRow = importRows[0]
  const earlierRows = importRows.slice(1).filter((r) => readImportSummary(r.summary))
  const [loose, earlierLooseImports] = await Promise.all([
    latestRow && readImportSummary(latestRow.summary) ? readLoosePreview(String(latestRow.id), { client: admin }) : null,
    loadEarlierLooseImports(admin, earlierRows),
  ])
  const settings = settingsView({ ...settingsRes.data, mapping_version: mappingStateRes.data.mapping_version })
  const targets = (targetsRes.data ?? []) as Row[]
  const mcdoRow = targets.find((t) => t.target === 'mcdo')
  const mcdo = targetView('mcdo', mcdoRow)
  const test = targetView('test', targets.find((t) => t.target === 'test'))

  return {
    progress,
    settings,
    mcdo,
    test,
    mappings: ((mappingsRes.data ?? []) as Row[]).map((m): MappingView => ({
      id: Number(m.id), ourColour: m.our_colour, ourType: String(m.our_type), mcdoType: m.mcdo_type ?? null, ongoing: bool(m.ongoing), caseClosed: bool(m.send_case_closed), active: bool(m.active),
    })),
    typeChoices: typeChoicesOf((mcdoRow?.definition ?? null) as FormDefinition | null),
    latestImport: latestImportView(latestRow, loose),
    earlierLooseImports,
    blocks: blockReasons({
      settings,
      production: progress.production,
      formChanged: mcdo.changed,
      nowMs,
      backlogDayNumber: progress.pace.dayNumber,
      backlogSentToday: progress.pace.sentToday,
      backlogDailyLimit: progress.pace.dailyLimit,
      newSentToday: progress.newLane.sentTodayAll,
      newCapDay: settings.pace.newCapDay,
    }),
    canEdit: args.canEdit,
  }
}

/** Alerts tab: one server-paged slice of the alert history, newest first, with the exact total. */
export async function loadAlertsPage(args: { page?: number }): Promise<AlertsData> {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const admin = createAdminClient() as any
  const query = (offset: number) => admin.from('admin_notifications').select('id, type, title, created_at', { count: 'exact' }).like('type', 'mcdo_form.%')
    // created_at alone can tie (a burst of alerts): the id makes the order total (h17)
    .order('created_at', { ascending: false }).order('id', { ascending: false }).range(offset, offset + ALERT_PAGE_SIZE - 1)
  const requested = Math.max(args.page ?? 1, 1)
  let fetched = requested
  let res = await query((requested - 1) * ALERT_PAGE_SIZE)
  // PostgREST answers an offset beyond the exact count with 416 / PGRST103 (no rows, no count), not an empty page. Page 1 is
  // always satisfiable, so read it for the exact total and let the clamp below serve the last page.
  if (res.error?.code === 'PGRST103') {
    fetched = 1
    res = await query(0)
  }
  if (res.error) fail('alerts', res.error)
  const total = Number(res.count) || 0
  const lastPage = Math.max(1, Math.ceil(total / ALERT_PAGE_SIZE))
  // a bookmarked page past the end (alerts are never deleted, but the filter changes): show the last page instead of an empty one
  const page = Math.min(requested, lastPage)
  if (page !== fetched) {
    res = await query((page - 1) * ALERT_PAGE_SIZE)
    if (res.error) fail('alerts', res.error)
  }
  return {
    alerts: ((res.data ?? []) as Row[]).map((a): AlertRow => ({
      id: String(a.id),
      kind: KIND_LABELS[String(a.type).replace(/^mcdo_form\./, '')] ?? 'McDo sending',
      title: String(a.title ?? ''),
      createdAt: String(a.created_at),
    })),
    page,
    pageSize: ALERT_PAGE_SIZE,
    total,
  }
}
