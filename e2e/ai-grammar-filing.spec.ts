// e2e/ai-grammar-filing.spec.ts
// PR 3b: the filing step on a FormData surface (McDonald's inspection edit) and a typed-parameter surface
// (IAS edit). Routes are stubbed (no key, no paid call); the saves and the recorder are REAL. Seeds use fixed
// ids under the free e2e0b3b prefix and are removed afterwards. Default admin (super admin) storage state.
import { test, expect, type Page, type Route } from './fixtures/test'
import { createClient } from '@supabase/supabase-js'
import { createHash } from 'node:crypto'
import { persistedForm } from '@/lib/ai-grammar/filing-normalise'

const ADMIN_USER_ID = process.env.E2E_TEST_ADMIN_USER_ID!
const EMPLOYEE_ID = process.env.E2E_TEST_GUARD_ID!          // any employees row satisfies sa_id / guard_id FKs
const INSPECTION_ID = 'e2e0b3b0-0000-4000-8000-000000000001'
const IAS_ID = 'e2e0b3b0-0000-4000-8000-000000000002'
const STUB_MODEL = 'e2e-0b3b-stub'
const DAR_DET_ID = 'e2e0b3b0-0000-4000-8000-0000000000d1'
const INSP_STORE_ID = 'e2e0b3b0-0000-4000-8000-0000000000d2'   // seeded only when the McDonalds client has no single_post store
// Tomorrow (PHT): never past the submit deadline, so no late-reason dialog sits between Submit and the step.
const DAR_DATE = new Date(Date.now() + 32 * 3_600_000).toISOString().slice(0, 10)
const PNG_1X1 = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg=='
let STORE_ID: string
let GUARD: { id: string; full_name: string }
const sha = (t: string) => createHash('sha256').update(t, 'utf8').digest('hex')

function admin() {
  return createClient(process.env.NEXT_PUBLIC_SUPABASE_URL!, process.env.SUPABASE_SERVICE_ROLE_KEY!, { auth: { persistSession: false, autoRefreshToken: false } })
}

/** Stub /filing-kinds and /filing. `suggest` maps a sent segment's field to the suggestion; for each request an owned
 *  run + check is seeded for the request's token so the recorder can derive the choice. */
async function stubFiling(page: Page, kind: 'inspection' | 'ias', suggest: Record<string, string>, calls: { n: number; token?: string }) {
  await page.route('**/api/ai-grammar/filing-kinds', (route) => route.fulfill({ json: { kinds: [kind] } }))
  await page.route('**/api/ai-grammar/filing', async (route: Route) => {
    calls.n += 1
    calls.token = (route.request().postDataJSON() as { filingToken: string }).filingToken
    const body = route.request().postDataJSON() as { filingToken: string; segments: { field: string; text: string }[] }
    const sb = admin()
    const { data: run, error: runErr } = await sb.from('ai_grammar_runs').insert({
      kind, model: STUB_MODEL, field_count: body.segments.length, outcome: 'ok', requested_by: ADMIN_USER_ID, stage: 'filing', filing_token: body.filingToken,
    }).select('id').single()
    if (runErr) throw new Error(`run seed failed: ${runErr.message}`)
    const items = []
    for (const seg of body.segments) {
      if (!suggest[seg.field]) continue
      // The real route stores the suggestion in the PERSISTED form of its field (filing.ts) — CRLF line breaks on a FormData field.
      const suggested = persistedForm(seg.field, suggest[seg.field]) ?? suggest[seg.field]
      const { data: ids, error } = await sb.rpc('ai_grammar_insert_checks', { p_rows: [{
        kind, stage: 'filing', report_id: null, report_ref: null, filing_token: body.filingToken, field: seg.field, row_key: null,
        source_hash: sha(seg.text), original_text: seg.text, suggested_text: suggested, drift_flags: [], categories: ['grammar'], run_id: run!.id,
      }] })
      if (error) throw new Error(`check seed failed: ${error.message}`)
      items.push({ checkId: (ids as string[])[0], field: seg.field, original: seg.text, suggested, categories: ['grammar'], drift: [] })
    }
    await route.fulfill({ json: { status: 'ready', items } })
  })
}

