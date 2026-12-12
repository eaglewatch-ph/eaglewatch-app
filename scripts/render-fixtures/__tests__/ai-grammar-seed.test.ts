// scripts/render-fixtures/__tests__/ai-grammar-seed.test.ts
//
// Task 11 (PR 3d-1, extended in 3d-2 with U8 / bulk / CI / client + store): the committed local render fixtures for the AI grammar pages. These tests cover the pure
// fixture builder, the guards that refuse a shared stack / a real API key, and the children-first cleanup (against an
// in-memory stand-in that ENFORCES the foreign keys). The "every FK child is in the delete list" proof is SQL that
// runs on the private stack: scripts/test_ai_grammar_3d_fixtures.sql (queries pg_constraint) — see the last block.
//
// Every block names its mutation: "MUTATION: <change> -> red". Each was performed once and seen red.
import { describe, it, expect, vi, afterEach } from 'vitest'
import { spawnSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { textHash } from '@/lib/ai-grammar/hash'
import { crlfNewlines, sameIgnoringNewlineStyle } from '@/lib/ai-grammar/newlines'
import { UIR_NARRATIVE_FIELDS, CI_NARRATIVE_FIELDS } from '@/lib/reports/narrative-fields'
import { todayPHT, addDaysPHT, phtLocalToIso, diffDaysPHT, phtDateOf } from '@/lib/datetime/pht'
import { realWallClockNow } from '@/vitest.clock-offset'
import * as seedModule from '../ai-grammar-seed.mjs'

// The script is plain .mjs (it runs under bare node), so TS infers its row shapes loosely; these are the shapes the tests read.
type SRow = Record<string, string>
type Fixture = {
  key: string; set: string; kind: string; status: string; date: string; ordinary: boolean; filingOnly: boolean; bulk: boolean; saId: string | null
  uir: SRow; row: SRow; final: SRow | null; runs: SRow[]; checks: SRow[]; history: SRow[]; decisions: SRow[]; suggestionFields: string[]
  url: string; dayUrl: string | null; queuePos: number | null; guardId: string | null; storeId: string | null
}
type Built = {
  fixtures: Fixture[]
  tables: Record<'detachments' | 'employees' | 'stores' | 'guard_soundoffs' | 'guard_uirs' | 'sa_critical_incidents' | 'ai_grammar_runs' | 'ai_grammar_filing_tokens'
    | 'ai_grammar_checks' | 'ai_grammar_filing_decisions' | 'report_text_history', SRow[]>
}
const seed = seedModule as unknown as Omit<typeof seedModule, 'buildFixtures'> & {
  buildFixtures: (a: { helpers: typeof helpers; ids: typeof ids; todayPht: string; sets?: string[] }) => Built
}

const ROOT = path.resolve(__dirname, '..', '..', '..')
const SCRIPT = path.join(ROOT, 'scripts/render-fixtures/ai-grammar-seed.mjs')
const SQL = path.join(ROOT, 'scripts/test_ai_grammar_3d_fixtures.sql')

const GUARD = 'e2e0e3b0-0000-4000-8000-000000000001'
const DET = 'e2e0de70-0000-4000-8000-0000000000d1'
const ADMIN = 'e2e00000-0000-4000-8000-00000000a001'
const OWN_PORT = 58521
const PRIVATE_URL = `http://127.0.0.1:${OWN_PORT}`
const OWN_STACK = { file: '/wt/agent-x.stack/supabase/config.toml', port: OWN_PORT as number | null }
const TODAY = '2026-11-03'

const CLIENT = 'e2e0c11e-0000-4000-8000-0000000000c1'
const OTHER_CLIENT = 'e2e0c11e-0000-4000-8000-0000000000f3'
const SAS = ['e2e0e3b0-0000-4000-8000-00000000000a', 'e2e0e3b0-0000-4000-8000-00000000000b', 'e2e0e3b0-0000-4000-8000-0000000000f1']
const helpers = { todayPHT, addDaysPHT, phtLocalToIso, UIR_NARRATIVE_FIELDS, CI_NARRATIVE_FIELDS, crlfNewlines }
const ids = { guardId: GUARD, detachmentId: DET, adminUserId: ADMIN, clientId: CLIENT, otherClientId: OTHER_CLIENT, saIds: SAS }
const build = (sets?: string[]) => seed.buildFixtures({ helpers, ids, todayPht: TODAY, sets })

const ENV = {
  NEXT_PUBLIC_SUPABASE_URL: PRIVATE_URL,
  SUPABASE_SERVICE_ROLE_KEY: 'service-role-key-for-tests',
  E2E_TEST_GUARD_ID: GUARD,
  E2E_TEST_DETACHMENT_ID: DET,
  E2E_TEST_ADMIN_USER_ID: ADMIN,
}

function run(argv: string[], env: Record<string, string | undefined> = ENV, over: Record<string, unknown> = {}) {
  const out: string[] = []
  const err: string[] = []
  const createClient = vi.fn()
  const deps = {
    createClient, loadHelpers: async () => helpers, readVerifyPorts: () => [] as number[], readOwnStack: () => OWN_STACK,
    stackLookup: () => null, out: (s: string) => out.push(s), err: (s: string) => err.push(s), todayPht: () => TODAY,
    ...over,
  }
  return seed.main(argv, env as unknown as NodeJS.ProcessEnv, deps).then((code: number) => ({ code, out: out.join('\n'), err: err.join('\n'), createClient }))
}

afterEach(() => { vi.unstubAllGlobals() })

describe('hashText', () => {
  // MUTATION: make hashText normalise line breaks (CRLF -> LF) before hashing -> red (the CRLF samples diverge from textHash).
  it('equals lib/ai-grammar textHash on 5 samples, CRLF included', () => {
    const samples = ['', 'plain text', 'two\r\nlines', 'lone\nlf and\r\ncrlf', 'Café — “quotes” 日本語  ']
    expect(samples).toHaveLength(5)
    for (const s of samples) expect(seed.hashText(s)).toBe(textHash(s))
    expect(seed.hashText('a\r\nb')).not.toBe(seed.hashText('a\nb'))
  })
})

describe('buildFixtures', () => {
  const need = <T,>(v: T | undefined): T => { if (v === undefined) throw new Error('fixture missing'); return v }
  const all = build()
  const uirs = all.fixtures.filter((f) => f.kind === 'uir')
  const ordinary = uirs.filter((f) => f.ordinary)
  const byKey = (k: string) => need(all.fixtures.find((f) => f.key === k))

  it('builds U1-U6, the rates set, U8, the fillers and the CI fixtures by default, and not U7 (needs --seed-unchecked)', () => {
    const keys = all.fixtures.map((f) => f.key)
    for (const k of ['U1', 'U2', 'U3', 'U4', 'U5', 'U6', 'U8', 'F001', 'C1']) expect(keys).toContain(k)
    expect(keys).not.toContain('U7')
    expect(seed.DEFAULT_SETS).toEqual(expect.arrayContaining(['core', 'rates', 'filing', 'bulk', 'ci']))
    expect(seed.DEFAULT_SETS).not.toContain('unchecked')
    expect(build(['core', 'rates']).fixtures.length).toBeLessThan(20)
  })

  // MUTATION: skip the how_text check of one ordinary fixture in the builder -> red.
  it('gives every ordinary fixture a cached check for EACH field of UIR_NARRATIVE_FIELDS (current text hash)', () => {
    expect(ordinary.length).toBeGreaterThanOrEqual(11 + 1 + 130)
    expect(ordinary.some((f) => f.bulk)).toBe(true)
    expect(ordinary.some((f) => f.filingOnly)).toBe(true)
    for (const f of ordinary) {
      for (const field of UIR_NARRATIVE_FIELDS) {
        const current = (f.final ?? f.uir)[field] ?? f.uir[field]
        const hit = f.checks.filter((c) => c.field === field && c.source_hash === textHash(current))
        expect(hit, `${f.key} ${field}`).toHaveLength(1)
      }
    }
  })

  // MUTATION: build U7 with one cached check -> red.
  it('U7 (only with the unchecked set) has NO checks, runs or history, and is pending', () => {
    const u7 = need(build(['core', 'rates', 'unchecked']).fixtures.find((f) => f.key === 'U7'))
    expect(u7.uir.review_status).toBe('pending')
    expect(u7.ordinary).toBe(false)
    expect(u7.checks).toHaveLength(0)
    expect(u7.runs).toHaveLength(0)
    expect(u7.history).toHaveLength(0)
    for (const field of UIR_NARRATIVE_FIELDS) expect(u7.uir[field]).toBeTruthy()
  })

  // MUTATION: make U1 also propose a how_text correction -> red.
  it('U1 suggests on WHAT and ACTIONS TAKEN only; U2 on every field incl. how_text; U3 on none', () => {
    expect(byKey('U1').suggestionFields).toEqual(['what_text', 'actions_taken'])
    expect(byKey('U2').suggestionFields).toEqual([...UIR_NARRATIVE_FIELDS])
    expect(byKey('U2').suggestionFields).toContain('how_text')
    expect(byKey('U3').suggestionFields).toEqual([])
    for (const c of byKey('U3').checks) expect(c.suggested_text).toBe(c.original_text)
    expect(byKey('U1').checks.filter((c) => c.suggested_text !== c.original_text)).toHaveLength(2)
  })

  // MUTATION: store U4's text with bare LF instead of CRLF -> red.
  // MUTATION: give U4's where_text a suggestion again (plan 'suggest') -> red (pending count 2, WHERE no longer unchanged).
  it('U4 carries CRLF text, ONE real fix on CRLF text (WHAT), and WHERE unchanged on its CRLF text', () => {
    const u4 = byKey('U4')
    expect(u4.uir.what_text).toContain('\r\n')
    expect(u4.uir.where_text).toContain('\r\n')
    const what = need(u4.checks.find((c) => c.field === 'what_text'))
    expect(what.original_text).toContain('\r\n')
    expect(what.suggested_text).toContain('\r\n')
    expect(sameIgnoringNewlineStyle(what.original_text, what.suggested_text)).toBe(false)
    const where = need(u4.checks.find((c) => c.field === 'where_text'))
    expect(where.original_text).toContain('\r\n')
    expect(where.suggested_text).toBe(where.original_text)
    expect(u4.suggestionFields).toEqual(['what_text'])
    expect(u4.checks.filter((c) => c.suggested_text !== c.original_text)).toHaveLength(1)
  })

  // Prod never stores a suggestion that differs from the text only by line-break style (prompt.ts compares newline-insensitively
  // and stores through matchNewlines), so no fixture may hold one.
  // MUTATION: make one fixture's suggestion the LF form of its CRLF text (e.g. U4 where_text) -> red.
  it('no check in any fixture set differs from its text only by line-break style', () => {
    const everything = build(Object.keys(seed.FIXTURE_SETS))
    expect(everything.tables.ai_grammar_checks.length).toBeGreaterThan(0)
    for (const c of everything.tables.ai_grammar_checks) {
      if (c.suggested_text !== c.original_text) {
        expect(sameIgnoringNewlineStyle(c.original_text, c.suggested_text), `${c.report_id} ${c.field}`).toBe(false)
      }
    }
  })

  // MUTATION: make U5 'pending' -> red.
  it('U5 is for_revision with reviewer notes', () => {
    expect(byKey('U5').uir.review_status).toBe('for_revision')
    expect(byKey('U5').uir.reviewer_notes).toBeTruthy()
  })

  // MUTATION: drop U6's ai_approved history rows -> red.
  it('U6 is approved with ai_approved history rows whose new_hash is the current text hash', () => {
    const u6 = byKey('U6')
    expect(u6.uir.review_status).toBe('approved')
    expect(u6.uir.approved_by).toBe(ADMIN)
    const approved = u6.history.filter((h) => h.source === 'ai_approved')
    expect(approved.length).toBeGreaterThan(0)
    for (const h of approved) {
      expect(h.new_hash).toBe(textHash((u6.final ?? {})[h.field]))
      expect(h.old_text).toBe(u6.uir[h.field])
      expect(h.check_id).toBeTruthy()
      expect(u6.checks.some((c) => c.id === h.check_id && c.suggested_text === h.new_text)).toBe(true)
    }
  })

  // MUTATION: drop one of the rates fixtures (4 left) -> red.
  it('the rates set alone gives the guard >= 5 checked UIRs, all inside the last 30 PHT days', () => {
    const rates = build(['rates'])
    const checked = new Set(rates.tables.ai_grammar_checks.map((c) => c.report_id))
    expect(checked.size).toBeGreaterThanOrEqual(5)
    for (const u of rates.tables.guard_uirs) {
      expect(u.guard_id).toBe(GUARD)
      const days = diffDaysPHT(u.incident_date.slice(0, 10), TODAY)
      expect(days).toBeGreaterThanOrEqual(0)
      expect(days).toBeLessThanOrEqual(30)
    }
    // some proposed, some accepted, so the rates table has a spread rather than a flat line
    expect(rates.fixtures.some((f) => f.suggestionFields.length > 0)).toBe(true)
    expect(rates.tables.report_text_history.some((h) => h.source === 'ai_approved')).toBe(true)
  })

  // MUTATION: give a fixture a random (non-prefixed) id -> red.
  it('every id it creates carries the fixed e3d00000-0000-4000-8000- prefix and is unique', () => {
    const every = [
      ...all.tables.guard_uirs.map((r) => r.id),
      ...all.tables.ai_grammar_runs.map((r) => r.id),
      ...all.tables.ai_grammar_checks.map((r) => r.id),
      ...all.tables.report_text_history.map((r) => r.op_id),
      ...all.tables.sa_critical_incidents.map((r) => r.id),
      ...all.tables.ai_grammar_filing_tokens.map((r) => r.token),
      ...all.tables.stores.map((r) => r.id),
      ...all.tables.guard_soundoffs.map((r) => r.id),
      ...all.tables.employees.map((r) => r.id),
      ...all.tables.detachments.map((r) => r.id),
    ]
    for (const id of every) expect(id.startsWith(seed.FIXTURE_PREFIX)).toBe(true)
    expect(new Set(every).size).toBe(every.length)
  })

  it('later sets add blocks without changing the ids of existing ones (3d-2 hook)', () => {
    expect(Object.keys(seed.FIXTURE_SETS)).toEqual(expect.arrayContaining(['core', 'rates', 'unchecked', 'filing', 'bulk', 'ci']))
    const a = build(['core']).tables.ai_grammar_checks.map((c) => c.id)
    const b = build(['core', 'rates']).tables.ai_grammar_checks.map((c) => c.id)
    expect(b.slice(0, a.length)).toEqual(a)
  })

  it('incident dates fall within the last 30 PHT days and the URLs name the detail and day pages', () => {
    for (const f of all.fixtures) {
      expect(diffDaysPHT(f.date, TODAY), f.key).toBeGreaterThanOrEqual(0)
      expect(diffDaysPHT(f.date, TODAY), f.key).toBeLessThanOrEqual(30)
      if (f.kind === 'ci') {
        expect(f.url).toBe(`/dashboard/reports/securityassistant/critical-incident/${f.row.id}`)
        continue
      }
      expect(f.url).toBe(`/dashboard/reports/securityassistant/uir/${f.uir.id}`)
      expect(f.dayUrl).toBe(`/dashboard/reports/securityassistant/uir/guards/${f.guardId}/day/${f.date}`)
      expect(f.guardId).toBe(f.uir.guard_id)
    }
  })
})

describe('buildFixtures 3d-2: U8, bulk, CI, client + store', () => {
  const need = <T,>(v: T | undefined): T => { if (v === undefined) throw new Error('fixture missing'); return v }
  const all = build()
  const byKey = (k: string) => need(all.fixtures.find((f) => f.key === k))
  const cis = all.fixtures.filter((f) => f.kind === 'ci')
  const bulk = all.fixtures.filter((f) => f.bulk)

  // MUTATION: give one U8 check no filing_token (a review-stage check) -> red.
  // MUTATION: build U8's run with stage 'review' -> red.
  // MUTATION: drop the keep-mine decisions (or make one choice 'use') -> red.
  it('U8 is pending with ONLY filing-stage checks (bound to the UIR, token kept) for every field, plus keep-mine decisions', () => {
    const u8 = byKey('U8')
    const token = need(all.tables.ai_grammar_filing_tokens.find((t) => t.report_id === u8.uir.id)).token
    expect(u8.uir.review_status).toBe('pending')
    expect(u8.filingOnly).toBe(true)
    expect(u8.ordinary).toBe(true)
    expect(u8.checks.map((c) => c.field).sort()).toEqual([...UIR_NARRATIVE_FIELDS].sort())
    for (const c of u8.checks) {
      expect(c.filing_token, c.field).toBe(token)
      expect(c.report_id, c.field).toBe(u8.uir.id)
      expect(c.source_hash, c.field).toBe(textHash(u8.uir[c.field]))
    }
    expect(u8.runs).toHaveLength(1)
    expect(u8.runs[0].stage).toBe('filing')
    expect(u8.runs[0].filing_token).toBe(token)
    expect(u8.history).toHaveLength(0)
    expect(u8.suggestionFields).toEqual(['what_text', 'why_text'])
    // the "Keep mine" rows: one per suggestion, choice keep, the saved text = the check's original text = the UIR text
    expect(u8.decisions).toHaveLength(2)
    for (const d of u8.decisions) {
      const check = need(u8.checks.find((c) => c.id === d.check_id))
      expect(check.suggested_text).not.toBe(check.original_text)
      expect(d.choice).toBe('keep')
      expect(d.filing_token).toBe(token)
      expect(d.final_text).toBe(check.original_text)
      expect(d.final_text).toBe(u8.uir[check.field])
      expect(d.final_hash).toBe(textHash(d.final_text))
    }
    // and nothing else carries a filing token
    for (const f of all.fixtures.filter((x) => x.key !== 'U8')) for (const c of f.checks) expect(c.filing_token, `${f.key} ${c.field}`).toBeNull()
    expect(all.tables.ai_grammar_filing_tokens).toHaveLength(1)
  })

  // The pending queue orders by created_at DESC; a row without an explicit created_at is inserted with now() = the newest.
  const queueOrder = (b: Built) => {
    const pending = b.fixtures.filter((f) => f.kind === 'uir' && f.status === 'pending' && f.storeId !== seed.OTHER_STORE_ID) // McDonalds section
    const at = (f: Fixture) => (f.row.created_at ? Date.parse(f.row.created_at) : Number.POSITIVE_INFINITY)
    return [...pending].sort((x, y) => at(y) - at(x))
  }

  // MUTATION: add a BULK_MATCHES entry at index 10 (a match inside the first 70 queue rows) -> red.
  // MUTATION: drop the strictly-descending created_at (give every filler the same one) -> red.
  // MUTATION: BULK_COUNT 120 -> red.
  it('bulk: >= 130 filler pending UIRs for the fixture detachment; suggestions only on a few, all past queue position 70', () => {
    expect(bulk.length).toBeGreaterThanOrEqual(130)
    for (const f of bulk) {
      expect(f.uir.review_status).toBe('pending')
      expect(f.uir.detachment_id).toBe(DET)
      expect(f.uir.guard_id).toBe(GUARD)
    }
    const stamps = bulk.map((f) => Date.parse(f.uir.created_at))
    for (let i = 1; i < stamps.length; i++) expect(stamps[i], `filler ${i}`).toBeLessThan(stamps[i - 1])
    const order = queueOrder(all)
    const matches = bulk.filter((f) => f.suggestionFields.length > 0)
    expect(matches.length).toBeGreaterThanOrEqual(2)
    expect(matches.length).toBeLessThanOrEqual(5)
    for (const f of matches) {
      const pos = order.indexOf(f) + 1
      expect(pos, f.key).toBeGreaterThan(70)
      expect(f.queuePos).toBe(pos)
    }
    // the ordinary pending fixtures sort ahead of every filler
    const firstFiller = Math.min(...bulk.map((f) => order.indexOf(f)))
    for (const k of ['U1', 'U2', 'U3', 'U4', 'U8']) expect(order.indexOf(byKey(k)), k).toBeLessThan(firstFiller)
    // every filler field is cached, so nothing is "needs_check" (also covered by the per-field test above)
    for (const f of bulk) expect(f.checks.length).toBeGreaterThanOrEqual(UIR_NARRATIVE_FIELDS.length)
  })

  // MUTATION: move one CI to another SA (e.g. C11 to SA 0) -> red (3/6/2 becomes 4/6/1).
  it('CI: three SAs with exactly 3, 6 and 2 resolved CIs (counts, not percentages)', () => {
    expect(SAS).toHaveLength(3)
    const per = SAS.map((sa) => cis.filter((f) => f.saId === sa).length)
    expect(per).toEqual([3, 6, 2])
    expect(cis).toHaveLength(11)
    for (const f of cis) {
      expect(f.row.sa_id).toBe(f.saId)
      expect(f.row.is_resolved).toBe(true)
      expect(f.row.status).toBe('resolved')
      expect(f.row.deleted_at).toBeUndefined()
    }
  })

  // MUTATION: skip the recommendation check of one CI in the builder -> red.
  it('CI: a cached check for EACH CI_NARRATIVE_FIELDS field on the current text; mix of proposed / unchanged; ai_approved history on some', () => {
    expect(CI_NARRATIVE_FIELDS).toHaveLength(9)
    for (const f of cis) {
      for (const field of CI_NARRATIVE_FIELDS) {
        const current = (f.final ?? f.row)[field] ?? f.row[field]
        const hit = f.checks.filter((c) => c.field === field && c.source_hash === textHash(current) && c.kind === 'ci')
        expect(hit, `${f.key} ${field}`).toHaveLength(1)
      }
      expect(f.runs.every((r) => r.kind === 'ci' && r.stage === 'review')).toBe(true)
    }
    expect(cis.some((f) => f.suggestionFields.length > 0)).toBe(true)
    expect(cis.some((f) => f.suggestionFields.length === 0 && f.history.length === 0)).toBe(true)
    const approved = cis.filter((f) => f.history.some((h) => h.source === 'ai_approved'))
    expect(approved.length).toBeGreaterThanOrEqual(2)
    for (const f of approved) for (const h of f.history) expect(h.kind).toBe('ci')
    // each of the three SAs has at least one proposed CI, so every row of the per-SA table has a non-zero proposed count
    for (const sa of SAS) expect(cis.filter((f) => f.saId === sa && f.suggestionFields.length > 0).length, sa).toBeGreaterThan(0)
  })

  // MUTATION: base the CI dates on a fixed date instead of the PHT helper -> red (outside the last 30 days).
  it('CI incident dates are inside the last 30 PHT days', () => {
    for (const f of cis) {
      const days = diffDaysPHT(f.date, TODAY)
      expect(days).toBeGreaterThanOrEqual(0)
      expect(days).toBeLessThanOrEqual(30)
      expect(f.row.incident_date.slice(0, 10) <= TODAY).toBe(true)
    }
  })

  // MUTATION: drop the client from the fixture store (client_id null) -> red.
  // MUTATION: point one bulk UIR at no store -> red.
  it('the fixture-owned McDonalds store carries the client; every McDonalds UIR and start sound-off points at it; shared rows are never built', () => {
    expect(all.tables.stores).toHaveLength(2)
    const store = all.tables.stores[0]
    expect(store.id.startsWith(seed.FIXTURE_PREFIX)).toBe(true)
    expect(store.client_id).toBe(CLIENT)
    for (const st of all.tables.stores) expect(st.detachment_id).toBeUndefined() // a detachment would make a trigger write sa_store_assignments
    const mcdoUirs = all.tables.guard_uirs.filter((r) => r.store_id !== seed.OTHER_STORE_ID)
    expect(mcdoUirs.length).toBeGreaterThan(all.tables.guard_uirs.length - 2)
    for (const r of mcdoUirs) expect(r.store_id, r.id).toBe(store.id)
    // nothing for the shared E2E detachment / guard / client / SA rows: they are only referenced
    expect(Object.keys(all.tables).sort()).toEqual([
      'ai_grammar_checks', 'ai_grammar_filing_decisions', 'ai_grammar_filing_tokens', 'ai_grammar_runs', 'detachments', 'employees',
      'guard_soundoffs', 'guard_uirs', 'report_text_history', 'sa_critical_incidents', 'stores',
    ])
  })

  // MUTATION: drop the sound-off for today -> red (no Compliance row today).
  it('the guard has a start sound-off today with no UIR today (a Compliance row), and one on a day with a UIR', () => {
    const offs = all.tables.guard_soundoffs.filter((o) => o.guard_id === GUARD)
    expect(offs.length).toBeGreaterThanOrEqual(2)
    for (const o of offs) {
      expect(o.id.startsWith(seed.FIXTURE_PREFIX)).toBe(true)
      expect(o).toMatchObject({ guard_id: GUARD, store_id: all.tables.stores[0].id, detachment_id: DET, type: 'start', shift: 'DS' })
    }
    expect(offs.some((o) => o.submitted_at === phtLocalToIso(`${TODAY}T06:00`))).toBe(true)
    expect(new Set(offs.map((o) => o.submitted_at)).size).toBe(offs.length)
    const uirDays = new Set(all.tables.guard_uirs.filter((u) => u.guard_id === GUARD).map((u) => phtDateOf(u.incident_date)))
    expect(uirDays.has(TODAY)).toBe(false) // none of the E2E guard's UIRs is from today, so today is a "No UIR" row for it
    expect(all.fixtures.some((f) => f.key === 'U1' && offs.some((o) => o.submitted_at === phtLocalToIso(`${f.date}T06:00`)))).toBe(true)
  })

  // Gap a: the CI pages scope by the client of the CI's detachment (ci_stats: detachments.client_id), and the shared E2E
  // detachment has none.
  // MUTATION: point one CI back at ids.detachmentId (the client-less E2E detachment) -> red.
  // MUTATION: drop client_id from the fixture detachment -> red.
  it('gap a: every CI sits on a fixture-owned detachment under the McDonalds client (never the client-less E2E detachment)', () => {
    expect(all.tables.detachments).toEqual([expect.objectContaining({ id: seed.DETACHMENT_ID, client_id: CLIENT })])
    expect(seed.DETACHMENT_ID.startsWith(seed.FIXTURE_PREFIX)).toBe(true)
    for (const f of cis) expect(f.row.detachment_id, f.key).toBe(seed.DETACHMENT_ID)
    expect(cis.length).toBeGreaterThan(0)
    // UIRs keep the E2E detachment: their client comes from the store
    for (const u of all.tables.guard_uirs) expect(u.detachment_id).toBe(DET)
  })

  // Gap b: the Other Clients section is "every client except McDonalds / Planet Sports".
  // MUTATION: give the Other Clients store the McDonalds client -> red.
  // MUTATION: drop the Other Clients UIR's suggestion (plan all unchanged) -> red.
  it('gap b: a fixture store under a catch-all client has a start sound-off today with no UIR (one guard) and a suggestion-bearing pending UIR (another)', () => {
    const other = need(all.tables.stores.find((st) => st.id === seed.OTHER_STORE_ID))
    expect(other.client_id).toBe(OTHER_CLIENT)
    expect(other.client_id).not.toBe(CLIENT)
    const offs = all.tables.guard_soundoffs.filter((o) => o.store_id === other.id)
    const todayIso = phtLocalToIso(`${TODAY}T06:00`)
    expect(offs.map((o) => o.guard_id).sort()).toEqual([seed.GUARD_OTHER1_ID, seed.GUARD_OTHER2_ID].sort())
    for (const o of offs) expect(o).toMatchObject({ type: 'start', submitted_at: todayIso })
    const uirsToday = (guard: string) => all.tables.guard_uirs.filter((u) => u.guard_id === guard && phtDateOf(u.incident_date) === TODAY)
    expect(uirsToday(seed.GUARD_OTHER1_ID)).toHaveLength(0) // "No UIR" row
    expect(seed.GUARD_OTHER1_ID < seed.GUARD_OTHER2_ID).toBe(true) // unmarked first by default, so "AI review first" reorders here too
    const o1 = byKey('O1')
    expect(uirsToday(seed.GUARD_OTHER2_ID)).toEqual([o1.uir])
    expect(o1).toMatchObject({ status: 'pending', guardId: seed.GUARD_OTHER2_ID, storeId: other.id })
    expect(o1.uir.store_id).toBe(other.id)
    expect(o1.suggestionFields.length).toBeGreaterThan(0)
    expect(o1.dayUrl).toBe(`/dashboard/reports/securityassistant/uir/guards/${seed.GUARD_OTHER2_ID}/day/${TODAY}`)
    // incident time of day is early so it is never in the future on the run day
    expect(o1.uir.incident_date).toBe(phtLocalToIso(`${TODAY}T01:00`))
    expect(o1.queuePos).toBe(1) // first (only) pending UIR of the Other Clients queue; it does not shift the McDonalds positions
    expect(byKey('U9').queuePos).not.toBeNull()
  })

  // Gap c: Compliance rows come from the view in guard_id order (DISTINCT sort), so for "AI review first" to REORDER, the guard
  // with waiting suggestions must sort AFTER one without.
  // MUTATION: give GUARD_MCDO2_ID an id below the E2E guard's -> red.
  // MUTATION: make U9 all-unchanged (no suggestion) -> red.
  it('gap c: a second McDonalds guard has a start sound-off today and a pending UIR with suggestions, sorting after the unmarked E2E guard', () => {
    const u9 = byKey('U9')
    const g2 = seed.GUARD_MCDO2_ID
    expect(all.tables.employees.find((e) => e.id === g2)).toMatchObject({ employee_type: 'guard', status: 'on_duty' })
    expect(all.tables.guard_soundoffs.filter((o) => o.guard_id === g2)).toEqual([
      expect.objectContaining({ store_id: seed.STORE_ID, type: 'start', submitted_at: phtLocalToIso(`${TODAY}T06:00`) }),
    ])
    expect(u9).toMatchObject({ status: 'pending', guardId: g2, storeId: seed.STORE_ID, date: TODAY })
    expect(u9.suggestionFields.length).toBeGreaterThan(0)
    // the E2E guard (no UIR today, so unmarked) comes first in guard_id order, the marked one second
    expect(g2 > GUARD).toBe(true)
    // exactly one marked and one unmarked McDonalds guard on today's board
    const todayUirs = all.tables.guard_uirs.filter((u) => phtDateOf(u.incident_date) === TODAY && u.store_id === seed.STORE_ID)
    expect(todayUirs.map((u) => u.guard_id)).toEqual([g2])
  })

  it('the three extra guards are synthetic, fixture-owned, and carry no detachment', () => {
    expect(all.tables.employees).toHaveLength(3)
    for (const e of all.tables.employees) {
      expect(e.id.startsWith(seed.FIXTURE_PREFIX)).toBe(true)
      expect(e.full_name).toMatch(/^AI Fixture Guard /)
      expect(e.detachment_id).toBeUndefined()
    }
  })
})

describe('guards (refuse before any write: exit 2, no client, no fetch)', () => {
  const expectRefused = async (r: Promise<{ code: number; createClient: ReturnType<typeof vi.fn>; err: string }>, why: RegExp) => {
    const fetchSpy = vi.fn()
    vi.stubGlobal('fetch', fetchSpy)
    const res = await r
    expect(res.code).toBe(2)
    expect(res.err).toMatch(why)
    expect(res.createClient).not.toHaveBeenCalled()
    expect(fetchSpy).not.toHaveBeenCalled()
  }

  // MUTATION: remove the shared-port guard -> red.
  it.each([54321, 55321, 57301])('refuses shared stack port %i', async (port) => {
    await expectRefused(run([], { ...ENV, NEXT_PUBLIC_SUPABASE_URL: `http://127.0.0.1:${port}` }), /shared/i)
    await expectRefused(run(['--dry-run'], { ...ENV, NEXT_PUBLIC_SUPABASE_URL: `http://localhost:${port}` }), /shared/i)
    await expectRefused(run(['--clean'], { ...ENV, NEXT_PUBLIC_SUPABASE_URL: `http://127.0.0.1:${port}` }), /shared/i)
  })

  // The shared eaglewatch-pipeline stack (API 57301) used to pass: SHARED_PORTS held two ports and this worktree has no .verify config.
  // MUTATION: remove 57301 from SHARED_PORTS -> red (the refusal turns into the "no own stack" message instead of "shared").
  it('refuses the eaglewatch-pipeline port 57301 when every disk read returns nothing', async () => {
    const nothing = { readVerifyPorts: () => [] as number[], readOwnStack: () => ({ file: null, port: null }) }
    await expectRefused(run(['--dry-run'], { ...ENV, NEXT_PUBLIC_SUPABASE_URL: 'http://127.0.0.1:57301' }, nothing), /shared/i)
    await expectRefused(run([], { ...ENV, NEXT_PUBLIC_SUPABASE_URL: 'http://127.0.0.1:57301' }, nothing), /shared/i)
  })

  // MUTATION: check the own-stack match before the deny list (or skip the deny list when the own port matches) -> red.
  it('deny wins: a shared port is refused even if it equals the own-stack port', async () => {
    await expectRefused(run(['--dry-run'], { ...ENV, NEXT_PUBLIC_SUPABASE_URL: 'http://127.0.0.1:57301' }, { readOwnStack: () => ({ ...OWN_STACK, port: 57301 }) }), /shared/i)
    await expectRefused(run(['--dry-run'], ENV, { readOwnStack: () => OWN_STACK, readVerifyPorts: () => [OWN_PORT] }), /shared/i)
  })

  // MUTATION: drop the positive port === own-stack-port comparison -> red.
  it('refuses a local port that is not this worktree\'s own stack (e.g. another session\'s private stack 58621)', async () => {
    await expectRefused(run(['--dry-run'], { ...ENV, NEXT_PUBLIC_SUPABASE_URL: 'http://127.0.0.1:58621' }), /not this worktree's private stack/)
    await expectRefused(run(['--clean'], { ...ENV, NEXT_PUBLIC_SUPABASE_URL: 'http://localhost:58621' }), /58521/)
  })

  // MUTATION: flip the own-stack comparison to refuse the own port (port === ownStack.port) -> red.
  it('accepts the own-stack port', async () => {
    const res = await run(['--dry-run'])
    expect(res.code).toBe(0)
    expect(res.err).not.toMatch(/REFUSED/)
  })

  // MUTATION: treat a missing own-stack config (port null) as "no restriction" -> red.
  it.each([
    ['no config file', { file: '/wt/x.stack/supabase/config.toml', port: null }],
    ['no git worktree', { file: null, port: null }],
  ])('refuses when the own-stack config is missing or unreadable: %s', async (_label, own) => {
    await expectRefused(run(['--dry-run'], ENV, { readOwnStack: () => own }), /could not read this worktree's own private stack/)
    await expectRefused(run([], ENV, { readOwnStack: () => own }), /Refusing/)
  })

  // URL edge cases: WHATWG parsing decides the host and port; the guard must act on what is really contacted.
  // MUTATION: read the port from a regexp on the raw string (or default a missing port to the own port) -> red.
  it.each([
    ['trailing path, shared port', 'http://127.0.0.1:57301/rest/v1/', /shared/i],
    ['userinfo, shared port', 'http://svc:secret@127.0.0.1:54321', /shared/i],
    ['userinfo hiding another host', 'http://127.0.0.1:58521@evil.example', /local/i],
    ['127.1 shorthand, shared port', 'http://127.1:57301', /shared/i],
    ['127.1 shorthand, other private port', 'http://127.1:58621', /not this worktree's private stack/],
    ['IPv6 loopback', 'http://[::1]:58521', /local/i],
    ['no port (80)', 'http://127.0.0.1', /not this worktree's private stack/],
    ['no port, localhost https (443 => 80 fallback)', 'https://localhost', /not this worktree's private stack/],
  ])('URL edge case refused: %s', async (_label, url, why) => {
    await expectRefused(run(['--dry-run'], { ...ENV, NEXT_PUBLIC_SUPABASE_URL: url }), why)
  })

  it.each([
    ['trailing slash', 'http://127.0.0.1:58521/'],
    ['trailing path', 'http://127.0.0.1:58521/rest/v1'],
    ['127.1 shorthand (parsed to 127.0.0.1)', 'http://127.1:58521'],
    ['localhost', 'http://localhost:58521'],
  ])('URL edge case accepted for the own stack: %s', async (_label, url) => {
    expect((await run(['--dry-run'], { ...ENV, NEXT_PUBLIC_SUPABASE_URL: url })).code).toBe(0)
  })

  it('reads the [api] port of a config text, ignoring db / studio ports and comments', () => {
    const toml = '[api]\n# Port to use for the API URL.\nport = 58521\n[db]\nport = 58522\n'
    expect(seed.apiPortFromConfigToml(toml)).toBe(58521)
    expect(seed.apiPortFromConfigToml('[db]\nport = 58522\n')).toBeNull()
    expect(seed.apiPortFromConfigToml('')).toBeNull()
  })

  // MUTATION: ignore the ports read from .verify/supabase-workdir/supabase/config.toml -> red.
  it('refuses a port found in the pipeline verify workdir config', async () => {
    await expectRefused(run(['--dry-run'], ENV, { readVerifyPorts: () => [58521, 58522] }), /shared/i)
  })

  it('reads those ports from the workdir config text', () => {
    const toml = '[api]\nport = 55321\n[db]\nport = 55322\nshadow_port = 55320\n[studio]\n# port = 1\nport=55323\n'
    expect(seed.portsFromConfigToml(toml)).toEqual([55321, 55322, 55320, 55323])
  })

  // MUTATION: replace the exact hostname test with a prefix test -> red.
  it.each(['https://abcd.supabase.co', 'http://localhost.evil.com:58521', 'http://127.0.0.1.evil.com:58521', ''])(
    'refuses non-local URL %j', async (url) => {
      await expectRefused(run(['--dry-run'], { ...ENV, NEXT_PUBLIC_SUPABASE_URL: url }), /local/i)
    })

  // MUTATION: accept any ANTHROPIC_API_KEY -> red.
  it('refuses a real-looking ANTHROPIC_API_KEY, naming nothing of it', async () => {
    const res = await run(['--dry-run'], { ...ENV, ANTHROPIC_API_KEY: 'sk-ant-api03-REALLOOKING' })
    expect(res.code).toBe(2)
    expect(res.err).toMatch(/unset it/i)
    expect(res.err).not.toContain('REALLOOKING')
    expect(res.createClient).not.toHaveBeenCalled()
  })

  // MUTATION: drop the ANTHROPIC_API_KEY_UIR guard in checkTarget -> red.
  it('refuses a real-looking ANTHROPIC_API_KEY_UIR, naming nothing of it', async () => {
    const res = await run(['--dry-run'], { ...ENV, ANTHROPIC_API_KEY_UIR: 'sk-ant-api03-REALUIR' })
    expect(res.code).toBe(2)
    expect(res.err).toMatch(/ANTHROPIC_API_KEY_UIR.*unset it/i)
    expect(res.err).not.toContain('REALUIR')
    expect(res.createClient).not.toHaveBeenCalled()
    expect((await run(['--dry-run'], { ...ENV, ANTHROPIC_API_KEY_UIR: seed.STUB_API_KEY })).code).toBe(0)
  })

  it('accepts the literal stub key or no key', async () => {
    expect((await run(['--dry-run'], { ...ENV, ANTHROPIC_API_KEY: seed.STUB_API_KEY })).code).toBe(0)
    expect((await run(['--dry-run'], ENV)).code).toBe(0)
  })

  // MUTATION: allow --seed-unchecked without --pause-budget -> red.
  it('refuses --seed-unchecked unless --pause-budget comes with it', async () => {
    await expectRefused(run(['--seed-unchecked']), /pause-budget/)
    expect((await run(['--dry-run', '--seed-unchecked', '--pause-budget'])).code).toBe(0)
    expect((await run(['--dry-run', '--seed-unchecked', '--pause-budget', '--resume-budget'])).code).toBe(2)
  })

  it('refuses a missing service-role key or fixture owner ids, and unknown flags / switch values', async () => {
    expect((await run(['--dry-run'], { ...ENV, SUPABASE_SERVICE_ROLE_KEY: undefined })).code).toBe(2)
    expect((await run(['--dry-run'], { ...ENV, E2E_TEST_GUARD_ID: undefined })).code).toBe(2)
    expect((await run(['--bogus'])).code).toBe(2)
    expect((await run(['--dry-run', '--switches', 'maybe'])).code).toBe(2)
  })

  it('prints the target URL first', async () => {
    const res = await run(['--dry-run'], ENV, { stackLookup: () => 'ew-ai3d' })
    expect(res.err).toMatch(/http:\/\/127\.0\.0\.1:58521/)
    expect(res.err).toMatch(/ew-ai3d/)
  })
})

describe('no paid call', () => {
  // MUTATION: drop the ANTHROPIC_BASE_URL line from the printed env -> red.
  it('prints the dead-port base URL and the stub key for the render dev server', async () => {
    const res = await run(['--dry-run'])
    expect(res.err).toContain('ANTHROPIC_API_KEY=sk-ant-fixture-never-sent')
    expect(res.err).toContain('ANTHROPIC_BASE_URL=http://127.0.0.1:9')
  })

  // MUTATION: add an import of the Anthropic SDK to the script -> red.
  it('the script never imports the model SDK or calls fetch itself', () => {
    const src = readFileSync(SCRIPT, 'utf8')
    expect(src).not.toMatch(/@anthropic-ai/)
    expect(src).not.toMatch(/\bfetch\s*\(/)
    expect(src).not.toMatch(/lib\/ai-grammar\/(claude|review|budget)/)
  })
})

// A throwaway git repo `<tmp>/wt` with (optionally) its sibling private stack config `<tmp>/wt.stack/supabase/config.toml`, the shape
// readOwnStack() reads. The script is run by absolute path with cwd = that repo.
function tmpWorktree(apiPort: number | null) {
  const base = mkdtempSync(path.join(tmpdir(), 'ai-grammar-seed-'))
  const wt = path.join(base, 'wt')
  mkdirSync(wt)
  spawnSync('git', ['init', '-q', wt])
  if (apiPort !== null) {
    mkdirSync(path.join(base, 'wt.stack', 'supabase'), { recursive: true })
    writeFileSync(path.join(base, 'wt.stack', 'supabase', 'config.toml'), `[api]\nenabled = true\nport = ${apiPort}\n\n[db]\nport = ${apiPort + 1}\n`)
  }
  return wt
}
const runScript = (cwd: string, url: string, extra: string[] = ['--dry-run']) =>
  spawnSync(process.execPath, [SCRIPT, ...extra], {
    cwd, encoding: 'utf8', env: { PATH: process.env.PATH, ...ENV, NEXT_PUBLIC_SUPABASE_URL: url } as unknown as NodeJS.ProcessEnv,
  })

describe('real loader (subprocess, --dry-run --json)', () => {
  const dry = runScript(tmpWorktree(OWN_PORT), PRIVATE_URL, ['--dry-run', '--json'])

  // MUTATION: hard-code a 5-field list (no how_text) in the script instead of importing UIR_NARRATIVE_FIELDS -> red.
  // MUTATION: read the own-stack config from <toplevel> instead of <toplevel>.stack -> red (the real guard refuses).
  it('exits 0 with the own stack config on disk, and uses the repo UIR_NARRATIVE_FIELDS and PHT helpers', () => {
    expect(dry.status, dry.stderr).toBe(0)
    const j = JSON.parse(dry.stdout)
    expect(j.fields).toEqual([...UIR_NARRATIVE_FIELDS])
    // The script ran in a child process on the REAL clock; this process's Date may be shifted by VITEST_CLOCK_OFFSET_DAYS (time-bomb.yml).
    expect(j.today).toBe(phtDateOf(new Date(realWallClockNow()).toISOString()))
    expect(j.fixtures.map((f: { key: string }) => f.key)).toEqual(expect.arrayContaining(['U1', 'U6']))
    expect(j.deleteTables).toEqual(seed.DELETE_TABLES)
  })

  // MUTATION: remove the shared-port guard -> red.
  it('exits 2 for a shared port (real exit code), even with a stack config present', () => {
    expect(runScript(tmpWorktree(OWN_PORT), 'http://127.0.0.1:54321').status).toBe(2)
    expect(runScript(tmpWorktree(OWN_PORT), 'http://127.0.0.1:57301').status).toBe(2)
  })

  // MUTATION: treat a missing <wt>.stack config as no restriction -> red (the plain 58521 URL would pass).
  it('exits 2 when the worktree has no private stack config, or the URL is another stack\'s port', () => {
    const none = runScript(tmpWorktree(null), PRIVATE_URL)
    expect(none.status).toBe(2)
    expect(none.stderr).toMatch(/could not read this worktree's own private stack/)
    const other = runScript(tmpWorktree(OWN_PORT), 'http://127.0.0.1:58621')
    expect(other.status).toBe(2)
    expect(other.stderr).toMatch(/not this worktree's private stack/)
  })

  it('--print-delete-tables prints the comma list the SQL proof takes', () => {
    const r = spawnSync(process.execPath, [SCRIPT, '--print-delete-tables'], { cwd: ROOT, encoding: 'utf8', env: { PATH: process.env.PATH } as unknown as NodeJS.ProcessEnv })
    expect(r.status).toBe(0)
    expect(r.stdout.trim().split(',')).toEqual(seed.DELETE_TABLES)
  })
})

// ---- cleanup against a stand-in that enforces the real foreign keys ----------------------------------------------

type Row = Record<string, unknown>
const FK_EDGES: [child: string, col: string, parent: string, pcol: string][] = [
  ['uir_share_tokens', 'uir_id', 'guard_uirs', 'id'],
  ['ci_share_tokens', 'critical_incident_id', 'sa_critical_incidents', 'id'],
  ['ai_grammar_checks', 'run_id', 'ai_grammar_runs', 'id'],
  ['report_text_history', 'check_id', 'ai_grammar_checks', 'id'],
  ['ai_grammar_rejections', 'check_id', 'ai_grammar_checks', 'id'],
  ['ai_grammar_filing_decisions', 'check_id', 'ai_grammar_checks', 'id'],
  ['ai_grammar_filing_decisions', 'filing_token', 'ai_grammar_filing_tokens', 'token'],
  // real FKs are ON DELETE SET NULL; the stand-in enforces them as RESTRICT so the ORDER (store last) is what is tested
  ['guard_uirs', 'store_id', 'stores', 'id'],
  ['sa_critical_incidents', 'store_id', 'stores', 'id'],
  ['guard_soundoffs', 'store_id', 'stores', 'id'],
  // fixture-owned guards and the CI detachment: also RESTRICT in the stand-in so the order (employees / detachments last) is tested
  ['guard_uirs', 'guard_id', 'employees', 'id'],
  ['guard_soundoffs', 'guard_id', 'employees', 'id'],
  ['sa_critical_incidents', 'detachment_id', 'detachments', 'id'],
]
const pick = (r: Row, col: string): unknown => {
  const [a, b] = col.split('->>')
  return b === undefined ? r[col] : (r[a] as Row | null)?.[b]
}

function fakeDb(rows: Record<string, Row[]>) {
  const calls: string[] = []
  const client = {
    from(t: string) {
      rows[t] ??= []
      return {
        select: (_cols: string) => ({
          in: (col: string, vals: unknown[]) => Promise.resolve({ data: rows[t].filter((r) => vals.includes(pick(r, col))).map((r) => ({ ...r })), error: null }),
        }),
        delete: () => ({
          in: (col: string, vals: unknown[]) => {
            const gone = rows[t].filter((r) => vals.includes(pick(r, col)))
            for (const [child, ccol, parent, pcol] of FK_EDGES) {
              if (parent !== t) continue
              const hit = (rows[child] ?? []).find((c) => gone.some((g) => g[pcol] === c[ccol]))
              if (hit) return Promise.resolve({ error: { code: '23503', message: `FK ${child}.${ccol} -> ${parent}` } })
            }
            rows[t] = rows[t].filter((r) => !gone.includes(r))
            calls.push(`${t}:${col}`)
            return Promise.resolve({ error: null })
          },
        }),
      }
    },
  }
  return { client, calls, rows }
}

describe('cleanFixtures', () => {
  const built = build()
  const keys = seed.allFixtureKeys({ helpers, ids, todayPht: TODAY })

  function populated() {
    const SHARE = 'tok-share-1'
    const u1 = built.tables.guard_uirs[0].id as string
    const c1 = built.tables.ai_grammar_checks[0].id as string
    const rows: Record<string, Row[]> = {
      guard_uirs: [...built.tables.guard_uirs, { id: '11111111-0000-4000-8000-000000000001' }],
      ai_grammar_runs: [...built.tables.ai_grammar_runs, { id: '11111111-0000-4000-8000-0000000000a1', report_id: null }],
      ai_grammar_checks: [...built.tables.ai_grammar_checks, { id: 'c0c0c0c0-0000-4000-8000-000000000001', report_id: u1, run_id: built.tables.ai_grammar_runs[0].id }],
      report_text_history: [
        ...built.tables.report_text_history,
        { id: 9001, report_id: u1, check_id: null, source: 'manual' },        // an apply/reject/narrative edit during the render check: null check
        { id: 9002, report_id: '11111111-0000-4000-8000-000000000001', check_id: null, source: 'manual' }, // not ours
      ],
      ai_grammar_rejections: [{ check_id: c1 }, { check_id: 'c0c0c0c0-0000-4000-8000-000000000001' }],
      ai_grammar_filing_decisions: [],
      ai_grammar_filing_tokens: [],
      ai_grammar_apply_ops: [{ op_id: 'a', report_id: u1 }, { op_id: 'b', report_id: '11111111-0000-4000-8000-000000000001' }],
      uir_share_tokens: [{ token: SHARE, uir_id: u1 }],
      ci_share_tokens: [{ token: 'tok-ci-1', critical_incident_id: built.tables.sa_critical_incidents[0].id }],
      sa_critical_incidents: [...built.tables.sa_critical_incidents, { id: '11111111-0000-4000-8000-0000000000c1', store_id: null }],
      guard_soundoffs: [...built.tables.guard_soundoffs, { id: '11111111-0000-4000-8000-0000000000e1', store_id: null }],
      stores: [...built.tables.stores, { id: '11111111-0000-4000-8000-0000000000f1' }],
      employees: [...built.tables.employees, { id: '11111111-0000-4000-8000-0000000000a1' }],
      detachments: [...built.tables.detachments, { id: '11111111-0000-4000-8000-0000000000d1' }],
      audit_log: [
        { id: 'au1', resource_id: u1, metadata: {} },                              // single-row status change
        { id: 'au2', resource_id: SHARE, metadata: { uir_id: u1 } },               // share-link issued: resource_id is the TOKEN
        { id: 'au3', resource_id: 'someone-else', metadata: {} },
        { id: 'au4', resource_id: 'tok-rotated-away', metadata: { uir_id: u1 } },  // a regenerated link: its token row is gone, only metadata names the UIR
        { id: 'au5', resource_id: 'tok-ci-1', metadata: { critical_incident_id: built.tables.sa_critical_incidents[0].id } }, // a CI share link issued
        { id: 'au6', resource_id: 'tok-ci-gone', metadata: { critical_incident_id: built.tables.sa_critical_incidents[1].id } }, // a rotated CI link
      ],
    }
    // the unrelated rows reference nothing of ours
    return rows
  }

  // MUTATION: move ai_grammar_runs ahead of ai_grammar_checks in DELETE_PLAN -> red (FK violation).
  it('deletes children first and leaves nothing under the fixture ids, including rows made during use', async () => {
    const { client, rows } = fakeDb(populated())
    await seed.cleanFixtures(client, keys)
    expect(rows.guard_uirs.map((r) => r.id)).toEqual(['11111111-0000-4000-8000-000000000001'])
    expect(rows.ai_grammar_runs.map((r) => r.id)).toEqual(['11111111-0000-4000-8000-0000000000a1'])
    expect(rows.ai_grammar_checks).toEqual([])
    expect(rows.report_text_history.map((r) => r.id)).toEqual([9002])
    expect(rows.ai_grammar_rejections).toEqual([])
    expect(rows.ai_grammar_apply_ops.map((r) => r.op_id)).toEqual(['b'])
    expect(rows.uir_share_tokens).toEqual([])
    expect(rows.ci_share_tokens).toEqual([])
    expect(rows.audit_log.map((r) => r.id)).toEqual(['au3'])
    // CIs, sound-offs and the store go too; the unrelated look-alikes stay
    expect(rows.sa_critical_incidents.map((r) => r.id)).toEqual(['11111111-0000-4000-8000-0000000000c1'])
    expect(rows.guard_soundoffs.map((r) => r.id)).toEqual(['11111111-0000-4000-8000-0000000000e1'])
    expect(rows.stores.map((r) => r.id)).toEqual(['11111111-0000-4000-8000-0000000000f1'])
    // the fixture guards and the CI detachment go too, the look-alikes stay
    expect(rows.employees.map((r) => r.id)).toEqual(['11111111-0000-4000-8000-0000000000a1'])
    expect(rows.detachments.map((r) => r.id)).toEqual(['11111111-0000-4000-8000-0000000000d1'])
  })

  // MUTATION: delete the audit_log rows by resource_id only (drop the metadata uir_id pass) -> red.
  // MUTATION: drop the metadata critical_incident_id pass (or the ci_share_tokens token lookup in discover) -> red.
  it('removes share-link audit rows keyed by a token: a live one (token lookup) and a rotated-away one (metadata uir_id / critical_incident_id)', async () => {
    const { client, rows } = fakeDb(populated())
    await seed.cleanFixtures(client, keys)
    for (const id of ['au2', 'au4', 'au5', 'au6']) expect(rows.audit_log.some((r) => r.id === id), id).toBe(false)
  })

  // MUTATION: move 'employees' ahead of 'guard_uirs' / 'guard_soundoffs', or 'detachments' ahead of 'sa_critical_incidents' -> red (FK violation).
  // MUTATION: move 'stores' ahead of 'guard_uirs' / 'sa_critical_incidents' / 'guard_soundoffs' in DELETE_PLAN -> red (FK violation).
  it('deletes the fixture-owned store AFTER everything that points at it', async () => {
    const { client, calls } = fakeDb(populated())
    await seed.cleanFixtures(client, keys)
    const at = (t: string) => calls.findIndex((c) => c.startsWith(`${t}:`))
    expect(at('stores')).toBeGreaterThan(at('guard_uirs'))
    expect(at('stores')).toBeGreaterThan(at('sa_critical_incidents'))
    expect(at('stores')).toBeGreaterThan(at('guard_soundoffs'))
    expect(at('employees')).toBeGreaterThan(at('guard_uirs'))
    expect(at('employees')).toBeGreaterThan(at('guard_soundoffs'))
    expect(at('detachments')).toBeGreaterThan(at('sa_critical_incidents'))
  })

  it('is idempotent and chunks id lists below 100', async () => {
    const { client, calls } = fakeDb(populated())
    await seed.cleanFixtures(client, keys)
    await seed.cleanFixtures(client, keys)
    expect(calls.length).toBeGreaterThan(0)
    expect(seed.IN_CHUNK).toBeLessThan(100)
  })

  // MUTATION: swallow the delete error (treat error as success) -> red.
  it('throws when a delete fails (an audit_log that blocks DELETE stops the run; no trigger is disabled)', async () => {
    const { client } = fakeDb(populated())
    const real = client.from.bind(client)
    client.from = ((t: string) => {
      const q = real(t)
      if (t !== 'audit_log') return q
      return { ...q, delete: () => ({ in: () => Promise.resolve({ error: { code: '42501', message: 'permission denied for table audit_log' } }) }) }
    }) as typeof client.from
    await expect(seed.cleanFixtures(client, keys)).rejects.toThrow(/audit_log/)
  })

  // MUTATION: drop sa_critical_incidents (or ci_share_tokens) from the delete list -> red.
  it('lists every FK child of the five parent tables, plus the parents themselves, in DELETE_TABLES', () => {
    for (const t of ['ai_grammar_filing_decisions', 'ai_grammar_rejections', 'report_text_history', 'ai_grammar_apply_ops',
      'ai_grammar_checks', 'ai_grammar_runs', 'ai_grammar_filing_tokens', 'uir_share_tokens', 'ci_share_tokens', 'audit_log',
      'guard_uirs', 'sa_critical_incidents', 'guard_soundoffs', 'stores', 'employees', 'detachments']) expect(seed.DELETE_TABLES).toContain(t)
    const i = (t: string) => seed.DELETE_TABLES.indexOf(t)
    for (const [child, , parent] of FK_EDGES) expect(i(child), `${child} before ${parent}`).toBeLessThan(i(parent))
  })
})

// ---- a whole run against a recording stand-in: what is read, what is written ----------------------------------------------

type Op = { table: string; op: 'insert' | 'update' | 'delete' | 'upsert'; rows?: Row[] }
function recorder(shared: Record<string, Row[]>) {
  const rows: Record<string, Row[]> = { ...shared }
  const ops: Op[] = []
  const reads: string[] = []
  const client = {
    from(table: string) {
      const filters: [string, unknown[]][] = []
      let op: Op['op'] | 'select' = 'select'
      const matched = () => (rows[table] ?? []).filter((r) => filters.every(([c, vs]) => vs.includes(pick(r, c))))
      const b = {
        select: (_c?: string) => b,
        eq: (c: string, v: unknown) => { filters.push([c, [v]]); return b },
        in: (c: string, vs: unknown[]) => { filters.push([c, vs]); return b },
        maybeSingle: () => { reads.push(table); return Promise.resolve({ data: matched()[0] ?? null, error: null }) },
        insert: (r: Row[]) => { ops.push({ table, op: 'insert', rows: r }); (rows[table] ??= []).push(...r); return Promise.resolve({ error: null }) },
        upsert: (r: Row) => { ops.push({ table, op: 'upsert', rows: [r] }); return Promise.resolve({ error: null }) },
        update: (_p: Row) => { op = 'update'; return b },
        delete: () => { op = 'delete'; return b },
        then: (res: (v: { data: Row[]; error: null }) => unknown) => {
          if (op === 'select') { reads.push(table); return Promise.resolve({ data: matched().map((r) => ({ ...r })), error: null }).then(res) }
          ops.push({ table, op })
          if (op === 'delete') { const gone = matched(); rows[table] = (rows[table] ?? []).filter((r) => !gone.includes(r)) }
          return Promise.resolve({ data: [], error: null }).then(res)
        },
      }
      return b
    },
  }
  return { client, rows, ops, reads }
}

const SHARED_ROWS = (): Record<string, Row[]> => ({
  clients: [{ id: CLIENT, name: 'McDonalds' }, { id: OTHER_CLIENT, name: 'E2E Palette Client' }],
  employees: SAS.map((id) => ({ id })),
  detachments: [{ id: DET, client_id: null }],
})

describe('whole run against a recording stand-in', () => {
  const FIXTURE_TABLES = new Set([...seed.DELETE_TABLES, 'ai_grammar_switches', 'ai_grammar_budget'])

  // MUTATION: make seedFixtures also UPDATE detachments (e.g. set client_id) -> red.
  it('reads the clients and SA employees, writes ONLY fixture tables and fixture-owned rows, never the shared E2E rows', async () => {
    const rec = recorder(SHARED_ROWS())
    const res = await run(['--switches', 'pilot'], ENV, { createClient: () => rec.client })
    expect(res.code, res.err).toBe(0)
    expect(rec.reads).toEqual(expect.arrayContaining(['clients', 'employees']))
    for (const o of rec.ops) expect(FIXTURE_TABLES.has(o.table), `${o.op} ${o.table}`).toBe(true)
    for (const t of ['clients', 'profiles']) expect(rec.ops.some((o) => o.table === t)).toBe(false)
    // employees / detachments are written (the fixture guards and the CI detachment) - fixture ids only, inserts only
    for (const t of ['employees', 'detachments']) {
      for (const o of rec.ops.filter((x) => x.table === t && x.op !== 'delete')) {
        expect(o.op, t).toBe('insert')
        for (const r of o.rows ?? []) expect(String(r.id).startsWith(seed.FIXTURE_PREFIX), `${t} ${r.id}`).toBe(true)
      }
    }
    expect(rec.rows.clients).toEqual(SHARED_ROWS().clients)
    expect(rec.rows.detachments.filter((r) => !String(r.id).startsWith(seed.FIXTURE_PREFIX))).toEqual(SHARED_ROWS().detachments)
    expect(rec.rows.employees.filter((r) => !String(r.id).startsWith(seed.FIXTURE_PREFIX))).toEqual(SHARED_ROWS().employees)
    // both switches
    expect(rec.ops.filter((o) => o.table === 'ai_grammar_switches').map((o) => o.rows?.[0].key).sort()).toEqual(['ci_review', 'uir_review'])
    // parents before children
    const firstInsert = (t: string) => rec.ops.findIndex((o) => o.op === 'insert' && o.table === t)
    expect(firstInsert('detachments')).toBeLessThan(firstInsert('sa_critical_incidents'))
    expect(firstInsert('employees')).toBeLessThan(firstInsert('guard_soundoffs'))
    expect(firstInsert('employees')).toBeLessThan(firstInsert('guard_uirs'))
    expect(firstInsert('stores')).toBeLessThan(firstInsert('guard_soundoffs'))
    expect(firstInsert('stores')).toBeLessThan(firstInsert('guard_uirs'))
    expect(firstInsert('stores')).toBeLessThan(firstInsert('sa_critical_incidents'))
    expect(firstInsert('ai_grammar_runs')).toBeLessThan(firstInsert('ai_grammar_checks'))
    expect(firstInsert('ai_grammar_filing_tokens')).toBeLessThan(firstInsert('ai_grammar_filing_decisions'))
    expect(firstInsert('ai_grammar_checks')).toBeLessThan(firstInsert('ai_grammar_filing_decisions'))
    // the store inserted carries the looked-up client; the CIs use the E2E SAs
    expect(rec.rows.stores[0].client_id).toBe(CLIENT)
    expect(rec.rows.stores.find((r) => r.id === seed.OTHER_STORE_ID)?.client_id).toBe(OTHER_CLIENT)
    expect(rec.rows.detachments.find((r) => r.id === seed.DETACHMENT_ID)?.client_id).toBe(CLIENT)
    expect(new Set(rec.rows.sa_critical_incidents.map((r) => r.sa_id))).toEqual(new Set(SAS))
  })

  // MUTATION: insert every guard_uirs row in one mixed batch -> red (the fillers' created_at would blank the others' default).
  it('never mixes rows with different column lists in one insert (a filler has created_at, the others rely on the default)', async () => {
    const rec = recorder(SHARED_ROWS())
    await run([], ENV, { createClient: () => rec.client })
    const inserts = rec.ops.filter((o) => o.op === 'insert')
    for (const o of inserts) {
      const sigs = new Set((o.rows ?? []).map((r) => Object.keys(r).sort().join(',')))
      expect(sigs.size, o.table).toBe(1)
      expect((o.rows ?? []).length, o.table).toBeLessThanOrEqual(100)
    }
    expect(inserts.filter((o) => o.table === 'guard_uirs').length).toBeGreaterThanOrEqual(1)
    const built = build()
    expect(rec.rows.guard_uirs).toHaveLength(built.tables.guard_uirs.length)
  })

  // MUTATION: skip the client lookup error (seed with an undefined client) -> red.
  it('refuses to seed (before ANY write, cleanup included) when the McDonalds client, the Other Clients client or an E2E SA is missing', async () => {
    const noClient = recorder({ ...SHARED_ROWS(), clients: [] })
    const r1 = await run([], ENV, { createClient: () => noClient.client })
    expect(r1.code).toBe(1)
    expect(r1.err).toMatch(/McDonalds/)
    expect(noClient.ops).toEqual([])
    const noOther = recorder({ ...SHARED_ROWS(), clients: [{ id: CLIENT, name: 'McDonalds' }] })
    const r3 = await run([], ENV, { createClient: () => noOther.client })
    expect(r3.code).toBe(1)
    expect(r3.err).toMatch(/E2E Palette Client/)
    expect(noOther.ops).toEqual([])
    const noSa = recorder({ ...SHARED_ROWS(), employees: [{ id: SAS[0] }] })
    const r2 = await run([], ENV, { createClient: () => noSa.client })
    expect(r2.code).toBe(1)
    expect(r2.err).toMatch(/Security Assistant/)
    expect(noSa.ops).toEqual([])
  })

  it('--clean needs neither lookup, deletes only fixture tables and leaves the shared rows alone', async () => {
    const rec = recorder({})
    const res = await run(['--clean'], ENV, { createClient: () => rec.client })
    expect(res.code, res.err).toBe(0)
    expect(rec.reads).not.toContain('clients')
    for (const o of rec.ops) { expect(o.op).toBe('delete'); expect(seed.DELETE_TABLES).toContain(o.table) }
  })

  it('a dry run makes no client at all', async () => {
    const res = await run(['--dry-run'])
    expect(res.code).toBe(0)
    expect(res.createClient).not.toHaveBeenCalled()
    expect(res.out).toMatch(/Approved page/)
    expect(res.out).toMatch(/Compliance page/)
    expect(res.out).toMatch(/SA coaching: .*\/stats\/sa\//)
  })
})

describe('FK inventory SQL (runs on the private stack, not here)', () => {
  const sql = readFileSync(SQL, 'utf8')

  // MUTATION: remove sa_critical_incidents from the SQL's parent list -> red.
  it('queries pg_constraint for the five parent tables and takes the delete list from the script', () => {
    expect(sql).toMatch(/pg_constraint/)
    for (const t of ['ai_grammar_checks', 'ai_grammar_runs', 'ai_grammar_filing_tokens', 'guard_uirs', 'sa_critical_incidents']) {
      expect(sql, t).toContain(`'public.${t}'`)
    }
    expect(sql).toMatch(/:'delete_tables'/)
    expect(sql).toMatch(/audit_log/)
  })

  // MUTATION: remove 'public.stores' / 'public.guard_soundoffs' from the SQL's blocking-FK parent list -> red.
  it('also checks the fixture-owned stores and sound-offs for blocking (NO ACTION / RESTRICT) FK children', () => {
    expect(sql).toMatch(/array\['public\.stores'::regclass, 'public\.guard_soundoffs'::regclass\]/)
    expect(sql).toMatch(/confdeltype in \('a', 'r'\)/)
  })

  // MUTATION: remove 'public.detachments' from the SQL's employees / detachments parent list -> red.
  it('also checks the fixture-owned employees and detachments: blocking-FK children outside the delete list hold no fixture row', () => {
    expect(sql).toMatch(/array\['public\.employees'::regclass, 'public\.detachments'::regclass\]/)
    expect(sql).toMatch(/<> all \(v_listed\)/)
    expect(sql).toMatch(/e3d00000-0000-4000-8000-%/)
    const counts = readFileSync(path.join(ROOT, 'scripts/render-fixtures/ai-grammar-counts.sql'), 'utf8')
    for (const t of ['employees', 'detachments', 'stores', 'guard_soundoffs']) expect(counts, t).toMatch(new RegExp(`select '${t}', count\\(\\*\\) from public\\.${t} `))
  })
})
