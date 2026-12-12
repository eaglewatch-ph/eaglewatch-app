// lib/ai-grammar/__tests__/record-filing.local.test.ts
//
// NOT mocked beyond the session check — proves recordFiling's call shape
// (parameter names/types, return columns) is accepted by the REAL
// ai_grammar_record_filing on the LOCAL stack. Gated like
// month-attribution.local.test.ts: skipped unless the URL is the local stack.
//   set -a; . e2e/fixtures/test-env.sh; set +a
//   npx vitest run lib/ai-grammar/__tests__/record-filing.local.test.ts
import { describe, it, expect, vi } from 'vitest'
import { createHash } from 'node:crypto'
import { createAdminClient } from '@/lib/supabase/admin'

const ACTOR = '5a5a5a5a-5a5a-455a-85a5-5a5a5a5a5a5a'
vi.mock('../active', () => ({ assertActiveAccount: async () => ({ ok: true, userId: ACTOR }) }))

// Only for the end-to-end F7 case below: checkFilingGrammar runs for real against the local DB
// (real token lookup, real ai_grammar_insert_checks, real item read). Everything that would spend money,
// need a session or alert is stubbed; `run.id` is a run row the test inserts itself.
const e2e = vi.hoisted(() => ({ runId: '' as string, modelText: '' as string }))
vi.mock('@/lib/reports/filing-gates', () => ({
  gateInspectionFiling: vi.fn(async () => ({ ok: true, userId: 'u1', employeeId: 'e1' })),
  gateCiFiling: vi.fn(), gateGuardUirFiling: vi.fn(), gateGuardUirResubmit: vi.fn(), gateIasSave: vi.fn(),
  gateIasIncidentEdit: vi.fn(), gateInspectionEdit: vi.fn(), gateDarAdmin: vi.fn(), gateDarSupervisor: vi.fn(),
}))
vi.mock('@/lib/rate-limit/wrap', () => ({ gate: vi.fn(async () => ({ allowed: true })), rateLimitError: vi.fn() }))
vi.mock('@/lib/admin-rbac/access', () => ({ getAdminAccess: vi.fn(async () => ({ isSuperAdmin: false })) }))
vi.mock('@/lib/dtr-scope', () => ({ isPeriodClosed: vi.fn(async () => false) }))
vi.mock('@/lib/supabase/server', () => ({ createClient: vi.fn() }))
vi.mock('../settings', () => ({
  getGrammarModes: vi.fn(async () => ({ inspection_filing: 'on' })),
  grammarConfigured: vi.fn(() => true),
  getBudgetState: vi.fn(async () => ({ capUsd: 50, spendUsd: 0, filingPaused: false, reviewPaused: false, unavailable: false })),
}))
vi.mock('../budget', () => ({ reserveRuns: vi.fn(async () => ({ status: 'reserved', runIds: [e2e.runId] })) }))
vi.mock('../claude', () => ({ callModelRaw: vi.fn(async () => ({
  ok: true, stopReason: 'end_turn', latencyMs: 5, usage: { input: 10, output: 10, cacheWrite: 0, cacheRead: 0 }, text: e2e.modelText,
})) }))
vi.mock('../store', async (orig) => ({ ...(await orig<typeof import('../store')>()), finalizeRun: vi.fn(async () => {}) }))

import { recordFiling } from '../record-filing'
import { checkFilingGrammar } from '../filing'
import { persistedForm, formDataSegments, buildGrammar, toReviewItems, writeGrammarToFormData, INSPECTION_FILING_FIELDS, type ItemChoice } from '../filing-normalise'
import { overTheWire } from './multipart-wire'

const LOCAL_STACK = /^https?:\/\/(127\.0\.0\.1|localhost):55321/.test(process.env.NEXT_PUBLIC_SUPABASE_URL ?? '')