/** The decisions the REAL recorder stored for the token the stubbed check was asked about. The recorder runs after the save has
 *  committed, so callers poll this rather than read it once. */
async function decisionsFor(token: string | undefined) {
  if (!token) return []
  const { data } = await admin().from('ai_grammar_filing_decisions').select('choice, final_text, history_written').eq('filing_token', token)
  return data ?? []
}
/** supabase-js resolves errors instead of throwing: surface a failed delete (a leftover row would poison the next run). */
function warn(what: string, error: { message: string } | null) { if (error) console.warn(`[ai-grammar-filing cleanup] ${what}: ${error.message}`) }
async function cleanup() {
  const sb = admin()
  // The photo test uploads a real object: remove whatever the inspection row points at (public URL or storage path).
  const { data: insp, error: inspErr } = await sb.from('sa_inspections_sp').select('photo_url').eq('id', INSPECTION_ID).maybeSingle()
  warn('read inspection photo_url', inspErr)
  const photoUrl = (insp as { photo_url: string | null } | null)?.photo_url
  if (photoUrl) {
    const objectPath = photoUrl.startsWith('http') ? decodeURIComponent(photoUrl.split('/photos/')[1] ?? '') : photoUrl
    if (objectPath) warn('remove photo object', (await sb.storage.from('photos').remove([objectPath])).error)
  }
  // Everything this spec seeds is keyed by the distinctive stub model name, never by a real one.
  const { data: runs, error: runsErr } = await sb.from('ai_grammar_runs').select('id, filing_token').eq('model', STUB_MODEL)
  warn('read runs', runsErr)
  const runIds = (runs ?? []).map((r) => r.id as string)
  const tokens = (runs ?? []).map((r) => r.filing_token as string).filter(Boolean)
  // A recorder write can land just after a failed test hands over to afterAll: also find tokens by the fixed report-id prefix.
  const { data: swept, error: sweptErr } = await sb.from('ai_grammar_filing_tokens').select('token').like('report_ref', '%e2e0b3b0-0000-4000-8000-%')
  warn('read tokens by report_ref', sweptErr)
  for (const t of swept ?? []) if (!tokens.includes(t.token as string)) tokens.push(t.token as string)
  if (runIds.length) {
    const { data: checks, error: checksErr } = await sb.from('ai_grammar_checks').select('id').in('run_id', runIds)
    warn('read checks', checksErr)
    const checkIds = (checks ?? []).map((c) => c.id as string)
    if (checkIds.length) warn('delete decisions by check', (await sb.from('ai_grammar_filing_decisions').delete().in('check_id', checkIds)).error)
    if (checkIds.length) warn('delete checks', (await sb.from('ai_grammar_checks').delete().in('id', checkIds)).error)
  }
  // FK-safe order: decisions of those tokens (late-landing ones included) BEFORE the tokens themselves, then the runs.
  if (tokens.length) {
    warn('delete decisions by token', (await sb.from('ai_grammar_filing_decisions').delete().in('filing_token', tokens)).error)
    warn('delete tokens', (await sb.from('ai_grammar_filing_tokens').delete().in('token', tokens)).error)
  }
  if (runIds.length) warn('delete runs', (await sb.from('ai_grammar_runs').delete().in('id', runIds)).error)
  warn('delete inspection', (await sb.from('sa_inspections_sp').delete().eq('id', INSPECTION_ID)).error)
  warn('delete ias', (await sb.from('ias_records').delete().eq('id', IAS_ID)).error)
  warn('delete inspection store', (await sb.from('detachments').delete().eq('id', INSP_STORE_ID)).error)   // after the inspection that points at it
  warn('delete handover notes', (await sb.from('dar_handover_notes').delete().eq('detachment_id', DAR_DET_ID)).error)
  warn('delete dar entries', (await sb.from('dar_entries').delete().eq('detachment_id', DAR_DET_ID)).error)
  // posts go with the detachment delete below (cascade): a site with DAR on keeps an active post
  warn('delete idof', (await sb.from('idof_entries').delete().eq('detachment_id', DAR_DET_ID)).error)
  warn('delete detachment', (await sb.from('detachments').delete().eq('id', DAR_DET_ID)).error)
}

