// lib/mcdo-form/__tests__/ai-presend.local.test.ts
//
// McDo AI pre-send against the REAL database objects (plan Task 8): runAiPresend -> ai_grammar_apply_system ->
// guard_uirs_mcdo_send_sync trigger -> mcdo_transition, with ONLY the model call stubbed (no network, no API key).
// Everything else is real: the review reservation RPC, the check storage, the apply RPC, record_narrative_history.
//
// Gated like the other `.local.test.ts` files (this repo's convention for tests that need a database): vitest's node
// project globs **/*.test.ts, so the file is skipped unless the URL is the DEDICATED pipeline stack (port 57301,
// project eaglewatch-pipeline) — never the shared e2e-ci stack and never whatever .env.local points at. Run:
//   eval "$(node scripts/pipeline/supabase-local.mjs env --project eaglewatch | sed 's/^/export /')"
//   npx vitest run lib/mcdo-form/__tests__/ai-presend.local.test.ts
// (the stack must have the McDo tables: `node scripts/verify.mjs --only db,db-grants` replays them.)
//
// Cleanup: the McDo tables forbid deleting a UIR that has send rows (ON DELETE RESTRICT, no session delete grant), so the
// synthetic UIRs are soft-deleted (which makes their send rows `not_eligible`) and the singleton settings row is restored.
// The synthetic client / detachment / user / employee have fixed ids and are reused by the next run.
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import { createAdminClient } from '@/lib/supabase/admin'

const stub = vi.hoisted(() => ({
  /** Runs inside the stubbed model call, before it answers (the stale case edits the UIR here). */
  beforeAnswer: null as null | (() => Promise<void>),
  calls: 0,
}))

vi.mock('@/lib/ai-grammar/claude', async (orig) => ({
  ...(await orig<typeof import('@/lib/ai-grammar/claude')>()),
  callGrammarModel: vi.fn(async (_kind: string, model: string, input: Record<string, string>) => {
    stub.calls++
    if (stub.beforeAnswer) await stub.beforeAnswer()
    return {
      ok: true as const,
      model,
      latencyMs: 5,
      usage: { input: 10, output: 10, cacheWrite: 0, cacheRead: 0 },
      // what_text gets a plain grammar fix (no numbers or names change, so no fact drift); other fields come back unchanged.
      fields: Object.fromEntries(
        Object.entries(input).map(([field, text]) => [
          field,
          { text: field === 'what_text' ? 'The guard was seen sleeping at the post.' : text, categories: field === 'what_text' ? ['grammar'] : [] },
        ]),
      ),
    }
  }),
}))
vi.mock('@/lib/ai-grammar/settings', async (orig) => ({
  ...(await orig<typeof import('@/lib/ai-grammar/settings')>()),
  getGrammarModes: vi.fn(async () => ({ uir_review: 'on' })),
}))

import { applyFingerprint, runAiPresend } from '../ai-presend'

const PIPELINE_STACK = /^https?:\/\/(127\.0\.0\.1|localhost):57301\b/.test(process.env.NEXT_PUBLIC_SUPABASE_URL ?? '')

const CLIENT_ID = '3c1f0000-0000-4000-8000-00000000a001'
const EMPLOYEE_ID = '3c1f0000-0000-4000-8000-00000000a002'
const DETACHMENT_ID = '3c1f0000-0000-4000-8000-00000000a004'
const ACTOR = '3c1f0000-0000-4000-8000-00000000a003'

/* eslint-disable @typescript-eslint/no-explicit-any */
const admin = (PIPELINE_STACK ? createAdminClient() : null) as any

const must = <T>(r: { data: T; error: { message: string } | null }, what: string): T => {
  if (r.error) throw new Error(`${what}: ${r.error.message}`)
  return r.data
}

type SettingsSnapshot = Record<string, unknown>
let before: SettingsSnapshot = {}
const created: string[] = []
const KEEP = ['mcdo_client_id', 'new_enabled', 'new_enabled_at', 'new_enabled_by', 'backlog_enabled', 'ai_paused_at', 'ai_paused_reason'] as const