describe.skipIf(!LOCAL_STACK)('recordFiling against the REAL local ai_grammar_record_filing', () => {
  it('accepts the call shape, returns the receipt columns, replays idempotently, drops a non-owned check', async () => {
    const token = crypto.randomUUID()
    const admin = createAdminClient() as any // eslint-disable-line @typescript-eslint/no-explicit-any
    try {
      const input = {
        kind: 'inspection' as const, surface: 'inspection-mcdo-submit', actor: ACTOR, token,
        target: { reportRef: `sa_inspections_sp:${crypto.randomUUID()}` },
        saved: { 'comment:q1': 'saved text' },
        decisions: [{ checkId: crypto.randomUUID(), finalText: null }],
      }
      const first = await recordFiling(input)
      expect(first).toMatchObject({ token, replay: false, decisions: [] })
      expect(first.dropped).toEqual([{ checkId: input.decisions[0].checkId, reason: 'not_owned' }])
      const again = await recordFiling(input)
      expect(again).toMatchObject({ token, replay: true })
    } finally {
      await admin.from('ai_grammar_filing_tokens').delete().eq('token', token) // this test's own fixture only
    }
  })

  it('3b F7: a suggestion stored in its persisted form records "use"; the same suggestion stored padded would have recorded "edit"', async () => {
    const admin = createAdminClient() as any // eslint-disable-line @typescript-eslint/no-explicit-any
    const sha = (t: string) => createHash('sha256').update(t, 'utf8').digest('hex')
    const original = 'wala po konsern'
    const padded = '  None reported.  '
    const canonical = persistedForm('rm_mic_concerns', padded)!          // 'None reported.'
    const tokens: string[] = []
    const runIds: string[] = []
    try {
      for (const stored of [canonical, padded]) {
        const token = crypto.randomUUID(); tokens.push(token)
        const { data: run } = await admin.from('ai_grammar_runs').insert({
          kind: 'inspection', model: 'e2e-0b3b-stub', field_count: 1, outcome: 'ok', requested_by: ACTOR, stage: 'filing', filing_token: token,
        }).select('id').single()
        runIds.push(run.id)
        const { data: ids, error } = await admin.rpc('ai_grammar_insert_checks', { p_rows: [{
          kind: 'inspection', stage: 'filing', report_id: null, report_ref: null, filing_token: token, field: 'rm_mic_concerns', row_key: null,
          source_hash: sha(original), original_text: original, suggested_text: stored, drift_flags: [], categories: ['taglish_translation'], run_id: run.id,
        }] })
        expect(error).toBeNull()
        const receipt = await recordFiling({
          kind: 'inspection', surface: 'inspection-mcdo-edit', actor: ACTOR, token,
          target: { reportRef: `sa_inspections_sp:${crypto.randomUUID()}` },
          saved: { rm_mic_concerns: canonical },                           // what the (trimming) save action persists
          decisions: [{ checkId: ids[0], finalText: canonical }],
        })
        expect(receipt.decisions[0].choice).toBe(stored === canonical ? 'use' : 'edit')
      }
    } finally {
      const { data: checks } = await admin.from('ai_grammar_checks').select('id').in('run_id', runIds)
      const checkIds = (checks ?? []).map((c: { id: string }) => c.id)
      if (checkIds.length) await admin.from('ai_grammar_filing_decisions').delete().in('check_id', checkIds)
      await admin.from('ai_grammar_filing_tokens').delete().in('token', tokens)
      if (checkIds.length) await admin.from('ai_grammar_checks').delete().in('id', checkIds)
      if (runIds.length) await admin.from('ai_grammar_runs').delete().in('id', runIds)
    }
  })

  it('3b F7 (end to end): checkFilingGrammar stores a padded model suggestion trimmed, so the saved trimmed text records "use"', async () => {
    const admin = createAdminClient() as any // eslint-disable-line @typescript-eslint/no-explicit-any
    const original = 'wala po konsern'
    const token = crypto.randomUUID()
    const { data: run, error: runErr } = await admin.from('ai_grammar_runs').insert({
      kind: 'inspection', model: 'e2e-0b3b-stub', field_count: 1, outcome: 'ok', requested_by: ACTOR, stage: 'filing', filing_token: token,
    }).select('id').single()
    expect(runErr).toBeNull()
    e2e.runId = run.id
    e2e.modelText = JSON.stringify({ segments: [{ key: 'rm_mic_concerns', text: '  None reported.  ', categories: ['taglish_translation'] }] })
    try {
      const r = await checkFilingGrammar({
        kind: 'inspection', surface: 'inspection-mcdo-submit', filingToken: token,
        context: {}, segments: [{ field: 'rm_mic_concerns', text: original }],
      })
      expect(r.status).toBe('ready')
      if (r.status !== 'ready') return
      expect(r.items).toHaveLength(1)
      expect(r.items[0].suggested).toBe('None reported.')               // stored canonical, not padded
      const receipt = await recordFiling({
        kind: 'inspection', surface: 'inspection-mcdo-submit', actor: ACTOR, token,
        target: { reportRef: `sa_inspections_sp:${crypto.randomUUID()}` },
        saved: { rm_mic_concerns: 'None reported.' },                   // what the trimming save action persists
        decisions: [{ checkId: r.items[0].checkId, finalText: 'None reported.' }],
      })
      expect(receipt.decisions[0].choice).toBe('use')
    } finally {
      const { data: checks } = await admin.from('ai_grammar_checks').select('id').eq('run_id', run.id)
      const checkIds = (checks ?? []).map((c: { id: string }) => c.id)
      if (checkIds.length) await admin.from('ai_grammar_filing_decisions').delete().in('check_id', checkIds)
      await admin.from('ai_grammar_filing_tokens').delete().eq('token', token)
      if (checkIds.length) await admin.from('ai_grammar_checks').delete().in('id', checkIds)
      await admin.from('ai_grammar_runs').delete().eq('id', run.id)
    }
  })

  // MUTATION: drop the CRLF step from persistedForm → the stored check is LF while the multipart save persists CRLF ⇒ "superseded".
  it('3b CRLF (end to end): a multi-line inspection field — Use records "use", Keep records "keep" against the REAL recorder', async () => {
    const admin = createAdminClient() as any // eslint-disable-line @typescript-eslint/no-explicit-any
    const typed = 'wala po\nkonsern ngayon'                              // the textarea's value (LF)
    const cleanup: Array<{ token: string; runId: string }> = []
    try {
      for (const [choice, want] of [[{ choice: 'use' }, 'use'], [{ choice: 'keep' }, 'keep']] as Array<[ItemChoice, string]>) {
        const token = crypto.randomUUID()
        const { data: run, error: runErr } = await admin.from('ai_grammar_runs').insert({
          kind: 'inspection', model: 'e2e-0b3b-stub', field_count: 1, outcome: 'ok', requested_by: ACTOR, stage: 'filing', filing_token: token,
        }).select('id').single()
        expect(runErr).toBeNull()
        cleanup.push({ token, runId: run.id })
        e2e.runId = run.id
        e2e.modelText = JSON.stringify({ segments: [{ key: 'rm_mic_concerns', text: 'No concerns.\nNothing today.', categories: ['taglish_translation'] }] })
        const form = new FormData(); form.set('rm_mic_concerns', typed)
        const segments = formDataSegments(form, INSPECTION_FILING_FIELDS)        // the client sends the persisted (CRLF) form
        const r = await checkFilingGrammar({ kind: 'inspection', surface: 'inspection-mcdo-submit', filingToken: token, context: {}, segments })
        expect(r.status).toBe('ready')
        if (r.status !== 'ready') return
        const items = toReviewItems(r.items, segments)
        expect(items).toHaveLength(1)                                            // matched against the sent text, not dropped
        const g = buildGrammar(token, items, { [items[0].checkId]: choice })
        const fd = new FormData(); fd.set('rm_mic_concerns', typed)
        writeGrammarToFormData(fd, g)
        const received = await overTheWire(fd)                                   // multipart: LF ⇒ CRLF, like the browser
        const saved = persistedForm('rm_mic_concerns', String(received.get('rm_mic_concerns')))
        const receipt = await recordFiling({
          kind: 'inspection', surface: 'inspection-mcdo-submit', actor: ACTOR, token,
          target: { reportRef: `sa_inspections_sp:${crypto.randomUUID()}` },
          saved: { rm_mic_concerns: saved },
          decisions: JSON.parse(String(received.get('__grammar_decisions'))),
        })
        expect(receipt.decisions[0].choice).toBe(want)
      }
    } finally {
      for (const { token, runId } of cleanup) {
        const { data: checks } = await admin.from('ai_grammar_checks').select('id').eq('run_id', runId)
        const checkIds = (checks ?? []).map((c: { id: string }) => c.id)
        if (checkIds.length) await admin.from('ai_grammar_filing_decisions').delete().in('check_id', checkIds)
        await admin.from('ai_grammar_filing_tokens').delete().eq('token', token)
        if (checkIds.length) await admin.from('ai_grammar_checks').delete().in('id', checkIds)
        await admin.from('ai_grammar_runs').delete().eq('id', runId)
      }
    }
  })
})