/** One DAR-enabled detachment with one permanent DS post (IDOF authorises it) and a DRAFT unmanned entry. Shapes copied from
 *  e2e/post-proposals/fixtures.ts; if an insert reports a NOT NULL/CHECK error, add that column — do not weaken the page. */
async function seedDar() {
  const sb = admin()
  const ins = async (table: string, row: Record<string, unknown>) => { const { data, error } = await sb.from(table).insert(row).select('id').maybeSingle(); if (error) throw new Error(`dar seed ${table}: ${error.message}`); return data }
  await ins('detachments', { id: DAR_DET_ID, name: 'E2E DAR 3b', area: 'NCR', city: 'Makati', status: 'operational', allows_consecutive_do: false, dar_submit_deadline_minutes: 120 })
  const dow = ['sun', 'mon', 'tue', 'wed', 'thu', 'fri', 'sat']
  await ins('idof_entries', { detachment_id: DAR_DET_ID, post_assignment: 'E2E 3b', request_type: 'increase', post_type: 'permanent', start_date: '2020-01-01', end_date: null, hours_per_day: 12, idof_type: 'email', shift: 'day', idof_number: 'E2E-3B-DAR', ...Object.fromEntries(dow.map((d) => [`${d}_count`, 0])), ...Object.fromEntries(dow.map((d) => [`${d}_ds_count`, 1])), ...Object.fromEntries(dow.map((d) => [`${d}_ns_count`, 0])) })
  const post = await ins('detachment_posts', { detachment_id: DAR_DET_ID, post_code: 'P1', post_name: 'Main Lobby', shift_filter: 'DS', days_active: ['monday', 'tuesday', 'wednesday', 'thursday', 'friday', 'saturday', 'sunday'], post_type: 'permanent', is_active: true })
  // after the post: a site with DAR on needs an active one
  const on = await sb.from('detachments').update({ is_dar_enabled: true }).eq('id', DAR_DET_ID)
  if (on.error) throw new Error(`dar seed switch-on: ${on.error.message}`)
  await ins('dar_entries', { detachment_id: DAR_DET_ID, post_id: post!.id, work_date: DAR_DATE, shift: 'DS', guard_id: null, status_code: 'present', draft_or_submitted: 'draft', unmanned_reason: 'walang pumasok' })
}

