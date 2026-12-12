import { describe, it, expect } from 'vitest'
import { parseFlakyTests, stripLogLine } from '../lib/playwright-flaky.mjs'

// The reason this parser exists is the FAILED-vs-FLAKY split: Playwright prints both
// interleaved and numbered `1) … 5)` in the body, and only the tail summary says which
// is which. Every case below is built from a real run's tail.
//
// CONTROL rows matter as much as the rest: a parser that returns [] for everything
// would pass every "does not report X" assertion, so each family also asserts the
// ordinary spelling IS seen.

const PREFIX = 'Playwright suite\tUNKNOWN STEP\t2026-09-09T20:45:55.5141880Z '
const line = (s: string) => PREFIX + s

/** The real tail of run 34400222022 (main nightly, 2026-09-09). */
const REAL_TAIL = [
  line('  2 failed'),
  line('    [chromium] › e2e/critical-incident-owner.spec.ts:75:7 › Critical incident owner › an admin assigns the case and the owner shows on the incident page '),
  line('    [chromium] › e2e/uir-stats.spec.ts:43:7 › UIR Statistics — PR3 sections › "View all" on a new card opens the detail panel with its breadcrumb '),
  line('  3 flaky'),
  line('    [chromium] › e2e/awol-notices.spec.ts:32:7 › AWOL notices › profile header pill shows the (2nd) ordinal '),
  line('    [chromium] › e2e/awol-notices.spec.ts:65:7 › AWOL notices › weekly batch page shows the Encode Receipts step '),
  line('    [chromium] › e2e/training-dashboard.spec.ts:221:7 › Training HR dashboard (Plan 5) › supervisor sees only their detachment guards at the supervisor portal '),
  line('  5 skipped'),
  line('  67 passed (23.9m)'),
].join('\n')

/** The interleaved BODY, which reads as five failures and is the whole trap. */
const INTERLEAVED_BODY = [
  line('  1) [chromium] › e2e/critical-incident-owner.spec.ts:75:7 › Critical incident owner › an admin assigns the case and the owner shows on the incident page '),
  line('  2) [chromium] › e2e/uir-stats.spec.ts:43:7 › UIR Statistics — PR3 sections › "View all" on a new card opens the detail panel with its breadcrumb '),
  line('  3) [chromium] › e2e/awol-notices.spec.ts:32:7 › AWOL notices › profile header pill shows the (2nd) ordinal '),
  line('  4) [chromium] › e2e/awol-notices.spec.ts:65:7 › AWOL notices › weekly batch page shows the Encode Receipts step '),
  line('  5) [chromium] › e2e/training-dashboard.spec.ts:221:7 › Training HR dashboard (Plan 5) › supervisor sees only their detachment guards at the supervisor portal '),
].join('\n')

describe('stripLogLine', () => {
  it('removes the Actions job/step/timestamp prefix', () => {
    expect(stripLogLine(line('  3 flaky'))).toBe('  3 flaky')
  })

  it('removes ANSI colour', () => {
    expect(stripLogLine(line('  [31m2 failed[39m'))).toBe('  2 failed')
  })

  it('leaves an unprefixed line alone (a local `npx playwright test` log)', () => {
    expect(stripLogLine('  3 flaky')).toBe('  3 flaky')
  })
})

