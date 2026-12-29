import { describe, expect, it, vi } from 'vitest'

vi.mock('server-only', () => ({}))

import { buildSummaries, type Recipient, type SiteCounts } from './build'
import { runSupervisorSummaryWithDeps } from './run'
import { loadDar } from './load'

const names = new Map([['s1', 'Site A'], ['s2', 'Site B'], ['s3', 'Site C'], ['s4', 'Site D']])
const who = (over: Partial<Recipient> = {}): Recipient => ({ userId: 'u1', sites: ['s1'], ownSites: ['s1'], muted: new Set(), ...over })
const at = (sites: string[], count = 1) => new Map(sites.map((s) => [s, { count }]))

describe('buildSummaries', () => {
  // Catches: an empty "0 things to check" notice every morning.
  it('nothing to say gives no row, and the DAR reminder alone is not something to say', () => {
    expect(buildSummaries([who()], {}, names)).toEqual([])
    expect(buildSummaries([who()], { dar_today: at(['s1']) }, names)).toEqual([])
  })
  // Catches: one row per site, lost site names, or the reminder counted as a thing to check.
  it('one row across several sites: counts summed, three sites named, expired first, reminder last, no single site id', () => {
    const counts: SiteCounts = { fatigue: at(['s1']), files_expired: at(['s1', 's2', 's3', 's4'], 2), dar_today: at(['s1']) }
    const sites = ['s1', 's2', 's3', 's4']
    const [row] = buildSummaries([who({ sites, ownSites: sites })], counts, names)
    expect(row.title).toBe('Today at your sites: 2 things to check')
    expect(row.detachment_id).toBeNull()
    expect(row.payload.sections.map((s) => s.key)).toEqual(['files_expired', 'fatigue', 'dar_today'])
    expect(row.payload.sections[0].label).toBe('8 people with an expired 201 file \u2014 Site A, Site B, Site C and 1 more')
    expect(row.payload.sections[0].href).toBe('/dashboard/supervisors-portal/expiring-files?tab=expired&dets=s1,s2,s3,s4')
  })
  // Catches: a switched-off or disabled notice coming back through the summary.
  it('leaves a muted section out', () => {
    expect(buildSummaries([who({ muted: new Set(['fatigue']) })], { fatigue: at(['s1']) }, names)).toEqual([])
  })
  // Catches: a 201 number the linked tab does not show (a covered site is not on that page).
  it('counts 201 files over own sites only', () => {
    expect(buildSummaries([who({ sites: ['s1', 's2'] })], { files_expired: at(['s2']) }, names)).toEqual([])
  })
})

describe('runSupervisorSummaryWithDeps', () => {
  // Catches: a failed read deleting yesterday's summaries and telling everyone there is nothing to do.
  it('never calls replace when a loader fails', async () => {
    const replace = vi.fn()
    await expect(runSupervisorSummaryWithDeps({
      today: '2027-03-02', summaryEnabled: async () => true, load: async () => { throw new Error('read failed') },
      replace, gettingStarted: async () => ({ sent: 0, failed: 0 }),
    })).rejects.toThrow('read failed')
    expect(replace).not.toHaveBeenCalled()
  })
})

describe('loadDar', () => {
  // Catches: a filed row past the 1,000-row response cap making a filed date read as missed.
  it('reads past the first 1,000 DAR rows before calling a date missed', async () => {
    const row = (work_date: string) => ({ detachment_id: 's1', work_date, draft_or_submitted: 'submitted', escalation_fired_at: null })
    const tables: Record<string, object[]> = {
      detachments: [{ id: 's1', name: 'Site A', dar_enabled_at: null }],
      dar_escalations: [{ detachment_id: 's1', work_date: '2027-03-02' }],
      dar_entries: [...Array.from({ length: 1000 }, () => row('2027-03-01')), row('2027-03-02')],
    }
    // PostgREST as it matters here: one response holds at most 1,000 rows. Filters are not modelled.
    const admin = {
      from(table: string) {
        let from = 0, size = 1000
        const query = {
          select: () => query, eq: () => query, in: () => query, gte: () => query, lte: () => query, order: () => query,
          limit: (n: number) => { size = n; return query },
          range: (a: number, b: number) => { from = a; size = Math.min(b - a + 1, 1000); return query },
          then: (done: (reply: object) => unknown) => Promise.resolve({ data: (tables[table] ?? []).slice(from, from + size), error: null }).then(done),
        }
        return query
      },
    }
    expect((await loadDar(admin, '2027-03-08')).missed_dar).toEqual(new Map())
  })
})
