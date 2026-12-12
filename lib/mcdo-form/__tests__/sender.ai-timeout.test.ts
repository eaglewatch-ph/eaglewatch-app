// R10-F1: a hung or slow AI call must not be retried forever. Drives the REAL runSender (the cron's 50 s deadline) and the REAL
// runAiPresend with the default store over the in-memory send tables; only the model call is a stub that never answers (it burns
// the whole budget it was given, on the fake clock, and reports a timeout). Synthetic data only.
// @vitest-environment node
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const w = vi.hoisted(() => ({
  narrative: new Map<string, { rev: number; current: Record<string, string | null> }>(),
  facts: new Map<string, Record<string, unknown>>(),
  clock: null as null | { ms: number },
  slow: new Set<string>(),
  budgets: [] as number[],
}))

vi.mock('@/lib/notifications/admin-notify', () => ({ notifyAdmins: vi.fn() }))
vi.mock('@/lib/supabase/admin', () => ({ createAdminClient: vi.fn(() => ({})) }))
vi.mock('@/lib/ai-grammar/keys', () => ({ apiKeyEnvFor: () => 'ANTHROPIC_API_KEY' }))
vi.mock('@/lib/ai-grammar/key-pool', () => ({ aiSlotAvailable: async () => true }))
vi.mock('@/lib/ai-grammar/settings', () => ({ getGrammarModes: async () => ({ uir_review: 'on' }) }))
vi.mock('@/lib/ai-grammar/review', async () => {
  const { classifyFields } = await import('@/lib/ai-grammar/select-fields')
  const { textHash } = await import('@/lib/ai-grammar/hash')
  const { narrativeFieldsFor } = await import('@/lib/reports/narrative-fields')
  return {
    // A provider that never answers: the call lasts exactly its budget, then the SDK reports a timeout.
    runModelAs: async (_t: unknown, _f: unknown, opts: { timeoutMs: number }) => {
      w.budgets.push(opts.timeoutMs)
      w.clock!.ms += opts.timeoutMs
      return { ok: false, message: 'x', failure: { outcome: 'error', errorCode: 'timeout' } }
    },
    readCurrentNarrativeAs: async (_c: unknown, _k: string, id: string) => w.narrative.get(id) ?? null,
    loadFacts: async (_k: string, id: string) => w.facts.get(id) ?? {},
    classifyForReport: (kind: 'uir', current: Record<string, string | null>, facts: Record<string, never>) =>
      classifyFields({ fields: narrativeFieldsFor(kind), current, facts, hash: textHash }),
  }
})

import { textHash } from '@/lib/ai-grammar/hash'
import { createPresendStore, runAiPresend } from '../ai-presend'
import { runSender } from '../sender'
import { makeEnv, noticeKinds, sendRow } from './sender-fakes'

const WHAT = 'guard seen sleeping at the post'

/** Needs the model (nothing checked yet). */
function needsModel(id: string) {
  w.narrative.set(id, { rev: 9, current: { who_text: null, what_text: WHAT, where_text: null, why_text: null, how_text: null, actions_taken: null } })
  w.facts.set(id, {})
}
/** Already checked, the only suggestion rejected: no model call, goes straight to queued. */
function alreadyChecked(id: string) {
  w.narrative.set(id, { rev: 9, current: { who_text: null, what_text: WHAT, where_text: null, why_text: null, how_text: null, actions_taken: null } })
  w.facts.set(id, {
    what_text: { check: { id: `c-${id}`, field: 'what_text', source_hash: textHash(WHAT), original_text: WHAT, suggested_text: 'Guard seen sleeping at the post.', drift_flags: [], categories: [], rejected: true }, latest: null, writerKept: false },
  })
}

const awaiting = (env: Awaited<ReturnType<typeof makeEnv>>, id: string, day: string) =>
  env.db.addUir(id, { state: 'awaiting_ai', ai_op_id: `op-${id}`, ai_failures: 0, ai_tidy: 'pending', approved_by: 'actor-1', ready_at: null, prepared_input_rev: null, incident_day: day })

/** The cron's real call: default 50 s deadline, the real tidy-up wired to the tables, one run per minute. */
async function cronRun(env: Awaited<ReturnType<typeof makeEnv>>) {
  const report = await runSender({
    nowIso: env.clock.iso(),
    deps: env.deps({
      runAiPresend: (a) => runAiPresend(a, { store: createPresendStore(env.db.client), client: {}, now: env.clock.now, notify: env.notify as never }),
    }),
  })
  env.clock.ms = Math.ceil((env.clock.ms + 1) / 60_000) * 60_000 + 7_000 // next minute
  return report
}

beforeEach(() => {
  vi.stubEnv('VERCEL_ENV', 'production')
  vi.stubEnv('ANTHROPIC_API_KEY', 'test-key')
  vi.spyOn(console, 'error').mockImplementation(() => {})
  w.narrative.clear()
  w.facts.clear()
  w.budgets = []
})
afterEach(() => {
  vi.unstubAllEnvs()
  vi.restoreAllMocks()
})

