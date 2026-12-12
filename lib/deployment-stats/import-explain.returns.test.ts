import { describe, expect, it } from 'vitest'
import { explainEstimate, importChangesLinks, importReturnsLinks, importRunsForSpan, type ImportRunNote } from './import-explain'
import type { ImportStateRow } from './types'

const S1 = '2026-10-28T03:00:00.5+00:00'
const E1 = '2026-10-28T03:09:41+00:00'
const run = (runDay: string, over: Partial<ImportRunNote> = {}): ImportRunNote =>
  ({ runDay, windowStart: null, events: 72, returns: 41, spanStart: S1, spanEnd: E1, ...over })
const state = (day: string, runDay: string, span?: [string, string]): ImportStateRow => ({
  day, awaiting: false, run_day: runDay, window_start: null, batch_events: 72, batch_returns: 41,
  ...(span ? { run_span_start: span[0], run_span_end: span[1] } : {}),
})

describe('importRunsForSpan carries the filed-returns window', () => {
  it('reads the span from the state rows of the run, and omits it when unknown', () => {
    const [withSpan] = importRunsForSpan([state('2026-10-27', '2026-10-28', [S1, E1])], { from: '2026-10-27', to: '2026-10-28' })
    expect(withSpan).toMatchObject({ spanStart: S1, spanEnd: E1 })
    const [without] = importRunsForSpan([state('2026-10-27', '2026-10-28')], { from: '2026-10-27', to: '2026-10-28' })
    expect(without).not.toHaveProperty('spanStart')
  })
  it('fills a span from a later row of the same run', () => {
    const [r] = importRunsForSpan([state('2026-10-26', '2026-10-28'), state('2026-10-27', '2026-10-28', [S1, E1])], { from: '2026-10-26', to: '2026-10-28' })
    expect(r.spanStart).toBe(S1)
  })
})

describe('importReturnsLinks', () => {
  it('one import: "View the returns it filed →" to the queue filter, beside the changes link', () => {
    const [l] = importReturnsLinks([run('2026-10-28')])
    expect(l.label).toBe('View the returns it filed →')
    expect(l.href).toContain('source=roster-import-returns')
    expect(l.href).toContain(`created_from=${encodeURIComponent(S1)}`)
    const ex = explainEstimate({ value: 3.5, estimated: 0.5, runs: [run('2026-10-28')] })
    expect(ex.links.map((x) => x.label)).toEqual(["View that import's changes →", 'View the returns it filed →'])
  })
  it('the single-run and named per-run links carry the run day, so the queue chip names the same import as the popover', () => {
    // The 28 Oct run adopted the unfinished 21 Oct run, so its span starts on 21 Oct.
    const adopted = run('2026-10-28', { spanStart: '2026-10-21T03:00:00Z', spanEnd: E1 })
    const [one] = importReturnsLinks([adopted])
    expect(new URL(one.href, 'https://x.test').searchParams.get('run_day')).toBe('2026-10-28')
    const named = importReturnsLinks([run('2026-10-21', { spanStart: '2026-10-21T03:00:00Z', spanEnd: '2026-10-21T03:05:00Z' }), run('2026-10-28')])
    expect(named.map((l) => new URL(l.href, 'https://x.test').searchParams.get('run_day'))).toEqual(['2026-10-21', '2026-10-28'])
  })
  it('the combined link across four or more imports carries no run day', () => {
    const many = importReturnsLinks(['2026-10-07', '2026-10-14', '2026-10-21', '2026-10-28'].map((d) => run(d, { spanStart: `${d}T03:00:00Z`, spanEnd: `${d}T03:09:00Z` })))
    expect(many[0].href).not.toContain('run_day')
  })
  it('never prints a count: batch_returns also counts returns the import could not file', () => {
    for (const returns of [1, 41, null]) {
      expect(importReturnsLinks([run('2026-10-28', { returns })])[0].label).toBe('View the returns it filed →')
    }
  })
  it('no link when the span is unknown or the run filed nothing', () => {
    expect(importReturnsLinks([run('2026-10-28', { spanStart: undefined, spanEnd: undefined })])).toEqual([])
    expect(importReturnsLinks([run('2026-10-28', { returns: 0 })])).toEqual([])
    const noSpan = run('2026-10-28', { spanStart: undefined, spanEnd: undefined })
    expect(explainEstimate({ value: 3.5, estimated: 0.5, runs: [noSpan] }).links).toEqual(importChangesLinks([noSpan]))
  })
  it('two or three imports: one link per run day; four or more: one link across them all', () => {
    const two = importReturnsLinks([run('2026-10-21', { spanStart: '2026-10-21T03:00:00Z', spanEnd: '2026-10-21T03:05:00Z', returns: 30 }), run('2026-10-28')])
    expect(two.map((l) => l.label)).toEqual(["View the 21 Oct import's returns →", "View the 28 Oct import's returns →"])
    const many = importReturnsLinks(['2026-10-07', '2026-10-14', '2026-10-21', '2026-10-28'].map((d) => run(d, { spanStart: `${d}T03:00:00Z`, spanEnd: `${d}T03:09:00Z` })))
    expect(many).toHaveLength(1)
    expect(many[0].label).toBe("View these imports' returns →")
    expect(many[0].href).toContain(encodeURIComponent('2026-10-07T03:00:00Z'))
    expect(many[0].href).toContain(encodeURIComponent('2026-10-28T03:09:00Z'))
  })
})
