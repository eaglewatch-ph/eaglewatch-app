// scripts/render-fixtures/ai-grammar-seed.mjs
//
// Committed LOCAL render fixtures for the AI grammar pages (PR 3d-1 UIR fixtures, PR 3d-2 U8 / bulk / CI + client and store).
// Seeds a PRIVATE local Supabase stack only and never causes a model call: every ordinary fixture carries a cached check
// for every narrative field, the one UNCHECKED fixture (U7) is only seeded together with a paused budget, and the printed
// dev-server env points the SDK at a closed local port. Usage, flags and the fixture table: scripts/render-fixtures/README.md.
//
//   source <worktree>.stack/env.sh
//   node scripts/render-fixtures/ai-grammar-seed.mjs [--switches pilot|on] [--pause-budget | --resume-budget]
//        [--seed-unchecked] [--dry-run [--json]] | --clean | --print-delete-tables
//
// Guards (all refuse with exit 2 BEFORE any network / DB call): the URL must be a local host whose port is THIS worktree's
// own private stack's [api] port (read from <worktree>.stack/supabase/config.toml; unreadable => refuse) and NOT a shared
// stack's (deny list: 54321 / 55321 / 57301, or any port in .verify/supabase-workdir/supabase/config.toml; deny wins), and
// ANTHROPIC_API_KEY (and the optional ANTHROPIC_API_KEY_UIR), when set, must be the literal stub below. Re-running is safe: every run first deletes the fixture
// rows (children first), then re-seeds.
//
// Shared E2E rows are NEVER modified: the Approved and Compliance pages get their client through a fixture-owned store
// (stores.client_id = the McDonalds client, found by name) that the UIRs and start sound-offs point at; the CI pages scope by
// the client of the CI's DETACHMENT, so the CIs sit on a fixture-owned detachment under McDonalds; the Other Clients section
// gets a second fixture-owned store under the E2E seed's ordinary "E2E Palette Client" (read by name, never written); the
// extra Compliance rows belong to three fixture-owned guard employees. The CI fixtures borrow the E2E seed's Security
// Assistant employees as sa_id (read, not written). Deleting the fixture-owned rows is the whole undo.
import { register } from 'node:module'
import { createHash } from 'node:crypto'
import { execFileSync } from 'node:child_process'
import { existsSync, readFileSync, readdirSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { createClient } from '@supabase/supabase-js'
import { isLocalSupabaseUrl } from '../../e2e/fixtures/local-url.mjs'

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..')

export const FIXTURE_PREFIX = 'e3d00000-0000-4000-8000-'
export const STUB_API_KEY = 'sk-ant-fixture-never-sent'
export const DEAD_BASE_URL = 'http://127.0.0.1:9'
/** e2e-ci (54321, 55321) and the eaglewatch-pipeline verify stack (57301). Defence in depth: the positive own-stack check
 *  below is the real guard; a port in this list is refused even if it somehow matched. */
export const SHARED_PORTS = [54321, 55321, 57301]
/** Never send 100+ ids in one .in() (CLAUDE.md hard rule). */
export const IN_CHUNK = 50
const UIR_BASE = '/dashboard/reports/securityassistant/uir'

// ---- ids + hashing ---------------------------------------------------------------------------------------------------

/** Deterministic fixture uuid: prefix + 2-hex class + 10-hex serial. Classes: 01 UIR, 02 check, 03 run, 04 CI, 05 filing token,
 *  06 op, 10 store, 11 sound-off, 12 detachment, 13 guard employee. */
export function fixtureId(cls, n) {
  return `${FIXTURE_PREFIX}${cls.toString(16).padStart(2, '0')}${n.toString(16).padStart(10, '0')}`
}

/** sha256 hex of the EXACT text — byte-equal to lib/ai-grammar textHash (no trimming, no newline normalisation). That
 *  module imports 'server-only', which plain node cannot load, so the one-liner is repeated here and a unit test pins it. */
export function hashText(text) {
  return createHash('sha256').update(text, 'utf8').digest('hex')
}

// ---- synthetic narrative text -----------------------------------------------------------------------------------------
// Per field: [text with errors, corrected text, categories]. Invented sentences only.

const CORPUS = {
  who_text: [
    ['guard Dela Cruz and two visitor at the lobby', 'Guard Dela Cruz and two visitors at the lobby.', ['grammar']],
    ['Mr. Santos the tenant and his driver', 'Mr. Santos, the tenant, and his driver.', ['punctuation_capitalisation']],
    ['sec guard on duty Reyes and the janitor', 'Security guard on duty Reyes and the janitor.', ['word_choice']],
    ['two delivery rider from the courier', 'Two delivery riders from the courier.', ['grammar']],
  ],
  what_text: [
    ['A visitor enter the building without logging in the logbook.', 'A visitor entered the building without logging in the logbook.', ['grammar']],
    ['The gate barrier was left open durring the shift change.', 'The gate barrier was left open during the shift change.', ['spelling']],
    ['Guard arived late and the post was unmanned for ten minutes.', 'Guard arrived late and the post was unmanned for ten minutes.', ['spelling']],
    ['Nagkaroon ng alarm at the parking area but no intruder was found.', 'There was an alarm at the parking area, but no intruder was found.', ['taglish_translation', 'punctuation_capitalisation']],
  ],
  where_text: [
    ['main lobby near the elevator', 'Main lobby near the elevator.', ['punctuation_capitalisation']],
    ['Parking area basement 2', 'Parking area, basement 2.', ['punctuation_capitalisation']],
    ['at the back gate beside of the loading bay', 'At the back gate beside the loading bay.', ['grammar']],
    ['guard post number 3', 'Guard post number 3.', ['punctuation_capitalisation']],
  ],
  why_text: [
    ['The guard was not aware of the new visitor policy.', 'The guard was unaware of the new visitor policy.', ['word_choice']],
    ['There is no replacement guard avaliable that night.', 'There was no replacement guard available that night.', ['spelling', 'grammar']],
    ['The lock was defective since last week.', 'The lock has been defective since last week.', ['grammar']],
    ['Instructions was not clear to the new guard.', 'Instructions were not clear to the new guard.', ['grammar']],
  ],
  how_text: [
    ['The guard stopped the visitor and ask for an ID.', 'The guard stopped the visitor and asked for an ID.', ['grammar']],
    ['It was discoverd during the routine round at 2 AM.', 'It was discovered during the routine round at 2 AM.', ['spelling']],
    ['The supervisor was call and he arrive after twenty minutes.', 'The supervisor was called and arrived after twenty minutes.', ['grammar']],
    ['CCTV footage was review by the control room.', 'CCTV footage was reviewed by the control room.', ['grammar']],
  ],
  // CI-only fields
  when_text: [
    ['around 10 in the morning on tuesday', 'Around 10 in the morning on Tuesday.', ['punctuation_capitalisation']],
    ['the night before at about 11 PM', 'The night before, at about 11 PM.', ['punctuation_capitalisation']],
    ['durring the 2 PM shift change', 'During the 2 PM shift change.', ['spelling']],
  ],
  investigation_result: [
    ['The CCTV show that the visitor enter without a pass.', 'The CCTV shows that the visitor entered without a pass.', ['grammar']],
    ['Investigation confirm that the guard was late by ten minutes.', 'Investigation confirmed that the guard was late by ten minutes.', ['grammar']],
    ['No wrongdoing was found, the lock simply faild.', 'No wrongdoing was found; the lock simply failed.', ['spelling', 'punctuation_capitalisation']],
  ],
  recommendation: [
    ['Replace the lock and remind all guard of the visitor policy.', 'Replace the lock and remind all guards of the visitor policy.', ['grammar']],
    ['We recomend a second guard on the night shift.', 'We recommend a second guard on the night shift.', ['spelling']],
    ['Conduct a refresher training for the new guards asap.', 'Conduct a refresher training for the new guards as soon as possible.', ['word_choice']],
  ],
  actions_taken: [
    ['Visitor was log and escorted outside the building.', 'The visitor was logged and escorted outside the building.', ['grammar']],
    ['Reported to the supervisor immediatly.', 'Reported to the supervisor immediately.', ['spelling']],
    ['The gate was close and the lock was replace.', 'The gate was closed and the lock was replaced.', ['grammar']],
    ['Guard was remind of the policy and sign a coaching form.', 'The guard was reminded of the policy and signed a coaching form.', ['grammar']],
  ],
}

// ---- fixture sets ------------------------------------------------------------------------------------------------------
// A fixture-set table keyed by name; a set has a `kind` ('uir' default, or 'ci') and a specs(fields, ctx) function.
// plan[field]: 'unchanged' (cached check, no suggestion) | 'suggest' (cached check WITH a suggestion) | 'applied'
// (the suggestion was accepted: text moved to the corrected form, ai_approved history) | 'none' (no check at all).
// Spec extras: `stage: 'filing'` (U8: the checks are FILING-stage - run stage 'filing', check.filing_token set, report_id
// bound - and `keep` names the fields with a "Keep mine" decision row), `guardId` / `storeId` (UIR: another fixture-owned guard /
// store than the default pair), `at` (PHT time of day of the incident, default 10:00), `createdAt` (UIR created_at, which orders the pending
// queue; the others get the column default = newest), `sa` (CI: index into ids.saIds).
// There is deliberately no newline-only suggestion mode: prod compares newline-insensitively and stores suggestions through
// matchNewlines (lib/ai-grammar/prompt.ts), so a check whose only difference is line-break style can never exist.

const allFields = (fields, value) => Object.fromEntries(fields.map((f) => [f, value]))

/** Filler pending UIRs for the whole-section filter + paging, and which of them (0-based) carry a suggestion. The pending queue
 *  is created_at DESC and the ordinary pending fixtures (U1-U4, U8) sort first, so these land well past queue position 70. */
export const BULK_COUNT = 135
export const BULK_MATCHES = {
  75: { what_text: 'suggest' },
  90: { why_text: 'suggest', how_text: 'suggest' },
  110: { actions_taken: 'suggest' },
}
/** Start sound-offs of the fixture guard, as days ago: today (a Compliance shortfall: no UIR today) and U1's day (compliant). */
export const SOUNDOFF_AGOS = [0, 2]
/** Fixed ids of the infrastructure rows. */
export const STORE_ID = fixtureId(0x10, 1)
const STORE_NAME = 'AI Grammar Fixture Store'
/** The Other Clients store (client = OTHER_CLIENT_NAME, which owns no UIR section, so it lands in the catch-all section). */
export const OTHER_STORE_ID = fixtureId(0x10, 2)
const OTHER_STORE_NAME = 'AI Grammar Fixture Store (Other Client)'
/** The CI pages scope by detachments.client_id (ci_stats joins the CI's detachment to its client), and the shared E2E
 *  detachment has no client, so the CIs sit on this fixture-owned detachment under the McDonalds client. */
export const DETACHMENT_ID = fixtureId(0x12, 1)
const DETACHMENT_NAME = 'AI Grammar Fixture Detachment'
/** Fixture-owned guard employees (synthetic; no detachment, so no roster headcount changes). Sorted so that, in the unordered
 *  Compliance list, the guard WITH waiting AI suggestions comes after the one without (the E2E guard 'e2e0...' < 'e3d0...'). */
export const GUARD_MCDO2_ID = fixtureId(0x13, 1)   // McDonalds section: start sound-off today + one pending UIR today WITH suggestions
export const GUARD_OTHER1_ID = fixtureId(0x13, 2)  // Other Clients section: start sound-off today, NO UIR (a "No UIR" row)
export const GUARD_OTHER2_ID = fixtureId(0x13, 3)  // Other Clients section: start sound-off today + one pending UIR today WITH suggestions
const FIXTURE_GUARDS = [
  { id: GUARD_MCDO2_ID, name: 'AI Fixture Guard McDonalds Two', code: 'AIFX-G-0001' },
  { id: GUARD_OTHER1_ID, name: 'AI Fixture Guard Other One', code: 'AIFX-G-0002' },
  { id: GUARD_OTHER2_ID, name: 'AI Fixture Guard Other Two', code: 'AIFX-G-0003' },
]
/** The shared E2E seed's Security Assistant employees (read as sa_id, never written): E2E Security Assistant, E2E Peer SA, E2E Palette SA. */
export const E2E_SA_IDS = [
  'e2e0e3b0-0000-4000-8000-00000000000a',
  'e2e0e3b0-0000-4000-8000-00000000000b',
  'e2e0e3b0-0000-4000-8000-0000000000f1',
]
/** The client the fixture store belongs to; the UIR Approved / Compliance pages of that section render the fixtures. */
export const FIXTURE_CLIENT_NAME = 'McDonalds'
/** The E2E seed's ordinary client (neither McDonalds nor Planet Sports): read by name, never written. */
export const OTHER_CLIENT_NAME = 'E2E Palette Client'
const CI_BASE = '/dashboard/reports/securityassistant/critical-incident'
const OTHER_UIR_BASE = '/dashboard/reports/securityassistant/other-clients/uir'

export const FIXTURE_SETS = {
  core: {
    label: 'U1-U6: the ordinary render fixtures',
    default: true,
    specs: (fields) => [
      { key: 'U1', u: 1, label: 'pending - suggestions on WHAT + ACTIONS TAKEN', status: 'pending', ago: 2,
        plan: { ...allFields(fields, 'unchanged'), what_text: 'suggest', actions_taken: 'suggest' } },
      { key: 'U2', u: 2, label: 'pending - suggestions on every field incl. HOW', status: 'pending', ago: 3,
        plan: allFields(fields, 'suggest') },
      { key: 'U3', u: 3, label: 'pending - all checks unchanged ("no corrections needed")', status: 'pending', ago: 4,
        plan: allFields(fields, 'unchanged') },
      { key: 'U4', u: 4, label: 'pending - CRLF text; one real fix on CRLF text (WHAT); WHERE unchanged on CRLF text', status: 'pending', ago: 5, crlf: true,
        plan: { ...allFields(fields, 'unchanged'), what_text: 'suggest' } },
      { key: 'U5', u: 5, label: 'sent back for revision (WHY has a suggestion)', status: 'for_revision', ago: 6,
        plan: { ...allFields(fields, 'unchanged'), why_text: 'suggest' } },
      { key: 'U6', u: 6, label: 'approved - WHAT + ACTIONS TAKEN accepted from AI (Approved dashboard)', status: 'approved', ago: 7,
        plan: { ...allFields(fields, 'unchanged'), what_text: 'applied', actions_taken: 'applied' } },
    ],
  },
  rates: {
    label: 'R1-R5: checked UIRs so the guard crosses the >= 5 checked rates threshold',
    default: true,
    specs: (fields) => [
      { key: 'R1', u: 21, label: 'approved - checked, no corrections', status: 'approved', ago: 8, plan: allFields(fields, 'unchanged') },
      { key: 'R2', u: 22, label: 'approved - proposed on WHAT, not accepted', status: 'approved', ago: 9,
        plan: { ...allFields(fields, 'unchanged'), what_text: 'suggest' } },
      { key: 'R3', u: 23, label: 'approved - WHERE accepted from AI', status: 'approved', ago: 10,
        plan: { ...allFields(fields, 'unchanged'), where_text: 'applied' } },
      { key: 'R4', u: 24, label: 'approved - proposed on HOW + WHY', status: 'approved', ago: 11,
        plan: { ...allFields(fields, 'unchanged'), how_text: 'suggest', why_text: 'suggest' } },
      { key: 'R5', u: 25, label: 'approved - checked, no corrections', status: 'approved', ago: 12, plan: allFields(fields, 'unchanged') },
    ],
  },
  filing: {
    label: 'U8: pending, FILING-stage checks only + a "Keep mine" decision (appears in the AI suggestions filter)',
    default: true,
    specs: (fields) => [
      { key: 'U8', u: 8, label: 'pending - filing-stage checks only; guard kept their own WHAT + WHY', status: 'pending', ago: 1,
        stage: 'filing', keep: ['what_text', 'why_text'],
        plan: { ...allFields(fields, 'unchanged'), what_text: 'suggest', why_text: 'suggest' } },
    ],
  },
  bulk: {
    label: `F001-F${BULK_COUNT}: filler pending UIRs (whole-section filter + paging); matches only past queue position 70`,
    default: true,
    specs: (fields, { todayPht, addDaysPHT, phtLocalToIso }) => Array.from({ length: BULK_COUNT }, (_, i) => ({
      key: `F${String(i + 1).padStart(3, '0')}`, u: 100 + i, label: 'filler pending UIR', status: 'pending',
      ago: 13 + (i % 17), bulk: true,
      // strictly descending in i (24 per day, hour 23 down to 00), all at least a day old: they queue behind U1-U4 / U8
      createdAt: phtLocalToIso(`${addDaysPHT(todayPht, -(1 + Math.floor(i / 24)))}T${String(23 - (i % 24)).padStart(2, '0')}:00`),
      plan: { ...allFields(fields, 'unchanged'), ...(BULK_MATCHES[i] ?? {}) },
    })),
  },
  compliance: {
    label: 'U9 / O1: pending UIRs today with suggestions, for the Compliance "AI review" marker and "AI review first" sort',
    default: true,
    specs: (fields) => [
      // McDonalds section: the E2E guard has a start sound-off today and no UIR ("No UIR", unmarked); this guard has one UIR today
      // with suggestions ("Shortfall", marked). Default order is guard_id ascending, so "AI review first" moves this row to the top.
      { key: 'U9', u: 9, label: 'pending - today, second Compliance guard (McDonalds), suggestions on WHAT + HOW', status: 'pending', ago: 0, at: '01:00',
        guardId: GUARD_MCDO2_ID,
        plan: { ...allFields(fields, 'unchanged'), what_text: 'suggest', how_text: 'suggest' } },
      // Other Clients section: one guard with no UIR today, one with this UIR (suggestions on WHY + ACTIONS TAKEN).
      { key: 'O1', u: 10, label: 'pending - today, Other Clients store, suggestions on WHY + ACTIONS TAKEN', status: 'pending', ago: 0, at: '01:00',
        guardId: GUARD_OTHER2_ID, storeId: OTHER_STORE_ID,
        plan: { ...allFields(fields, 'unchanged'), why_text: 'suggest', actions_taken: 'suggest' } },
    ],
  },
  ci: {
    kind: 'ci',
    label: 'C1-C11: resolved critical incidents of three SAs (3, 6 and exactly 2 CIs) for the per-SA stats columns and coaching page',
    default: true,
    specs: (fields) => {
      const base = allFields(fields, 'unchanged')
      return [
        // SA 0: 3 CIs
        { key: 'C1', u: 51, sa: 0, label: 'pending review - suggestions on WHAT + Result of Investigation', status: 'pending', ago: 2,
          plan: { ...base, what_text: 'suggest', investigation_result: 'suggest' } },
        { key: 'C2', u: 52, sa: 0, label: 'pending review - all checks unchanged', status: 'pending', ago: 4, plan: base },
        { key: 'C3', u: 53, sa: 0, label: 'approved - WHAT accepted from AI', status: 'approved', ago: 6,
          plan: { ...base, what_text: 'applied' } },
        // SA 1: 6 CIs
        { key: 'C4', u: 54, sa: 1, label: 'pending review - suggestion on Recommendation', status: 'pending', ago: 3,
          plan: { ...base, recommendation: 'suggest' } },
        { key: 'C5', u: 55, sa: 1, label: 'pending review - all checks unchanged', status: 'pending', ago: 5, plan: base },
        { key: 'C6', u: 56, sa: 1, label: 'approved - Actions Taken accepted, WHY proposed', status: 'approved', ago: 7,
          plan: { ...base, actions_taken: 'applied', why_text: 'suggest' } },
        { key: 'C7', u: 57, sa: 1, label: 'pending review - suggestions on every field', status: 'pending', ago: 9, plan: allFields(fields, 'suggest') },
        { key: 'C8', u: 58, sa: 1, label: 'approved - WHAT + Result of Investigation accepted', status: 'approved', ago: 11,
          plan: { ...base, what_text: 'applied', investigation_result: 'applied' } },
        { key: 'C9', u: 59, sa: 1, label: 'pending review - all checks unchanged', status: 'pending', ago: 13, plan: base },
        // SA 2: exactly 2 CIs (counts, not percentages)
        { key: 'C10', u: 60, sa: 2, label: 'pending review - suggestion on WHAT', status: 'pending', ago: 8,
          plan: { ...base, what_text: 'suggest' } },
        { key: 'C11', u: 61, sa: 2, label: 'approved - Recommendation accepted from AI', status: 'approved', ago: 10,
          plan: { ...base, recommendation: 'applied' } },
      ]
    },
  },
  unchecked: {
    label: 'U7: pending with NO checks (a real "needs_check"); only with --pause-budget',
    default: false,
    specs: (fields) => [
      { key: 'U7', u: 7, label: 'pending - UNCHECKED, budget paused ("Check again while paused")', status: 'pending', ago: 1,
        plan: allFields(fields, 'none') },
    ],
  },
}
export const DEFAULT_SETS = Object.entries(FIXTURE_SETS).filter(([, s]) => s.default).map(([k]) => k)

function pairOf(field, u, i, offset = 0) {
  return CORPUS[field][(u + i + offset) % CORPUS[field].length]
}

/** @returns the fixtures of the named sets, plus the flat insert rows per table.
 *  ids: { guardId, detachmentId, adminUserId, clientId (the fixture store's client), otherClientId (the Other Clients store's client), saIds (3 SA employee ids; ci set only) }. */
export function buildFixtures({ helpers, ids, todayPht, sets = DEFAULT_SETS }) {
  const { addDaysPHT, phtLocalToIso, UIR_NARRATIVE_FIELDS, CI_NARRATIVE_FIELDS, crlfNewlines } = helpers
  const tables = {
    detachments: [], employees: [], stores: [], guard_soundoffs: [], guard_uirs: [], sa_critical_incidents: [], ai_grammar_runs: [], ai_grammar_filing_tokens: [],
    ai_grammar_checks: [], ai_grammar_filing_decisions: [], report_text_history: [],
  }
  const fixtures = []

  // The fixture-owned stores: carry the client (so a UIR's / sound-off's client derives from it) and nothing else (no
  // detachment: that would make trg_sync_sa_store_assignments_store write sa_store_assignments rows).
  tables.stores.push({ id: STORE_ID, name: STORE_NAME, area: 'AI Grammar Fixtures', client_id: ids.clientId })
  tables.stores.push({ id: OTHER_STORE_ID, name: OTHER_STORE_NAME, area: 'AI Grammar Fixtures', client_id: ids.otherClientId })
  // The CIs' detachment (see DETACHMENT_ID) and the three extra Compliance guards.
  tables.detachments.push({ id: DETACHMENT_ID, name: DETACHMENT_NAME, area: 'NCR', city: 'Pasig', status: 'operational', client_id: ids.clientId })
  for (const g of FIXTURE_GUARDS) {
    tables.employees.push({ id: g.id, full_name: g.name, employee_type: 'guard', status: 'on_duty', guard_code: g.code })
  }
  const startSoundoff = (n, guardId, storeId, ago) => tables.guard_soundoffs.push({
    id: fixtureId(0x11, n), guard_id: guardId, submitted_by: ids.adminUserId, store_id: storeId, detachment_id: ids.detachmentId,
    shift: 'DS', type: 'start', submitted_at: phtLocalToIso(`${addDaysPHT(todayPht, -ago)}T06:00`),
  })
  SOUNDOFF_AGOS.forEach((ago, n) => startSoundoff(n + 1, ids.guardId, STORE_ID, ago))
  startSoundoff(3, GUARD_MCDO2_ID, STORE_ID, 0)
  startSoundoff(4, GUARD_OTHER1_ID, OTHER_STORE_ID, 0)
  startSoundoff(5, GUARD_OTHER2_ID, OTHER_STORE_ID, 0)

  for (const setName of sets) {
    const set = FIXTURE_SETS[setName]
    if (!set) throw new Error(`unknown fixture set: ${setName}`)
    const kind = set.kind ?? 'uir'
    const fields = kind === 'ci' ? CI_NARRATIVE_FIELDS : UIR_NARRATIVE_FIELDS
    if (kind === 'ci' && !(ids.saIds?.length >= 3)) throw new Error('the ci set needs ids.saIds (3 Security Assistant employee ids)')
    for (const spec of set.specs(fields, { todayPht, addDaysPHT, phtLocalToIso })) {
      const reportId = fixtureId(kind === 'ci' ? 0x04 : 0x01, spec.u)
      const filingToken = spec.stage === 'filing' ? fixtureId(0x05, spec.u) : null
      const date = addDaysPHT(todayPht, -spec.ago)
      const guardId = spec.guardId ?? ids.guardId
      const compose = (a, b) => (spec.crlf ? crlfNewlines(`${a}\n${b}`) : a)
      const initial = {}
      const final = {}
      const checkDefs = []
      const historyDefs = []

      fields.forEach((field, i) => {
        const mode = spec.plan[field]
        const [bad, good, categories] = pairOf(field, spec.u, i)
        const [bad2, good2] = pairOf(field, spec.u, i, 1)
        const badText = compose(bad, bad2)
        const goodText = compose(good, good2)
        const baseNum = spec.u * 100 + i * 10
        if (mode === 'none') { initial[field] = badText; return }
        if (mode === 'unchanged') {
          initial[field] = goodText
          checkDefs.push({ n: baseNum, field, text: goodText, suggested: goodText, categories: [] })
        } else if (mode === 'suggest') {
          initial[field] = badText
          checkDefs.push({ n: baseNum, field, text: badText, suggested: goodText, categories, keep: (spec.keep ?? []).includes(field) })
        } else if (mode === 'applied') {
          initial[field] = badText
          final[field] = goodText
          checkDefs.push({ n: baseNum, field, text: badText, suggested: goodText, categories })
          // The text now reads as the corrected form; a cached unchanged check on it keeps every field "checked" even if
          // the latest-history shortcut ever changed (a stray model call is the one thing these fixtures must not allow).
          checkDefs.push({ n: baseNum + 1, field, text: goodText, suggested: goodText, categories: [] })
          historyDefs.push({ field, baseNum, oldText: badText, newText: goodText })
        } else {
          throw new Error(`unknown plan mode ${mode} for ${spec.key}.${field}`)
        }
      })

      const runId = fixtureId(0x03, spec.u)
      const hasChecks = checkDefs.length > 0
      const runs = hasChecks ? [{
        id: runId, kind, report_id: reportId, model: 'fixture-never-called', field_count: fields.length, input_tokens: 0,
        output_tokens: 0, cost_usd: 0, cost_uncertain: false, latency_ms: 0, outcome: 'ok', requested_by: ids.adminUserId,
        stage: filingToken ? 'filing' : 'review', filing_token: filingToken,
      }] : []
      const checks = checkDefs.map((c) => ({
        id: fixtureId(0x02, c.n), kind, report_id: reportId, field: c.field, source_hash: hashText(c.text), original_text: c.text,
        suggested_text: c.suggested, drift_flags: [], categories: c.categories, run_id: runId, filing_token: filingToken,
      }))
      const filingTokens = filingToken ? [{ token: filingToken, kind, actor: ids.adminUserId, report_id: reportId }] : []
      // "Keep mine": the writer saw the suggestion and kept their own text (saved text = the check's original text).
      const decisions = checkDefs.filter((c) => c.keep).map((c) => ({
        check_id: fixtureId(0x02, c.n), kind, filing_token: filingToken, decided_by: ids.adminUserId, choice: 'keep',
        final_text: c.text, final_hash: hashText(c.text), history_written: false,
      }))
      const history = historyDefs.map((h) => ({
        kind, report_id: reportId, field: h.field, old_text: h.oldText, new_text: h.newText, new_hash: hashText(h.newText),
        rev: 1, source: 'ai_approved', check_id: fixtureId(0x02, h.baseNum), op_id: fixtureId(0x06, spec.u * 10 + fields.indexOf(h.field)),
        actor: ids.adminUserId, ai_stage: 'review',
      }))

      const approvedAt = phtLocalToIso(`${date}T15:00`)
      let row
      if (kind === 'ci') {
        row = {
          id: reportId, sa_id: ids.saIds[spec.sa], submitted_by: ids.adminUserId, store_id: STORE_ID, detachment_id: DETACHMENT_ID,
          incident_date: phtLocalToIso(`${date}T10:00`), review_status: spec.status, risk_category: 'green', incident_type: 'Tardiness',
          incident_ref: `AIFX-CI-${String(spec.u).padStart(3, '0')}`, email_recipients: 'ops@example.test',
          is_resolved: true, status: 'resolved', resolved_at: approvedAt, resolved_by: ids.adminUserId, ...initial,
          approved_by: null, approved_at: null, reviewer_id: null, reviewed_at: null,
        }
        if (spec.status === 'approved') Object.assign(row, { approved_by: ids.adminUserId, approved_at: approvedAt, reviewer_id: ids.adminUserId, reviewed_at: approvedAt })
      } else {
        row = {
          id: reportId, guard_id: guardId, submitted_by: ids.adminUserId, store_id: spec.storeId ?? STORE_ID, detachment_id: ids.detachmentId,
          incident_date: phtLocalToIso(`${date}T${spec.at ?? '10:00'}`), review_status: spec.status, risk_category: 'green', incident_type: 'Tardiness',
          when_text: 'Around 10:00 AM', email_recipients: 'ops@example.test', ...initial,
          // A bulk insert gives every row the same column list (PostgREST fills the gaps with NULL, not the column default),
          // so the status-dependent columns are always present.
          approved_by: null, approved_at: null, reviewer_id: null, reviewed_at: null, reviewer_notes: null, revision_count: 0,
        }
        if (spec.createdAt) row.created_at = spec.createdAt
        if (spec.status === 'approved') {
          Object.assign(row, { approved_by: ids.adminUserId, approved_at: approvedAt, reviewer_id: ids.adminUserId, reviewed_at: approvedAt })
        }
        if (spec.status === 'for_revision') {
          Object.assign(row, { reviewer_id: ids.adminUserId, reviewed_at: approvedAt, reviewer_notes: 'Please add the time the call was made to WHAT.', revision_count: 1 })
        }
      }

      const suggestionFields = fields.filter((f) => spec.plan[f] === 'suggest')
      const hasFinal = Object.keys(final).length > 0
      fixtures.push({
        key: spec.key, set: setName, kind, label: spec.label, status: spec.status, date, u: spec.u, bulk: Boolean(spec.bulk),
        filingOnly: Boolean(filingToken), saId: kind === 'ci' ? ids.saIds[spec.sa] : null,
        ordinary: hasChecks, row, uir: row, final: hasFinal ? final : null, runs, checks, history, decisions, suggestionFields,
        url: kind === 'ci' ? `${CI_BASE}/${reportId}` : `${UIR_BASE}/${reportId}`,
        guardId: kind === 'ci' ? null : guardId, storeId: kind === 'ci' ? null : (spec.storeId ?? STORE_ID),
        dayUrl: kind === 'ci' ? null : `${UIR_BASE}/guards/${guardId}/day/${date}`,
        queuePos: null,
      })
      tables[kind === 'ci' ? 'sa_critical_incidents' : 'guard_uirs'].push(row)
      tables.ai_grammar_runs.push(...runs)
      tables.ai_grammar_filing_tokens.push(...filingTokens)
      tables.ai_grammar_checks.push(...checks)
      tables.ai_grammar_filing_decisions.push(...decisions)
      tables.report_text_history.push(...history)
    }
  }

  // Pending-queue position (created_at DESC; a row without an explicit created_at gets now() = the newest), per UIR section:
  // the Other Clients UIR (O1) queues in its own section, so it does not push the McDonalds positions down.
  const stamp = (f) => (f.row.created_at ? Date.parse(f.row.created_at) : Number.POSITIVE_INFINITY)
  for (const section of [(f) => f.row.store_id !== OTHER_STORE_ID, (f) => f.row.store_id === OTHER_STORE_ID]) {
    const pending = fixtures.filter((f) => f.kind === 'uir' && f.status === 'pending' && section(f))
    ;[...pending].sort((a, b) => stamp(b) - stamp(a)).forEach((f, i) => { f.queuePos = i + 1 })
  }
  return { fixtures, tables }
}

/** Every id any set can create, for cleanup - built from ALL sets, whatever the run's flags. */
export function allFixtureKeys({ helpers, ids, todayPht }) {
  const { tables } = buildFixtures({ helpers, ids, todayPht, sets: Object.keys(FIXTURE_SETS) })
  const uirIds = tables.guard_uirs.map((r) => r.id)
  const ciIds = tables.sa_critical_incidents.map((r) => r.id)
  return {
    uirIds, ciIds, reportIds: [...uirIds, ...ciIds],
    checkIds: tables.ai_grammar_checks.map((r) => r.id),
    runIds: tables.ai_grammar_runs.map((r) => r.id),
    filingTokenIds: tables.ai_grammar_filing_tokens.map((r) => r.token),
    soundoffIds: tables.guard_soundoffs.map((r) => r.id),
    storeIds: tables.stores.map((r) => r.id),
    employeeIds: tables.employees.map((r) => r.id),
    detachmentIds: tables.detachments.map((r) => r.id),
  }
}

// ---- cleanup -----------------------------------------------------------------------------------------------------------
// CHILDREN FIRST. `ids` names a key list in the keys object (after discover() widened it with rows made during use).
// scripts/test_ai_grammar_3d_fixtures.sql proves, from pg_constraint on the private stack, that every FK child of
// ai_grammar_checks / ai_grammar_runs / ai_grammar_filing_tokens / guard_uirs / sa_critical_incidents is in DELETE_TABLES,
// and that no table with a blocking (NO ACTION / RESTRICT) FK to the fixture-owned stores or sound-offs is missing either.

export const DELETE_PLAN = [
  { table: 'ai_grammar_filing_decisions', col: 'check_id', ids: 'checkIds' },
  { table: 'ai_grammar_filing_decisions', col: 'filing_token', ids: 'filingTokenIds' },
  { table: 'ai_grammar_rejections', col: 'check_id', ids: 'checkIds' },
  // apply / reject / narrative edits during a render check write rows with a NULL check, so history goes by report too
  { table: 'report_text_history', col: 'check_id', ids: 'checkIds' },
  { table: 'report_text_history', col: 'report_id', ids: 'reportIds' },
  { table: 'ai_grammar_apply_ops', col: 'report_id', ids: 'reportIds' },
  { table: 'ai_grammar_checks', col: 'id', ids: 'checkIds' },
  { table: 'ai_grammar_runs', col: 'id', ids: 'runIds' },
  { table: 'ai_grammar_filing_tokens', col: 'token', ids: 'filingTokenIds' },
  { table: 'uir_share_tokens', col: 'uir_id', ids: 'uirIds' },
  { table: 'ci_share_tokens', col: 'critical_incident_id', ids: 'ciIds' },
  // single-row status changes: resource_id = the UIR / CI; a share link is audited with resource_id = the TOKEN (the UIR / CI id in metadata)
  { table: 'audit_log', col: 'resource_id', ids: 'resourceIds' },
  { table: 'audit_log', col: 'metadata->>uir_id', ids: 'uirIds' },
  { table: 'audit_log', col: 'metadata->>critical_incident_id', ids: 'ciIds' },
  { table: 'guard_uirs', col: 'id', ids: 'uirIds' },
  { table: 'sa_critical_incidents', col: 'id', ids: 'ciIds' },
  // the sound-offs fire trg_upsert_dtr (a dtr_entries row); their delete fires trg_rederive_dtr_after_delete, which removes it
  { table: 'guard_soundoffs', col: 'id', ids: 'soundoffIds' },
  // the fixture-owned stores: everything above points at them
  { table: 'stores', col: 'id', ids: 'storeIds' },
  // the fixture-owned guards and the CI detachment, last: sound-offs, UIRs, CIs and (via trigger) DTR rows point at them
  { table: 'employees', col: 'id', ids: 'employeeIds' },
  { table: 'detachments', col: 'id', ids: 'detachmentIds' },
]
export const DELETE_TABLES = [...new Set(DELETE_PLAN.map((s) => s.table))]

const chunks = (list) => {
  const out = []
  for (let i = 0; i < list.length; i += IN_CHUNK) out.push(list.slice(i, i + IN_CHUNK))
  return out
}
const must = (label, res) => {
  if (res?.error) throw new Error(`${label}: ${res.error.code ?? ''} ${res.error.message}`.replace(/\s+/g, ' ').trim())
  return res
}
const uniq = (list) => [...new Set(list.filter(Boolean))]

/** Widen the static keys with rows created while the fixtures were in use (checks / runs / tokens a render check made). */
async function discover(sb, keys) {
  const found = { ...keys }
  const pull = async (table, cols, col, values) => {
    const rows = []
    for (const part of chunks(values)) rows.push(...(must(`select ${table}`, await sb.from(table).select(cols).in(col, part)).data ?? []))
    return rows
  }
  const checks = await pull('ai_grammar_checks', 'id, run_id', 'report_id', keys.reportIds)
  const runs = await pull('ai_grammar_runs', 'id', 'report_id', keys.reportIds)
  const shares = await pull('uir_share_tokens', 'token', 'uir_id', keys.uirIds)
  const ciShares = await pull('ci_share_tokens', 'token', 'critical_incident_id', keys.ciIds)
  const filing = await pull('ai_grammar_filing_tokens', 'token', 'report_id', keys.reportIds)
  found.checkIds = uniq([...keys.checkIds, ...checks.map((r) => r.id)])
  found.runIds = uniq([...keys.runIds, ...runs.map((r) => r.id), ...checks.map((r) => r.run_id).filter((id) => id?.startsWith(FIXTURE_PREFIX))])
  found.filingTokenIds = uniq([...keys.filingTokenIds, ...filing.map((r) => r.token)])
  found.resourceIds = uniq([...keys.reportIds, ...shares.map((r) => r.token), ...ciShares.map((r) => r.token)])
  return found
}

/** Delete every fixture row, children first. Throws on the first error (an audit_log that blocks DELETE stops the run -
 *  nothing here disables a trigger). */
export async function cleanFixtures(sb, keys) {
  const found = await discover(sb, keys)
  for (const step of DELETE_PLAN) {
    for (const part of chunks(found[step.ids] ?? [])) {
      must(`delete ${step.table}`, await sb.from(step.table).delete().in(step.col, part))
    }
  }
}

// ---- seeding -----------------------------------------------------------------------------------------------------------

/** Insert in batches of 100, never mixing rows with different column lists (PostgREST fills the gaps of a mixed batch with
 *  NULL, which would override a column default such as created_at). */
async function insertAll(sb, table, rows) {
  const groups = new Map()
  for (const r of rows) {
    const sig = Object.keys(r).sort().join(',')
    if (!groups.has(sig)) groups.set(sig, [])
    groups.get(sig).push(r)
  }
  for (const group of groups.values()) {
    for (let i = 0; i < group.length; i += 100) must(`insert ${table}`, await sb.from(table).insert(group.slice(i, i + 100)))
  }
}

/** Write the built fixtures: the detachment, guards, stores and sound-offs, runs + filing tokens, the UIRs / CIs (original text), the
 *  accepted-from-AI text move, checks, filing decisions, then the history. */
export async function seedFixtures(sb, built) {
  const { fixtures, tables } = built
  await insertAll(sb, 'detachments', tables.detachments)
  await insertAll(sb, 'employees', tables.employees)
  await insertAll(sb, 'stores', tables.stores)
  await insertAll(sb, 'guard_soundoffs', tables.guard_soundoffs)
  await insertAll(sb, 'ai_grammar_runs', tables.ai_grammar_runs)
  await insertAll(sb, 'ai_grammar_filing_tokens', tables.ai_grammar_filing_tokens)
  await insertAll(sb, 'guard_uirs', tables.guard_uirs)
  await insertAll(sb, 'sa_critical_incidents', tables.sa_critical_incidents)
  // An applied field is inserted with its original text and then moved to the corrected text, so narrative_rev is a real
  // 1 and matches the history rows (the trigger forces rev 0 on INSERT). The update makes the trigger write 'manual'
  // history; those rows are replaced by the declared ai_approved ones.
  const applied = fixtures.filter((f) => f.final)
  for (const f of applied) {
    must(`update ${f.key}`, await sb.from(f.kind === 'ci' ? 'sa_critical_incidents' : 'guard_uirs').update(f.final).eq('id', f.row.id))
  }
  if (applied.length > 0) {
    must('delete trigger history', await sb.from('report_text_history').delete().in('report_id', applied.map((f) => f.row.id)).eq('source', 'manual'))
  }
  await insertAll(sb, 'ai_grammar_checks', tables.ai_grammar_checks)
  await insertAll(sb, 'ai_grammar_filing_decisions', tables.ai_grammar_filing_decisions)
  await insertAll(sb, 'report_text_history', tables.report_text_history)
}

async function applySettings(sb, opts, ids) {
  const notes = []
  if (opts.switches) {
    for (const key of ['uir_review', 'ci_review']) {
      must(`${key} switch`, await sb.from('ai_grammar_switches').upsert({ key, mode: opts.switches, updated_by: ids.adminUserId }, { onConflict: 'key' }))
    }
    notes.push(`uir_review + ci_review switches -> ${opts.switches}`)
  }
  if (opts.pauseBudget || opts.resumeBudget) {
    const cap = opts.pauseBudget ? 0 : 50
    must('budget', await sb.from('ai_grammar_budget').upsert({ id: true, cap_usd: cap, updated_by: ids.adminUserId }, { onConflict: 'id' }))
    notes.push(opts.pauseBudget ? 'budget cap -> $0 (review paused)' : 'budget cap -> $50 (migration default; review resumed)')
  }
  return notes
}

// ---- guards ------------------------------------------------------------------------------------------------------------

/** Every `port = N` / `*_port = N` line of a supabase config.toml (comments skipped). */
export function portsFromConfigToml(text) {
  return [...text.matchAll(/^\s*[a-z_]*port\s*=\s*(\d+)/gim)].map((m) => Number(m[1]))
}

function readVerifyPortsFromDisk() {
  const file = join(ROOT, '.verify', 'supabase-workdir', 'supabase', 'config.toml')
  return existsSync(file) ? portsFromConfigToml(readFileSync(file, 'utf8')) : []
}

/** The [api] port of a supabase config.toml, else null. */
export function apiPortFromConfigToml(text) {
  const m = /^\[api\][^[]*?^port\s*=\s*(\d+)/ms.exec(text)
  return m ? Number(m[1]) : null
}

/** This worktree's own private stack: <git toplevel>.stack/supabase/config.toml and its [api] port. Reading nothing
 *  (no git, no file, no match) yields port null, which the guard refuses. */
export function readOwnStack(cwd = process.cwd()) {
  let top
  try { top = execFileSync('git', ['rev-parse', '--show-toplevel'], { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim() } catch { top = '' }
  if (!top) return { file: null, port: null }
  const file = join(`${top}.stack`, 'supabase', 'config.toml')
  try { return { file, port: apiPortFromConfigToml(readFileSync(file, 'utf8')) } } catch { return { file, port: null } }
}

/** project_id of the sibling `<wt>.stack` private stack whose [api] port is `port`, else null (display only). */
function lookupStackProject(port) {
  try {
    const parent = dirname(ROOT)
    for (const name of readdirSync(parent)) {
      if (!name.endsWith('.stack')) continue
      const file = join(parent, name, 'supabase', 'config.toml')
      if (!existsSync(file)) continue
      const text = readFileSync(file, 'utf8')
      if (apiPortFromConfigToml(text) === Number(port)) return /^project_id\s*=\s*"([^"]+)"/m.exec(text)?.[1] ?? null
    }
  } catch { /* display only */ }
  return null
}

export function checkTarget({ url, apiKey, uirApiKey, opts, sharedPorts, ownStack }) {
  if (!isLocalSupabaseUrl(url)) return `NEXT_PUBLIC_SUPABASE_URL (${url || 'unset'}) is not a local Supabase URL (127.0.0.1 / localhost only).`
  const port = Number(new URL(url).port || 80)
  if (sharedPorts.includes(port)) return `port ${port} belongs to a shared stack (e2e-ci / eaglewatch-pipeline). Refusing; use the private <worktree>.stack.`
  if (!ownStack || ownStack.port === null || ownStack.port === undefined) return `could not read this worktree's own private stack [api] port (${ownStack?.file ?? 'no git worktree found'}). Refusing: start/point at <worktree>.stack and source its env.sh.`
  if (port !== ownStack.port) return `port ${port} is not this worktree's private stack (its [api] port is ${ownStack.port}, from ${ownStack.file}). Refusing.`
  if (apiKey !== undefined && apiKey !== '' && apiKey !== STUB_API_KEY) return `ANTHROPIC_API_KEY is set to something other than the fixture stub; unset it - the render setup uses ${STUB_API_KEY}.`
  if (uirApiKey !== undefined && uirApiKey !== '' && uirApiKey !== STUB_API_KEY) return `ANTHROPIC_API_KEY_UIR is set to something other than the fixture stub; unset it - UIR checks would otherwise bill that key.`
  if (opts.seedUnchecked && !opts.pauseBudget) return '--seed-unchecked needs --pause-budget: opening the unchecked fixture with the budget running would try a model call.'
  return null
}

/** A well-formed uuid standing in for the client in a dry run / cleanup (the real one is looked up before a seed writes). */
const PLACEHOLDER_CLIENT_ID = fixtureId(0x0f, 1)
const PLACEHOLDER_OTHER_CLIENT_ID = fixtureId(0x0f, 2)

/** Read-only lookups of the shared E2E rows the fixtures point at. Never writes them. */
export async function resolveSharedRows(sb, ids) {
  const client = must('select clients', await sb.from('clients').select('id').eq('name', FIXTURE_CLIENT_NAME).maybeSingle())
  if (!client.data?.id) throw new Error(`no "${FIXTURE_CLIENT_NAME}" client on this stack: run the E2E seed (node e2e/fixtures/seed-db.mjs) first`)
  ids.clientId = client.data.id
  const other = must('select clients', await sb.from('clients').select('id').eq('name', OTHER_CLIENT_NAME).maybeSingle())
  if (!other.data?.id) throw new Error(`no "${OTHER_CLIENT_NAME}" client on this stack (the Other Clients fixtures need an ordinary client): run the E2E seed (node e2e/fixtures/seed-db.mjs) first`)
  ids.otherClientId = other.data.id
  const sas = must('select employees', await sb.from('employees').select('id').in('id', E2E_SA_IDS))
  const have = new Set((sas.data ?? []).map((r) => r.id))
  const missing = E2E_SA_IDS.filter((id) => !have.has(id))
  if (missing.length > 0) throw new Error(`the CI fixtures borrow the E2E seed's Security Assistant employees; missing: ${missing.join(', ')} (run node e2e/fixtures/seed-db.mjs)`)
}

// ---- args + main -------------------------------------------------------------------------------------------------------

const FLAGS = new Set(['--clean', '--dry-run', '--json', '--pause-budget', '--resume-budget', '--seed-unchecked', '--print-delete-tables'])

export function parseArgs(argv) {
  const opts = { switches: null }
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]
    if (a === '--switches') {
      const v = argv[++i]
      if (v !== 'pilot' && v !== 'on') return { error: '--switches takes pilot or on.' }
      opts.switches = v
    } else if (FLAGS.has(a)) {
      opts[a.slice(2).replace(/-([a-z])/g, (_, c) => c.toUpperCase())] = true
    } else {
      return { error: `unknown argument ${a}` }
    }
  }
  if (opts.pauseBudget && opts.resumeBudget) return { error: '--pause-budget and --resume-budget are opposites.' }
  if (opts.clean && (opts.seedUnchecked || opts.switches || opts.pauseBudget || opts.resumeBudget)) return { error: '--clean takes no seeding or settings flags.' }
  return { opts }
}