describe('parseFlakyTests', () => {
  it('CONTROL: reads the real tail, splitting failed from flaky', () => {
    const r = parseFlakyTests(REAL_TAIL)
    expect(r.failed).toHaveLength(2)
    expect(r.flaky).toHaveLength(3)
    expect(r.failed[1]).toContain('uir-stats.spec.ts:43:7')
    expect(r.flaky[0]).toContain('awol-notices.spec.ts:32:7')
    // Nothing from the flaky block may leak into failed, or vice versa.
    expect(r.failed.join()).not.toContain('awol-notices')
    expect(r.flaky.join()).not.toContain('critical-incident-owner')
  })

  it('does NOT read the interleaved body as failures', () => {
    // The body alone has no count headers, so both lists must be empty. Without the
    // CONTROL above this assertion would pass for a parser that never matches anything.
    const r = parseFlakyTests(INTERLEAVED_BODY)
    expect(r.failed).toEqual([])
    expect(r.flaky).toEqual([])
  })

  it('body + tail together still yields exactly the tail\'s split', () => {
    const r = parseFlakyTests(`${INTERLEAVED_BODY}\n${REAL_TAIL}`)
    expect(r.failed).toHaveLength(2)
    expect(r.flaky).toHaveLength(3)
  })

  it('the green-run case this guard exists for: 0 failed, 5 flaky', () => {
    // Run 34079321145 — the PR run that gated #1048's merge. `uir-stats.spec.ts:43` is
    // in the flaky list of a run whose conclusion was SUCCESS.
    const log = [
      line('  5 flaky'),
      line('    [chromium] › e2e/awol-notices.spec.ts:32:7 › AWOL notices › profile header pill shows the (2nd) ordinal '),
      line('    [chromium] › e2e/awol-notices.spec.ts:48:7 › AWOL notices › deployment dashboard renders the AWOL cases card '),
      line('    [chromium] › e2e/awol-notices.spec.ts:99:7 › AWOL notices › active tab — Actions menu present '),
      line('    [chromium] › e2e/training-invite.spec.ts:61:5 › invite dialog sends invite and records training_invites row '),
      line('    [chromium] › e2e/uir-stats.spec.ts:43:7 › UIR Statistics — PR3 sections › "View all" on a new card opens the detail panel with its breadcrumb '),
      line('  5 skipped'),
      line('  64 passed (24.8m)'),
    ].join('\n')
    const r = parseFlakyTests(log)
    expect(r.failed).toEqual([])
    expect(r.flaky).toHaveLength(5)
    expect(r.flaky.some((t) => t.includes('uir-stats.spec.ts:43:7'))).toBe(true)
  })

  it('an all-green run reports nothing', () => {
    const r = parseFlakyTests([line('  5 skipped'), line('  69 passed (21.0m)')].join('\n'))
    expect(r.failed).toEqual([])
    expect(r.flaky).toEqual([])
  })

  it('strips the box-drawing padding Playwright appends to some entries', () => {
    const log = [
      line('  1 flaky'),
      line('    [chromium] › e2e/training-exam.spec.ts:110:5 › draw omits correct_key, pass reveals review ─────'),
      line('  64 passed (18.8m)'),
    ].join('\n')
    expect(parseFlakyTests(log).flaky).toEqual([
      '[chromium] › e2e/training-exam.spec.ts:110:5 › draw omits correct_key, pass reveals review',
    ])
  })

  it('keeps two adjacent blocks apart', () => {
    const log = [
      line('  1 flaky'),
      line('    [chromium] › e2e/a.spec.ts:1:1 › x › y '),
      line('  2 failed'),
      line('    [chromium] › e2e/b.spec.ts:2:2 › x › y '),
      line('    [chromium] › e2e/c.spec.ts:3:3 › x › y '),
    ].join('\n')
    const r = parseFlakyTests(log)
    expect(r.flaky).toEqual(['[chromium] › e2e/a.spec.ts:1:1 › x › y'])
    expect(r.failed).toHaveLength(2)
  })

  it('reads no more entries than the header declares', () => {
    // The count bound, on its own. If a block ever runs on past its own list, the
    // header is the authority on where it ends — without this the flaky list would
    // absorb whatever test-shaped lines happened to follow.
    const log = [
      line('  1 flaky'),
      line('    [chromium] › e2e/a.spec.ts:1:1 › x › y '),
      line('    [chromium] › e2e/b.spec.ts:2:2 › x › y '),
      line('    [chromium] › e2e/c.spec.ts:3:3 › x › y '),
    ].join('\n')
    expect(parseFlakyTests(log).flaky).toEqual(['[chromium] › e2e/a.spec.ts:1:1 › x › y'])
  })

  it('the LAST header wins, so a re-run in the same log cannot be read as extra flakes', () => {
    const log = [
      line('  2 flaky'),
      line('    [chromium] › e2e/old-a.spec.ts:1:1 › x › y '),
      line('    [chromium] › e2e/old-b.spec.ts:1:1 › x › y '),
      line('  60 passed (20.0m)'),
      line('  1 flaky'),
      line('    [chromium] › e2e/new.spec.ts:9:9 › x › y '),
      line('  61 passed (20.0m)'),
    ].join('\n')
    expect(parseFlakyTests(log).flaky).toEqual(['[chromium] › e2e/new.spec.ts:9:9 › x › y'])
  })

  it('a 0-count header yields an empty list', () => {
    expect(parseFlakyTests([line('  0 flaky'), line('  69 passed (21.0m)')].join('\n')).flaky).toEqual([])
  })

  it('a header with no test lines under it does not borrow the next block\'s', () => {
    const log = [line('  3 flaky'), line('  5 skipped'), line('  67 passed (23.9m)')].join('\n')
    expect(parseFlakyTests(log).flaky).toEqual([])
  })

  // The suite runs as three `--shard` jobs (e2e.yml); `gh run view --log` holds one tail summary per job. A global
  // "last header wins" would report only the last shard's flakes and hide the other two shards' from the merge gate.
  it('sharded run: every shard job\'s flaky and failed tests are reported, not only the last job\'s', () => {
    const shard = (n: number, body: string[]) => body.map((s) => `Playwright suite (shard ${n}/3)\tUNKNOWN STEP\t2026-12-12T13:00:00.0000000Z ${s}`)
    const log = [
      ...shard(1, ['  1 flaky', '    [chromium] › e2e/a.spec.ts:1:1 › x › y ', '  20 passed (5.0m)']),
      ...shard(2, ['  1 failed', '    [chromium] › e2e/b.spec.ts:2:2 › x › y ', '  1 flaky', '    [chromium] › e2e/c.spec.ts:3:3 › x › y ', '  19 passed (5.0m)']),
      ...shard(3, ['  21 passed (5.0m)']),
    ].join('\n')
    expect(parseFlakyTests(log)).toEqual({
      failed: ['[chromium] › e2e/b.spec.ts:2:2 › x › y'],
      flaky: ['[chromium] › e2e/a.spec.ts:1:1 › x › y', '[chromium] › e2e/c.spec.ts:3:3 › x › y'],
    })
  })
})