/** A fresh approved McDo UIR whose send row is `awaiting_ai` with a known op id. */
async function awaitingUir(): Promise<{ uirId: string; opId: string }> {
  const opId = crypto.randomUUID()
  const row = must(
    await admin
      .from('guard_uirs')
      .insert({
        guard_id: EMPLOYEE_ID, submitted_by: ACTOR, detachment_id: DETACHMENT_ID, review_status: 'approved', approved_at: new Date().toISOString(),
        incident_date: new Date().toISOString(), what_text: 'guard seen sleeping at the post', how_text: 'plate was seen leaving the area',
      })
      .select('id')
      .single(),
    'insert uir',
  ) as { id: string }
  created.push(row.id)
  const moved = must(
    await admin.rpc('mcdo_transition', {
      p_uir: row.id, p_expected_state: ['received'], p_expected_input_rev: null, p_to: 'awaiting_ai',
      p_patch: { ai_tidy: 'pending', ai_op_id: opId }, p_actor: null, p_source: 'ai', p_reason: 'it_setup',
    }),
    'move to awaiting_ai',
  )
  expect(moved).toBe(true)
  return { uirId: row.id, opId }
}

const sendRow = async (uirId: string) =>
  must(await admin.from('uir_mcdo_sends').select('state, input_rev, prepared_input_rev, ai_tidy, ai_op_id, lane').eq('uir_id', uirId).single(), 'send row') as {
    state: string; input_rev: number; prepared_input_rev: number | null; ai_tidy: string | null; ai_op_id: string | null; lane: string
  }
const historyRows = async (uirId: string) =>
  must(await admin.from('report_text_history').select('field, source, actor, op_id, new_text, check_id').eq('kind', 'uir').eq('report_id', uirId), 'history') as Array<{
    field: string; source: string; actor: string; op_id: string; new_text: string; check_id: string
  }>
const runRows = async (uirId: string) => must(await admin.from('ai_grammar_runs').select('id, outcome').eq('kind', 'uir').eq('report_id', uirId), 'runs') as Array<{ id: string; outcome: string }>
const narrativeRev = async (uirId: string) => Number((must(await admin.from('guard_uirs').select('narrative_rev').eq('id', uirId).single(), 'rev') as { narrative_rev: number }).narrative_rev)

