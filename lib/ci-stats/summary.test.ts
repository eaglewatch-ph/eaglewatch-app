import { describe, it, expect } from 'vitest'
import { buildSummary, summaryToMarkdown } from './summary'
import { NBSP } from './format'
import { FIXTURE } from './__fixtures__/result'

describe('buildSummary', () => {
  it('reads the mockup’s sentences off a fixed result', () => {
    const lines = buildSummary(FIXTURE, null)
    expect(lines[0]).toBe('92 critical incidents that happened between 25 Apr and 30 Aug 2026, from 6 Security Assistants at 49 sites.')
    expect(lines[1]).toContain(`62 resolved (67${NBSP}%), 30 open`)
    expect(lines[1]).toContain(`Median time to resolve is 10.7${NBSP}d`)
    expect(lines[2]).toContain(`median age 31${NBSP}d`)
    expect(lines[2]).toContain(`the oldest 50${NBSP}d (INC-2026-053, McDo Guiguinto)`)
    expect(lines[3]).toBe('Police CCTV: 43 requests → 34 request forms on file → 14 recordings given to police. 4 recordings were handed over with no form on file.')
    expect(lines[4]).toContain('Managers Theft (12)')
    expect(lines[5]).toBe(`Incidents reach the app a median 42${NBSP}h after they happen; 27 of 92 within a day.`)
  })
  // The opening clause follows the BASIS: the line used to say "filed ... between" on
  // every basis, describing an August incident filed in September as filed in August.
  it('names the date the window is measured on', () => {
    expect(buildSummary({ ...FIXTURE, meta: { ...FIXTURE.meta, basis: 'filed' } }, null)[0])
      .toBe('92 critical incidents filed between 25 Apr and 30 Aug 2026, from 6 Security Assistants at 49 sites.')
    expect(buildSummary({ ...FIXTURE, meta: { ...FIXTURE.meta, basis: 'emailed' } }, null)[0])
      .toContain('emailed to the client between 25 Apr')
    expect(buildSummary({ ...FIXTURE, meta: { ...FIXTURE.meta, basis: 'resolved' } }, null)[0])
      .toContain('resolved between 25 Apr')
  })
  it('compare adds the change to the first line and markdown wraps the lines', () => {
    const prev = { ...FIXTURE, kpis: { ...FIXTURE.kpis, total: 78 } }
    expect(buildSummary(FIXTURE, prev)[0]).toContain(`up 18${NBSP}% on the previous period`)
    expect(summaryToMarkdown(FIXTURE, null)).toMatch(/^# Critical Incident Statistics — 25 Apr 2026 to 30 Aug 2026/)
  })
})