describe('a hung AI tidy-up under the cron deadline', () => {
  it('a provider that never answers: the oldest row is held after its limit and the tidy-up pauses with a notice, not retried forever', async () => {
    const env = await makeEnv()
    w.clock = env.clock
    for (const [i, id] of ['u1', 'u2', 'u3'].entries()) {
      awaiting(env, id, `2026-11-0${i + 1}`)
      needsModel(id)
    }
    env.db.addUir('q1') // a sendable row behind them
    for (let i = 0; i < 6; i++) await cronRun(env)

    // the calls really got the 15-38 s a 50 s run can give, never the full 60 s
    expect(w.budgets.length).toBeGreaterThan(0)
    expect(Math.max(...w.budgets)).toBeLessThan(60_000)
    expect(env.db.row('u1')).toMatchObject({ state: 'held', hold_reasons: ['ai_failed'], ai_failures: 2 })
    expect(env.db.settings.ai_paused_at).not.toBeNull()
    expect(env.db.settings.ai_paused_reason).toBe('timeout')
    expect(noticeKinds(env.notify).filter((k) => k === 'ai_unavailable')).toHaveLength(1)
    // bounded: a handful of calls in total, not one per minute for ever
    expect(w.budgets.length).toBeLessThanOrEqual(3)
  })

  it('one slow row: it is held after two timed-out runs and the rows behind it are tidied and SENT', async () => {
    const env = await makeEnv()
    w.clock = env.clock
    awaiting(env, 'slow', '2026-11-01')
    needsModel('slow')
    awaiting(env, 'ok', '2026-11-02')
    alreadyChecked('ok')
    env.db.addUir('q1')
    for (let i = 0; i < 4; i++) await cronRun(env)

    expect(env.db.row('slow')).toMatchObject({ state: 'held', hold_reasons: ['ai_failed'] })
    expect(env.db.row('ok').state).not.toBe('awaiting_ai')
    expect(env.db.row('q1').state).toBe('sent')
    expect(env.db.settings.ai_paused_at).toBeNull()
  })
})

describe('the stalled watchdog sees rows stuck in awaiting_ai', () => {
  it('raises one stalled notice for a row waiting over 30 minutes for the tidy-up (the pace check only looks at queued rows)', async () => {
    const env = await makeEnv()
    awaiting(env, 'u1', '2026-11-01')
    env.db.row('u1').updated_at = new Date(env.clock.ms - 45 * 60_000).toISOString()
    await runSender({ nowIso: env.clock.iso(), deadlineMs: 10_000, deps: env.deps() })
    expect(noticeKinds(env.notify)).toEqual(['stalled'])
  })

  it('not stalled: an awaiting_ai row under 30 minutes old', async () => {
    const env = await makeEnv()
    awaiting(env, 'u1', '2026-11-01')
    env.db.row('u1').updated_at = new Date(env.clock.ms - 10 * 60_000).toISOString()
    await runSender({ nowIso: env.clock.iso(), deadlineMs: 10_000, deps: env.deps() })
    expect(noticeKinds(env.notify)).toEqual([])
  })

  it('not stalled: a backlog row waiting in awaiting_ai (the tidy-up prepares the backlog at its own pace)', async () => {
    const env = await makeEnv()
    env.db.settings.backlog_enabled = true
    awaiting(env, 'u1', '2026-11-01')
    env.db.row('u1').lane = 'backlog'
    env.db.row('u1').updated_at = new Date(env.clock.ms - 45 * 60_000).toISOString()
    await runSender({ nowIso: env.clock.iso(), deadlineMs: 10_000, deps: env.deps() })
    expect(noticeKinds(env.notify)).toEqual([])
  })

  it('stalled: a new-lane row waiting over 30 minutes even when older backlog rows wait too', async () => {
    const env = await makeEnv()
    env.db.settings.backlog_enabled = true
    awaiting(env, 'b1', '2026-11-01')
    env.db.row('b1').lane = 'backlog'
    env.db.row('b1').updated_at = new Date(env.clock.ms - 90 * 60_000).toISOString()
    awaiting(env, 'u1', '2026-11-01')
    env.db.row('u1').updated_at = new Date(env.clock.ms - 45 * 60_000).toISOString()
    await runSender({ nowIso: env.clock.iso(), deadlineMs: 10_000, deps: env.deps() })
    expect(noticeKinds(env.notify)).toEqual(['stalled'])
  })

  it('not stalled: a new-lane row waiting while the new switch is off', async () => {
    const env = await makeEnv()
    env.db.settings.new_enabled = false
    awaiting(env, 'u1', '2026-11-01')
    env.db.row('u1').updated_at = new Date(env.clock.ms - 45 * 60_000).toISOString()
    await runSender({ nowIso: env.clock.iso(), deadlineMs: 10_000, deps: env.deps() })
    expect(noticeKinds(env.notify)).toEqual([])
  })
})