/** The repo's own helpers: PHT date math + the real UIR_ / CI_NARRATIVE_FIELDS. Plain node strips the types; the `@/` alias and
 *  extensionless relative imports inside lib/datetime need the resolve hook next to this file. */
export async function loadRepoHelpers() {
  register('./ts-resolve-hook.mjs', import.meta.url)
  const pht = await import('@/lib/datetime/pht')
  const narrative = await import('@/lib/reports/narrative-fields')
  const newlines = await import('@/lib/ai-grammar/newlines')
  return {
    todayPHT: pht.todayPHT, addDaysPHT: pht.addDaysPHT, phtLocalToIso: pht.phtLocalToIso,
    UIR_NARRATIVE_FIELDS: narrative.UIR_NARRATIVE_FIELDS, CI_NARRATIVE_FIELDS: narrative.CI_NARRATIVE_FIELDS,
    crlfNewlines: newlines.crlfNewlines,
  }
}

export async function main(argv, env = process.env, deps = {}) {
  const d = {
    createClient, loadHelpers: loadRepoHelpers, readVerifyPorts: readVerifyPortsFromDisk, readOwnStack, stackLookup: lookupStackProject,
    out: (s) => console.log(s), err: (s) => console.error(s), todayPht: null, ...deps,
  }
  const parsed = parseArgs(argv)
  if (parsed.error) { d.err(`ai-grammar-seed: ${parsed.error}`); return 2 }
  const opts = parsed.opts

  if (opts.printDeleteTables) { d.out(DELETE_TABLES.join(',')); return 0 }

  const url = env.NEXT_PUBLIC_SUPABASE_URL ?? ''
  const refusal = checkTarget({ url, apiKey: env.ANTHROPIC_API_KEY, uirApiKey: env.ANTHROPIC_API_KEY_UIR, opts, sharedPorts: [...SHARED_PORTS, ...d.readVerifyPorts()], ownStack: d.readOwnStack() })
  const project = isLocalSupabaseUrl(url) ? d.stackLookup(new URL(url).port) : null
  d.err(`ai-grammar-seed target: ${url || '(unset)'}  project: ${project ?? 'unknown'}`)
  if (refusal) { d.err(`ai-grammar-seed: REFUSED - ${refusal}`); return 2 }

  const serviceKey = env.SUPABASE_SERVICE_ROLE_KEY
  const ids = { guardId: env.E2E_TEST_GUARD_ID, detachmentId: env.E2E_TEST_DETACHMENT_ID, adminUserId: env.E2E_TEST_ADMIN_USER_ID }
  if (!serviceKey || !ids.guardId || !ids.detachmentId || !ids.adminUserId) {
    d.err('ai-grammar-seed: REFUSED - source <worktree>.stack/env.sh first (SUPABASE_SERVICE_ROLE_KEY, E2E_TEST_GUARD_ID, E2E_TEST_DETACHMENT_ID, E2E_TEST_ADMIN_USER_ID).')
    return 2
  }

  const helpers = await d.loadHelpers()
  const todayPht = d.todayPht ? d.todayPht() : helpers.todayPHT()
  const sets = [...DEFAULT_SETS, ...(opts.seedUnchecked ? ['unchecked'] : [])]
  // The real client id and SA employees are looked up (read only) before any write; the dry run and the cleanup keys only
  // need ids of the right shape, so they use stand-ins and never touch the database for them.
  ids.clientId = PLACEHOLDER_CLIENT_ID
  ids.otherClientId = PLACEHOLDER_OTHER_CLIENT_ID
  ids.saIds = E2E_SA_IDS
  let sb = null
  if (!opts.dryRun) {
    sb = d.createClient(url, serviceKey, { auth: { persistSession: false, autoRefreshToken: false } })
    if (!opts.clean) {
      try { await resolveSharedRows(sb, ids) } catch (e) {
        d.err(`ai-grammar-seed: FAILED - ${e instanceof Error ? e.message : 'unknown error'}`)
        return 1
      }
    }
  }
  const built = buildFixtures({ helpers, ids, todayPht, sets })

  d.err('Render dev server env (the fixtures can never reach the model):')
  d.err(`  ANTHROPIC_API_KEY=${STUB_API_KEY}`)
  d.err(`  ANTHROPIC_BASE_URL=${DEAD_BASE_URL}`)
  d.err(`  NEXT_PUBLIC_SUPABASE_URL=${url}`)
  d.err('  (plus the stack\'s keys / E2E_TEST_* from its env.sh; start the dev server from this worktree on its own port)')

  const summary = {
    url, project, today: todayPht, fields: [...helpers.UIR_NARRATIVE_FIELDS], ciFields: [...helpers.CI_NARRATIVE_FIELDS], sets,
    store: { id: STORE_ID, name: STORE_NAME, client: FIXTURE_CLIENT_NAME },
    otherStore: { id: OTHER_STORE_ID, name: OTHER_STORE_NAME, client: OTHER_CLIENT_NAME },
    ciDetachment: { id: DETACHMENT_ID, name: DETACHMENT_NAME, client: FIXTURE_CLIENT_NAME },
    pages: {
      queue: UIR_BASE, approved: `${UIR_BASE}/approved`, compliance: `${UIR_BASE}/compliance`, complianceTodayShortfall: todayPht, ciStats: `${CI_BASE}/stats`,
      otherQueue: OTHER_UIR_BASE, otherCompliance: `${OTHER_UIR_BASE}/compliance`,
    },
    fixtures: built.fixtures.map((f) => ({
      key: f.key, set: f.set, kind: f.kind, status: f.status, label: f.label, ordinary: f.ordinary, checks: f.checks.length, suggestionFields: f.suggestionFields,
      url: f.url, dayUrl: f.dayUrl, queuePos: f.queuePos, saId: f.saId,
    })),
    deleteTables: DELETE_TABLES,
  }
  if (opts.dryRun) {
    d.out(opts.json ? JSON.stringify(summary, null, 2) : tableText(summary))
    return 0
  }

  try {
    await cleanFixtures(sb, allFixtureKeys({ helpers, ids, todayPht }))
    if (opts.clean) { d.out('Fixture rows removed (children first).'); return 0 }
    await seedFixtures(sb, built)
    const notes = await applySettings(sb, opts, ids)
    d.out(tableText(summary))
    for (const n of notes) d.out(`settings: ${n}`)
    if (!opts.switches) d.out('settings: switches untouched (pass --switches pilot|on to turn the UIR + CI panels on)')
    return 0
  } catch (e) {
    d.err(`ai-grammar-seed: FAILED - ${e instanceof Error ? e.message : 'unknown error'}`)
    return 1
  }
}