describe.skipIf(!PIPELINE_STACK)('AI pre-send through the REAL apply RPC and send-sync trigger (pipeline stack only)', () => {
  beforeAll(async () => {
    process.env.ANTHROPIC_API_KEY ||= 'unused-model-call-is-stubbed'
    delete process.env.ANTHROPIC_API_KEY_2
    delete process.env.ANTHROPIC_API_KEY_UIR

    must(await admin.from('clients').upsert({ id: CLIENT_ID, name: 'IT McDo presend (synthetic)' }), 'client')
    must(await admin.from('detachments').upsert({ id: DETACHMENT_ID, name: 'IT McDo presend (synthetic)', area: 'NCR', city: 'Manila', client_id: CLIENT_ID }), 'detachment')
    const user = await admin.auth.admin.createUser({ id: ACTOR, email: 'mcdo-presend-it@example.invalid', email_confirm: true, password: crypto.randomUUID() })
    if (user.error && !/already|exists|registered/i.test(user.error.message)) throw new Error(`user: ${user.error.message}`)
    must(await admin.from('employees').upsert({ id: EMPLOYEE_ID, employee_type: 'guard', first_name: 'It', last_name: 'Presend', full_name: 'It Presend' }), 'employee')

    before = must(await admin.from('mcdo_form_settings').select(KEEP.join(',')).single(), 'settings') as SettingsSnapshot
    must(
      await admin.from('mcdo_form_settings').update({
        mcdo_client_id: CLIENT_ID, new_enabled: true, new_enabled_at: '2020-01-01T00:00:00Z', new_enabled_by: ACTOR,
        backlog_enabled: false, ai_paused_at: null, ai_paused_reason: null,
      }).eq('id', true),
      'configure settings',
    )
  })

  afterAll(async () => {
    if (!admin) return
    for (const id of created) await admin.from('guard_uirs').update({ deleted_at: new Date().toISOString() }).eq('id', id)
    if (Object.keys(before).length) await admin.from('mcdo_form_settings').update(before).eq('id', true)
  })

  it('apply + queue happen in one transaction: queued, input_rev +1 once, ONE model run, a history row for the actor; a retry with the same op id is a no-op', async () => {
    const { uirId, opId } = await awaitingUir()
    const start = await sendRow(uirId)
    expect(start).toMatchObject({ state: 'awaiting_ai', ai_op_id: opId, lane: 'new' })
    const rev0 = await narrativeRev(uirId)
    stub.beforeAnswer = null
    stub.calls = 0

    const report = await runAiPresend({ uirIds: [uirId], maxCalls: 5, deadline: Date.now() + 5 * 60_000 })
    expect(report).toMatchObject({ considered: 1, calls: 1, applied: 1, stale: 0, errors: 0, paused: null, stoppedBy: null })
    expect(stub.calls).toBe(1)

    const after = await sendRow(uirId)
    expect(after.state).toBe('queued')
    expect(after.ai_tidy).toBe('applied')
    expect(after.input_rev).toBe(start.input_rev + 1)             // bumped exactly once, by the trigger's AI exception
    expect(after.prepared_input_rev).toBe(after.input_rev)
    expect(await narrativeRev(uirId)).toBe(rev0 + 1)

    const runs = await runRows(uirId)
    expect(runs).toHaveLength(1)                                   // exactly one model run for the whole tidy-up
    const history = await historyRows(uirId)
    expect(history).toHaveLength(1)
    expect(history[0]).toMatchObject({ field: 'what_text', source: 'ai_approved', actor: ACTOR, op_id: opId, new_text: 'The guard was seen sleeping at the post.' })

    // The same op id again, through the real RPC: the stored result, no second write.
    const check = must(await admin.from('ai_grammar_checks').select('id').eq('kind', 'uir').eq('report_id', uirId).eq('field', 'what_text'), 'checks') as Array<{ id: string }>
    expect(check).toHaveLength(1)
    const items = [{ check_id: check[0].id, final_text: 'The guard was seen sleeping at the post.' }]
    const retry = await admin.rpc('ai_grammar_apply_system', {
      p_report_id: uirId, p_op_id: opId, p_actor: ACTOR, p_expected_rev: rev0, p_items: items, p_fingerprint: applyFingerprint(uirId, ACTOR, rev0, items),
    })
    expect(retry.error).toBeNull()
    expect(retry.data).toHaveLength(1)
    expect(retry.data[0].new_rev).toBe(rev0 + 1)

    expect(await historyRows(uirId)).toHaveLength(1)
    expect(await runRows(uirId)).toHaveLength(1)
    expect(await sendRow(uirId)).toEqual(after)
    expect(await narrativeRev(uirId)).toBe(rev0 + 1)

    // And a second pre-send pass finds nothing waiting for this UIR: no new model call.
    const again = await runAiPresend({ uirIds: [uirId], maxCalls: 5, deadline: Date.now() + 5 * 60_000 })
    expect(again).toMatchObject({ considered: 0, calls: 0, applied: 0 })
    expect(stub.calls).toBe(1)
  })

  it('stale: the UIR is edited back to `received` between the model call and the apply -> empty RPC result, row untouched, no pause', async () => {
    const { uirId } = await awaitingUir()
    stub.calls = 0
    let editedRev: { state: string; input_rev: number } | null = null
    stub.beforeAnswer = async () => {
      // A real edit of a sent field: the trigger moves the row back to `received`, bumps input_rev and clears the op id.
      must(await admin.from('guard_uirs').update({ where_text: 'at the main gate, edited by the guard' }).eq('id', uirId), 'edit')
      editedRev = await sendRow(uirId)
    }
    try {
      const report = await runAiPresend({ uirIds: [uirId], maxCalls: 5, deadline: Date.now() + 5 * 60_000 })
      expect(stub.calls).toBe(1)
      expect(report).toMatchObject({ considered: 1, calls: 1, applied: 0, stale: 1, errors: 0, paused: null, stoppedBy: null })
    } finally {
      stub.beforeAnswer = null
    }

    expect(editedRev).toMatchObject({ state: 'received' })
    const after = await sendRow(uirId)
    expect(after.state).toBe('received')                           // not queued by the dropped apply
    expect(after.input_rev).toBe(editedRev!.input_rev)             // the apply did not bump it again
    expect(after.ai_tidy).toBeNull()
    expect((await historyRows(uirId)).filter((h) => h.source !== 'manual')).toEqual([])  // the dropped apply wrote no AI history row (only the guard's own edit is there)
    const settings = must(await admin.from('mcdo_form_settings').select('ai_paused_at, ai_paused_reason').single(), 'settings') as { ai_paused_at: string | null; ai_paused_reason: string | null }
    expect(settings.ai_paused_at).toBeNull()                       // a stale row is not an outage
  })
})