test.describe.serial('AI grammar filing step', () => {
  test.beforeAll(async () => {
    await cleanup()
    const sb = admin()
    // P3: valid picker options, no relaxed validation. The edit page lists single_post detachments (the McDonalds client's
    // when that client exists, else all) and non-placeholder active guards — seed the row with real members of both lists.
    const { data: mcdo } = await sb.from('clients').select('id').eq('name', 'McDonalds').maybeSingle()
    let detQuery = sb.from('detachments').select('id').eq('status', 'single_post').limit(1)
    if (mcdo?.id) detQuery = detQuery.eq('client_id', mcdo.id)
    const { data: dets } = await detQuery
    let storeId = dets?.[0]?.id as string | undefined
    // The head-SA fixtures (#1381) seed a McDonalds client whose stores are all 'operational', so the page's own list
    // (McDonalds single_post stores) is empty: give it one real member, owned and removed by this spec.
    if (!storeId && mcdo?.id) {
      const { error } = await sb.from('detachments').insert({ id: INSP_STORE_ID, name: 'E2E 3b McDo Store', area: 'NCR', city: 'Pasig', status: 'single_post', allows_consecutive_do: false, client_id: mcdo.id })
      if (error) throw new Error(`inspection store seed failed: ${error.message}`)
      storeId = INSP_STORE_ID
    }
    const { data: gs } = await sb.from('employees').select('id, full_name').eq('employee_type', 'guard').eq('is_placeholder', false).not('status', 'in', '(dismissed,resigned,backout)').limit(1)
    const guardRow = gs?.[0] as { id: string; full_name: string } | undefined
    if (!storeId || !guardRow) throw new Error('the local seed has no single_post detachment / active guard — add them to e2e/fixtures/seed-db.mjs; do NOT relax the form')
    STORE_ID = storeId; GUARD = guardRow
    await sb.storage.createBucket('photos', { public: true })     // idempotent: an "already exists" error is fine
    // Local schema (read 2026-10-07): sa_inspections_sp NOT NULL = id, submitted_by, review_status + boolean/jsonb defaults;
    // ias_records NOT NULL = id, guard_id, filed_by, filed_at (default). sa_id is nullable here.
    const insp = await sb.from('sa_inspections_sp').insert({
      id: INSPECTION_ID, submitted_by: ADMIN_USER_ID, store_id: STORE_ID, guard_id: GUARD.id, guard_name: GUARD.full_name,
      place_of_origin: 'HQ', travel_time_mins: 10, time_spent_mins: 30, start_time: '09:00', end_time: '09:30',
      bearing_rating: 4, uniform_appearance_rating: 4, alertness_rating: 4, politeness_rating: 4, cellphone_compliance_rating: 4,
      uir_rating: 4, critical_incident_rating: 4, attendance_rating: 4, logbook_rating: 4, uniform_hygiene_deviations: [],
      cctv_defective_count: 0, dvr_defective_count: 0, parking_slots_count: 0,
      rm_mic_concerns: 'wala po konsern', sa_recommendation: 'ok naman',
    })
    if (insp.error) throw new Error(`inspection seed failed: ${insp.error.message}`)
    const ias = await sb.from('ias_records').insert({
      id: IAS_ID, guard_id: EMPLOYEE_ID, filed_by: ADMIN_USER_ID, blotter_case_no: 'E2E-3B-0001',
      deviation: 'AWOL', incident_who: 'guard Reyes', incident_what: 'iniwan ang post', incident_where: 'lobby',
    })
    if (ias.error) throw new Error(`ias seed failed: ${ias.error.message}`)
  })
  test.afterAll(cleanup)

  test('FormData surface — inspection edit: a multi-line Use writes the suggestion, the recorder derives "use"; the photo input and form survive', async ({ page }) => {
    const calls: { n: number; token?: string } = { n: 0 }
    // Multi-line on purpose: the multipart save turns every LF into CRLF, and the recorder must still see Use (not "superseded").
    const SUGGESTED = 'The guard has no concerns.\nNothing else to report.'
    const SAVED = 'The guard has no concerns.\r\nNothing else to report.'
    await stubFiling(page, 'inspection', { rm_mic_concerns: SUGGESTED }, calls)
    // Every dispatch of the save action (its multipart body carries the form fields). Read from the wire, so it holds whatever the
    // storage service does with the photo afterwards.
    const saves: string[] = []
    page.on('request', (r) => {
      if (r.method() !== 'POST' || !r.headers()['next-action']) return
      const body = r.postDataBuffer()?.toString('latin1') ?? ''
      if (body.includes('rm_mic_concerns')) saves.push(body)
    })
    await page.goto(`/dashboard/reports/securityassistant/mcdonalds/inspection/${INSPECTION_ID}`)
    await page.getByRole('button', { name: /^edit$/i }).click()
    await page.locator('textarea[name="rm_mic_concerns"]').fill('line one\nline two')
    // a REAL photo through the form's own file input — it must survive the onSubmit conversion and the step
    await page.locator('input[name="photo"]').setInputFiles({ name: 'site.png', mimeType: 'image/png', buffer: Buffer.from(PNG_1X1, 'base64') })
    await page.getByRole('button', { name: /save changes/i }).click()
    await expect(page.getByRole('region', { name: /review your wording/i })).toBeVisible()
    await expect(page.locator('form', { has: page.locator('textarea[name="rm_mic_concerns"]') })).toBeHidden()            // hidden, not unmounted
    expect(saves).toHaveLength(0)                                                     // nothing is dispatched while the step is open
    await page.getByRole('button', { name: /use suggestion/i }).click()
    await page.getByRole('button', { name: /^continue$/i }).click()
    await expect.poll(async () => (await admin().from('sa_inspections_sp').select('rm_mic_concerns').eq('id', INSPECTION_ID).single()).data?.rm_mic_concerns, { timeout: 15_000 }).toBe(SAVED)
    const saved = (await admin().from('sa_inspections_sp').select('store_id, guard_id, guard_name, place_of_origin, time_spent_mins, bearing_rating, sa_recommendation, photo_url').eq('id', INSPECTION_ID).single()).data!
    expect(saved).toMatchObject({ store_id: STORE_ID, guard_id: GUARD.id, place_of_origin: 'HQ', time_spent_mins: 30, bearing_rating: 4, sa_recommendation: 'ok naman' })   // unrelated fields intact
    expect(saved.photo_url).toMatch(/site|photos/)                                    // the selected file was uploaded and linked
    expect(saves).toHaveLength(1)                                                     // ONE dispatch, after the decision…
    expect(saves[0]).toContain('filename="site.png"')                               // …carrying the chosen photo…
    expect(saves[0]).toContain(SAVED)                                              // …and the decided text (multipart: CRLF)
    expect(calls.n).toBe(1)
    await expect.poll(() => decisionsFor(calls.token)).toEqual([{ choice: 'use', final_text: SAVED, history_written: false }])
  })

  test('FormData surface — Back keeps the typed text and nothing is saved; Skip files "kept mine"', async ({ page }) => {
    const calls: { n: number; token?: string } = { n: 0 }
    await stubFiling(page, 'inspection', { sa_recommendation: 'No further action is required.' }, calls)
    await page.goto(`/dashboard/reports/securityassistant/mcdonalds/inspection/${INSPECTION_ID}`)
    await page.getByRole('button', { name: /^edit$/i }).click()
    await page.locator('textarea[name="sa_recommendation"]').fill('wala nang kailangan gawin pa')
    await page.getByRole('button', { name: /save changes/i }).click()
    await page.getByRole('button', { name: /back to my report/i }).click()
    await expect(page.locator('textarea[name="sa_recommendation"]')).toHaveValue('wala nang kailangan gawin pa')
    expect((await admin().from('sa_inspections_sp').select('sa_recommendation').eq('id', INSPECTION_ID).single()).data?.sa_recommendation).toBe('ok naman')
    await page.getByRole('button', { name: /save changes/i }).click()                 // same text again: re-shown, NO second check
    await page.getByRole('button', { name: /skip — keep my wording/i }).click()
    await expect.poll(async () => (await admin().from('sa_inspections_sp').select('sa_recommendation').eq('id', INSPECTION_ID).single()).data?.sa_recommendation).toBe('wala nang kailangan gawin pa')
    expect(calls.n).toBe(1)
    await expect.poll(() => decisionsFor(calls.token)).toEqual([{ choice: 'keep', final_text: 'wala nang kailangan gawin pa', history_written: false }])   // Skip = "kept mine", derived by the real recorder
  })

  test('auto-skip — a failing check route never blocks the save', async ({ page }) => {
    await page.route('**/api/ai-grammar/filing-kinds', (route) => route.fulfill({ json: { kinds: ['inspection'] } }))
    let hit = 0
    await page.route('**/api/ai-grammar/filing', (route) => { hit += 1; return route.fulfill({ status: 500, json: { status: 'error' } }) })
    await page.goto(`/dashboard/reports/securityassistant/mcdonalds/inspection/${INSPECTION_ID}`)
    await page.getByRole('button', { name: /^edit$/i }).click()
    await page.locator('textarea[name="rm_mic_concerns"]').fill('isa pang konsern na bago')
    await page.getByRole('button', { name: /save changes/i }).click()
    await expect.poll(async () => (await admin().from('sa_inspections_sp').select('rm_mic_concerns').eq('id', INSPECTION_ID).single()).data?.rm_mic_concerns).toBe('isa pang konsern na bago')
    expect(hit).toBe(1)                                                              // the failing check WAS requested: the skip is the auto-skip, not some other reason
    await expect(page.getByRole('region', { name: /review your wording/i })).toHaveCount(0)
  })

  test('typed-parameter surface — IAS edit: Use sends the suggestion and the grammar parameter; the recorder derives "use"', async ({ page }) => {
    const calls: { n: number; token?: string } = { n: 0 }
    await stubFiling(page, 'ias', { incident_what: 'He left the post without notice.' }, calls)
    await page.goto(`/dashboard/admin/human-resources/employees/${EMPLOYEE_ID}?tab=discipline-information`)
    await page.getByRole('button', { name: 'IAS actions' }).first().click()
    await page.getByRole('menuitem', { name: /edit incident/i }).click()
    await page.getByLabel(/^what/i).fill('iniwan ang post ng walang paalam')
    await page.getByLabel(/reason for edit/i).fill('e2e typo')
    await page.getByRole('button', { name: /save changes/i }).click()
    await page.getByRole('button', { name: /use suggestion/i }).click()
    await page.getByRole('button', { name: /^continue$/i }).click()
    await expect.poll(async () => (await admin().from('ias_records').select('incident_what').eq('id', IAS_ID).single()).data?.incident_what, { timeout: 15_000 }).toBe('He left the post without notice.')
    expect(calls.n).toBe(1)
    await expect.poll(() => decisionsFor(calls.token)).toEqual([{ choice: 'use', final_text: 'He left the post without notice.', history_written: false }])
  })

  // R1 — the structural queue guarantee can only be proven against the REAL Next action queue, not a mocked action.
  test('supervisor DAR: a STALLED grammar route never holds the submit — the submit is the only Server Action the page dispatches', async ({ page }) => {
    await seedDar()
    await page.route('**/api/ai-grammar/filing-kinds', (route) => route.fulfill({ json: { kinds: ['dar'] } }))
    let stalled = 0
    await page.route('**/api/ai-grammar/filing', () => { stalled += 1 })      // never fulfilled: the check request hangs until the client aborts it
    // The DAR Server Actions the page dispatches, in order. The submit carries the roster ('rows'); the handover autosave carries
    // 'notes' + 'shift' and no roster. Unrelated layout actions (sidebar badges) are not the DAR queue and are ignored.
    const actionRequests: string[] = []
    page.on('request', (r) => {
      if (r.method() !== 'POST' || !r.headers()['next-action']) return
      const body = r.postData() ?? ''
      if (body.includes('"rows"')) actionRequests.push('submit')
      else if (body.includes('"notes"') && body.includes('"shift"')) actionRequests.push('handover')
    })
    await page.goto(`/dashboard/supervisors-portal/daily-reports/${DAR_DATE}/dar?det=${DAR_DET_ID}`)
    const before = actionRequests.length
    await page.getByLabel(/day shift handover notes/i).fill('maayos ang shift sa umaga')
    await expect(page.getByLabel(/day shift handover notes/i)).toHaveValue('maayos ang shift sa umaga')   // arms the panel's 4 s debounce — it must be SUSPENDED, not dispatched
    // A programmatic click: a pointer click would first BLUR the textarea, and a blur saves the note at once (before the submit exists).
    // This is the other real path — the textarea still focused, its 4 s debounce armed — which the panel must suspend, not dispatch.
    const submitBtn = page.getByRole('button', { name: /submit dar/i })
    await expect(submitBtn).toBeEnabled()
    await submitBtn.evaluate((b) => (b as HTMLButtonElement).click())
    await expect.poll(() => stalled).toBe(1)                                   // the grammar route was asked and is stalled
    await page.waitForTimeout(6_000)                                           // well past the 4 s debounce, still inside the 15 s deadline
    expect(actionRequests.length).toBe(before)                                 // …and NOTHING else was queued meanwhile (no handover autosave either)
    await expect.poll(async () => (await admin().from('dar_entries').select('draft_or_submitted').eq('detachment_id', DAR_DET_ID).eq('work_date', DAR_DATE)).data?.[0]?.draft_or_submitted, { timeout: 25_000 }).toBe('submitted')
    // …and the suspended handover note is saved AFTER it (resume), not lost
    await expect.poll(async () => (await admin().from('dar_handover_notes').select('notes').eq('detachment_id', DAR_DET_ID).eq('work_date', DAR_DATE).eq('shift', 'DS')).data?.[0]?.notes, { timeout: 15_000 }).toBe('maayos ang shift sa umaga')
    expect(actionRequests.slice(before)).toEqual(['submit', 'handover'])       // the submit went first, as the only action until it resolved; the resumed save followed it
  })
})