function tableText(s) {
  const lines = [`Fixtures (${s.sets.join(', ')}) for ${s.url}, dates from PHT today ${s.today}:`]
  const bulk = s.fixtures.filter((f) => f.set === 'bulk')
  for (const f of s.fixtures) {
    if (f.set === 'bulk') continue
    lines.push(`  ${f.key.padEnd(3)} ${f.status.padEnd(12)} ${f.label}`)
    lines.push(`      ${f.url}`)
    if (f.set === 'core' || f.set === 'unchecked') lines.push(`      day editor: ${f.dayUrl}`)
    if (f.set === 'ci') lines.push(`      SA coaching: ${CI_BASE}/stats/sa/${f.saId}/coaching`)
  }
  if (bulk.length > 0) {
    const match = bulk.filter((f) => f.suggestionFields.length > 0)
    lines.push(`  ${bulk[0].key}-${bulk.at(-1).key} pending      ${bulk.length} filler pending UIRs; suggestions only at queue positions ${match.map((f) => f.queuePos).join(', ')}`)
    lines.push(`      first: ${bulk[0].url}`)
  }
  lines.push(`  Approved page:   ${s.pages.approved}`)
  lines.push(`  Compliance page: ${s.pages.compliance}?date=${s.today}   (E2E guard: start sound-off today, no UIR; AI Fixture Guard McDonalds Two: one pending UIR with suggestions -> "AI review" marker, "AI review first" moves it to the top)`)
  lines.push(`  Other Clients:   ${s.pages.otherQueue} (queue), ${s.pages.otherCompliance}?date=${s.today} (Guard Other One: No UIR; Guard Other Two: marked "AI review")`)
  lines.push(`  CI stats page:   ${s.pages.ciStats}   (the CIs sit on detachment "${s.ciDetachment.name}", client "${s.ciDetachment.client}")`)
  lines.push(`  (fixture stores "${s.store.name}" (client "${s.store.client}") and "${s.otherStore.name}" (client "${s.otherStore.client}"), the detachment and three guard employees are fixture-owned; --clean removes them)`)
  return lines.join('\n')
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main(process.argv.slice(2)).then((code) => { process.exitCode = code })
}
