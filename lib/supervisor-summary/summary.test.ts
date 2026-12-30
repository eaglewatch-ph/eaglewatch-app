import { beforeEach, describe, expect, it, vi } from 'vitest'

// Edges only: the sweeps' own rules are theirs to test; here each contributes whatever the case needs.
const h = vi.hoisted(() => ({
  meta: {} as Record<string, object>, audience: [] as string[], refreshers: [] as object[], inspected: [] as { id: string }[],
  fatigue: [] as object[], nudged: [] as { id: string }[], employees: new Map<string, object>(),
  notify: vi.fn(), release: vi.fn(),
}))
vi.mock('server-only', () => ({}))
vi.mock('@/lib/doc201/read', () => ({ getDoc201Records: async () => [], getDoc201TypeMap: async () => new Map() }))
vi.mock('@/lib/training/stuck-sweep', () => ({ loadStuckRows: async () => [], classifyStuckEnrollments: () => [] }))
vi.mock('@/lib/training/recert-sweep', () => ({ loadRecertRows: async () => [], classifyDueRefreshers: () => h.refreshers }))
vi.mock('@/lib/fatigue/fatigue-sweep', () => ({ loadFatiguePopulation: async () => h.fatigue }))
vi.mock('@/lib/post-inspections/automation', () => ({ loadEnabledInspectionDetachments: async () => h.inspected }))
vi.mock('@/lib/accessibility/nudge', () => ({ selectNudgeTargets: () => h.nudged }))
vi.mock('@/lib/accessibility/resolve', () => ({ fetchEmployeesByUserIds: async () => h.employees }))
vi.mock('@/lib/notifications/resolve-audience', () => ({ resolveAudience: async () => h.audience }))
vi.mock('@/lib/notifications/registry', () => {
  const meta = async (_source: string, kind: string) =>
    ({ enabled: true, mandatory: false, route_via_registry: false, audience: [{ t: 'detachment_supervisor' }], ...h.meta[kind] })
  return { getNotificationMeta: meta, getNotificationMetaStrict: meta }
})
vi.mock('@/lib/notifications/supervisor-notify', () => ({ notifySupervisors: h.notify }))
vi.mock('@/lib/notifications/email-throttle', () => ({ releaseEmailThrottle: h.release }))

import { buildSummaries, type Recipient, type SiteCounts } from './build'
import { runSupervisorSummaryWithDeps } from './run'
import { loadDar, loadSummaryState } from './load'
import { loadDarSites } from './dar-sites'
import { runGettingStarted } from './getting-started'

type Row = Record<string, any>
/** Filters apply to the columns a row carries; an unmodelled (joined or JSON) column passes. */
function fakeAdmin(tables: Record<string, Row[]>, failing: string[] = [], rpc?: (name: string, args: Row) => unknown) {
  return {
    rpc: async (name: string, args: Row) => rpc!(name, args),
    from(table: string) {
      let rows = tables[table] ?? []
      let from = 0, size = 1000
      const keep = (col: string, test: (v: any) => boolean) => { rows = rows.filter((r) => !(col in r) || test(r[col])); return query }
      const sorted = (list: Row[], c: string) => [...list].sort((a, b) => String(a[c] ?? '').localeCompare(String(b[c] ?? '')))
      // The one embed modelled: each site's own dar_entries, filtered, ordered and cut per site as PostgREST does.
      const embed = (change: (entries: Row[]) => Row[]) => { rows = rows.map((r) => ({ ...r, dar_entries: change(r.dar_entries) })); return query }
      const query: any = {
        select: (columns = '') => {
          if (columns.includes('dar_entries!detachment_id(')) rows = rows.map((r) => ({ ...r, dar_entries: (tables.dar_entries ?? []).filter((e) => e.detachment_id === r.id) }))
          return query
        },
        not: () => query,
        order: (c: string, o?: { referencedTable?: string }) => { if (o?.referencedTable) return embed((es) => sorted(es, c)); rows = sorted(rows, c); return query },
        eq: (c: string, v: unknown) => keep(c, (x) => x === v), is: (c: string, v: unknown) => keep(c, (x) => x === v),
        in: (c: string, v: unknown[]) => c.startsWith('dar_entries.') ? embed((es) => es.filter((e) => v.includes(e[c.slice('dar_entries.'.length)]))) : keep(c, (x) => v.includes(x)),
        lt: (c: string, v: string) => keep(c, (x) => x < v), gte: (c: string, v: string) => keep(c, (x) => x >= v), lte: (c: string, v: string) => keep(c, (x) => x <= v),
        limit: (n: number, o?: { referencedTable?: string }) => { if (o?.referencedTable) return embed((es) => es.slice(0, n)); size = n; return query },
        range: (a: number, b: number) => { from = a; size = Math.min(b - a + 1, 1000); return query },
        then: (done: (reply: object) => unknown) => Promise.resolve(failing.includes(table)
          ? { data: null, error: { message: 'boom' }, status: 400 }
          : { data: rows.slice(from, from + size), error: null }).then(done),
      }
      return query
    },
  }
}

const TODAY = '2027-03-08'
const NOW = new Date('2027-03-07T22:30:00Z') // 06:30 PHT on TODAY
const person = (user: string, extra: string[] = []) => ({ user_id: user, linked_user_ids: extra, status: 'active' })
const cover = (user: string, from: string, until: string) =>
  ({ id: user, detachment_id: 's1', revoked_at: null, covering_from: from, covering_until: until, employees: person(user) })
const entry = (site: string, work_date: string) => ({ detachment_id: site, work_date, draft_or_submitted: 'submitted', escalation_fired_at: null })
const site = (id: string) => ({ id, name: id, dar_enabled_at: null, is_dar_enabled: true, status: 'operational' })
const world = (): Record<string, Row[]> => ({
  detachments: [site('s1')],
  detachment_supervisors: [{ detachment_id: 's1', employee_id: 'e1', employees: person('own', ['deleted-login']) }],
  dar_supervisor_coverage: [cover('past', '2027-02-27', '2027-03-06'), cover('now', '2027-03-07', '2027-03-20')],
  profiles: ['own', 'past', 'now'].map((id) => ({ id, status: 'active' })),
  dar_entries: [entry('s1', '2027-02-26')],
  dar_escalations: [{ detachment_id: 's1', work_date: '2027-03-06' }],
})
const state = (tables = world(), failing: string[] = [], lastSuccess: string | null = null) => loadSummaryState(fakeAdmin(tables, failing), TODAY, NOW, lastSuccess)

const names = new Map([['s1', 'Site A'], ['s2', 'Site B'], ['s3', 'Site C'], ['s4', 'Site D']])
const who = (over: Partial<Recipient> = {}): Recipient => ({ userId: 'u1', sites: ['s1'], ownSites: ['s1'], muted: new Set(), ...over })
const at = (sites: string[], count = 1) => new Map(sites.map((s) => [s, { count }]))

describe('buildSummaries', () => {
  // Catches: an empty "0 things to check" notice every morning.
  it('nothing to say gives no row, and the DAR reminder alone is not something to say', () => {
    expect(buildSummaries([who()], {}, names, TODAY)).toEqual([])
    expect(buildSummaries([who()], { dar_today: at(['s1']) }, names, TODAY)).toEqual([])
  })
  // Catches: one row per site, lost site names, or the reminder counted as a thing to check.
  it('one row across several sites: counts summed, three sites named, expired first, reminder last, no single site id', () => {
    const counts: SiteCounts = { fatigue: at(['s1']), files_expired: at(['s1', 's2', 's3', 's4'], 2), dar_today: at(['s1']) }
    const sites = ['s1', 's2', 's3', 's4']
    const [row] = buildSummaries([who({ sites, ownSites: sites })], counts, names, TODAY)
    expect(row.title).toBe('Today at your sites: 2 things to check')
    expect(row.detachment_id).toBeNull()
    expect(row.payload.sections.map((s) => s.key)).toEqual(['files_expired', 'fatigue', 'dar_today'])
    expect(row.payload.sections[0].label).toBe('8 people with an expired 201 file \u2014 Site A, Site B, Site C and 1 more')
    expect(row.payload.sections[0].href).toBe('/dashboard/supervisors-portal/expiring-files?tab=expired&dets=s1,s2,s3,s4')
  })
  // Catches: a switched-off or disabled notice coming back through the summary.
  it('leaves a muted section out', () => {
    expect(buildSummaries([who({ muted: new Set(['fatigue']) })], { fatigue: at(['s1']) }, names, TODAY)).toEqual([])
  })
  // Catches: a number the linked page does not show, or a link it refuses (the files, roster and training pages open own sites only).
  it.each(['files_expired', 'files_expiring', 'missed_rounds', 'accessibility', 'refreshers', 'training_stuck', 'fatigue'] as const)(
    'counts %s over own sites only', (key) => {
      expect(buildSummaries([who({ sites: ['s1', 's2'] })], { [key]: at(['s2']) }, names, TODAY)).toEqual([])
    })
  // Catches: a supervisor told the name of a guard outside their own sites, or names with no site when they have several.
  it('names only own-site guards, sorted, each with its site when there are several', () => {
    const counts: SiteCounts = { fatigue: new Map([
      ['s1', { count: 2, people: ['Guard Two', 'Guard One'] }],
      ['s2', { count: 1, people: ['Guard Three'] }],
      ['s3', { count: 1, people: ['Guard Elsewhere'] }],
    ]) }
    const [several] = buildSummaries([who({ sites: ['s1', 's2', 's3'], ownSites: ['s1', 's2'] })], counts, names, TODAY)
    expect(several.payload.sections[0].people).toEqual(['Guard One (Site A)', 'Guard Three (Site B)', 'Guard Two (Site A)'])
    const [one] = buildSummaries([who()], counts, names, TODAY)
    expect(one.payload.sections[0].people).toEqual(['Guard One', 'Guard Two'])
  })
  // Catches: "File today's daily report" landing a covering supervisor on "Access denied" (only the dated page honours coverage).
  it('links the reminder to today\u2019s dated report page', () => {
    const [row] = buildSummaries([who()], { missed_rounds: at(['s1']), dar_today: at(['s1']) }, names, TODAY)
    expect(row.payload.sections[1].href).toBe('/dashboard/supervisors-portal/daily-reports/2027-03-08/dar?det=s1')
  })
  // Catches: a supervisor with two sites sent to the bare /daily-reports, whose picker opens own sites only.
  it.each([
    ['one own and one covered site', ['s1']],
    ['a coverer of two sites', []],
  ])('gives each site its own dated DAR links: %s', (_name, ownSites) => {
    const counts: SiteCounts = {
      missed_dar: new Map([['s2', { count: 1, dates: ['2027-03-05'] }], ['s1', { count: 2, dates: ['2027-03-04', '2027-03-06'] }]]),
      dar_today: at(['s2', 's1']),
    }
    const covered = ['s1', 's2'].filter((s) => !ownSites.includes(s)).map((s) => ({ site: s, from: '2027-03-01', until: '2027-03-20' }))
    const [row] = buildSummaries([who({ sites: ['s2', 's1'], ownSites, covered })], counts, names, TODAY)
    const dar = (date: string, det: string) => `/dashboard/supervisors-portal/daily-reports/${date}/dar?det=${det}`
    expect(row.title).toBe('Today at your sites: 2 things to check')
    expect(row.payload.sections.map((s) => [s.label, s.href])).toEqual([
      ['2 missed daily reports (Mar 4, Mar 6) \u2014 Site A', dar('2027-03-06', 's1')],
      ['1 missed daily report (Mar 5) \u2014 Site B', dar('2027-03-05', 's2')],
      ['File today\u2019s daily report \u2014 Site A', dar(TODAY, 's1')],
      ['File today\u2019s daily report \u2014 Site B', dar(TODAY, 's2')],
    ])
  })
})

describe('loadSummaryState', () => {
  // Catches: one deleted login's foreign key rolling back every supervisor's summary.
  it('drops a linked login that is no longer an active profile', async () => {
    expect((await state()).recipients.map((r) => r.userId).sort()).toEqual(['now', 'own', 'past'])
  })
  // Catches: today's coverer being told of a date someone else owed, and the one who owed it being told nothing.
  it('gives a missed date to own supervisors and to whoever covered that date', async () => {
    const s = await state()
    const rows = buildSummaries(s.recipients, s.counts, s.siteNames, TODAY)
    const missed = rows.filter((r) => r.payload.sections.some((x) => x.key === 'missed_dar')).map((r) => r.recipient_user_id)
    expect(missed.sort()).toEqual(['own', 'past'])
    expect(rows.find((r) => r.recipient_user_id === 'past')!.payload.sections.map((x) => x.key)).toEqual(['missed_dar'])
  })
  // Catches: a count with no names behind it, or one person listed twice.
  it('names the people behind the fatigue and accessibility counts, once per employee', async () => {
    const run = { detachmentId: 's1', guardId: 'g1', guardName: 'Guard One' }
    const seven = { id: 'e7', detachment_id: 's1', full_name: 'Guard Seven' }
    h.fatigue = [run, run]
    h.nudged = [{ id: 'own' }, { id: 'past' }, { id: 'now' }]
    h.employees = new Map<string, object>([['own', seven], ['past', seven], ['now', { id: 'e8', detachment_id: 's1', full_name: null }]])
    const s = await state()
    h.fatigue = []; h.nudged = []; h.employees = new Map()
    expect(s.counts.fatigue).toEqual(new Map([['s1', { count: 1, people: ['Guard One'] }]]))
    expect(s.counts.accessibility).toEqual(new Map([['s1', { count: 2, people: ['Guard Seven', 'Guard'] }]]))
  })
  // Catches: a training count reaching a supervisor the notice's custom audience leaves out, and the floor or the default muting everyone.
  it.each([
    ['custom audience without supervisors', true, [{ t: 'class_admin', c: 'deployment' }], ['past'], ['now', 'own']],
    ['audience that resolves to nobody (floor)', true, [{ t: 'class_admin', c: 'deployment' }], [], []],
    ['audience that includes the site supervisors', true, [{ t: 'detachment_supervisor' }], ['past'], []],
    ['legacy routing', false, [{ t: 'class_admin', c: 'deployment' }], ['past'], []],
  ])('%s', async (_name, routed, audience, resolved, muted) => {
    h.meta = { 'training.refresher_due': { route_via_registry: routed, audience } }
    h.audience = resolved
    const s = await state()
    h.meta = {}
    expect(s.recipients.filter((r) => r.muted.has('refreshers')).map((r) => r.userId).sort()).toEqual(muted)
  })
  // Catches: an expired line folded out of the daily expiry digest while the section carrying it follows the backlog digest alone.
  const officeOnly = { route_via_registry: true, audience: [{ t: 'class_admin', c: 'deployment' }] }
  it.each([
    ['backlog digest off, expiry digest on', { 'doc201.expired_backlog_digest': { enabled: false } }, false],
    ['backlog audience without supervisors, expiry digest on', { 'doc201.expired_backlog_digest': officeOnly }, false],
    ['both off', { 'doc201.expired_backlog_digest': { enabled: false }, 'document.expiry_digest': { enabled: false } }, true],
  ])('expired files, %s: muted %s', async (_name, meta, muted) => {
    h.meta = meta
    h.audience = ['past']
    const s = await state()
    h.meta = {}
    expect(s.recipients.map((r) => r.muted.has('files_expired'))).toEqual([muted, muted, muted])
  })
  // Catches: a night-shift round flagged after one morning's run being in no summary, or a round listed two mornings running.
  it('takes missed rounds flagged from yesterday 06:30 up to today 06:30 PHT, whatever their shift date', async () => {
    h.inspected = [{ id: 's1' }]
    const flagged = (id: string, created_at: string) => ({ id, detachment_id: 's1', kind: 'missed_round', status: 'open', created_at })
    const s = await state({ ...world(), inspection_findings: [
      flagged('a', '2027-03-06T22:00:00.000Z'), // 06:00 yesterday: yesterday's summary had it
      flagged('b', '2027-03-06T23:00:00.000Z'), // 07:00 yesterday, after that run
      flagged('c', '2027-03-07T22:00:00.000Z'), // 06:00 today
      flagged('d', '2027-03-07T23:00:00.000Z'), // 07:00 today: tomorrow's
    ] })
    h.inspected = []
    expect(s.counts.missed_rounds).toEqual(new Map([['s1', { count: 2 }]]))
  })
  // Catches: the rounds of a failed morning being in no summary, or an old record reaching back without limit.
  it.each([
    ['yesterday morning failed', '2027-03-05T22:31:00.000Z', 2],
    ['a 00:30 manual run covered only up to the morning before', '2027-03-06T16:30:00.000Z', 2],
    ['yesterday delivered', '2027-03-06T22:31:00.000Z', 1],
    ['a month-old record reaches back 7 days', '2027-02-01T00:00:00.000Z', 4],
  ])('missed rounds, %s', async (_name, lastSuccess, count) => {
    h.inspected = [{ id: 's1' }]
    const flags = ['2027-02-28T22:00:00.000Z', '2027-03-01T00:00:00.000Z', '2027-03-05T22:00:00.000Z', '2027-03-05T23:00:00.000Z', '2027-03-06T23:00:00.000Z']
    const s = await state({ ...world(), inspection_findings: flags.map((created_at, i) =>
      ({ id: `f${i}`, detachment_id: 's1', kind: 'missed_round', status: 'open', created_at })) }, [], lastSuccess)
    h.inspected = []
    expect(s.counts.missed_rounds).toEqual(new Map([['s1', { count }]]))
  })
  // Catches: missed rounds following the nudge's switch while the notice actually held back is the shift digest.
  it('mutes missed rounds with the shift digest, whose row it replaces', async () => {
    h.meta = { 'post_inspections.shift_digest': { enabled: false } }
    const s = await state()
    h.meta = {}
    expect(s.recipients.every((r) => r.muted.has('missed_rounds'))).toBe(true)
  })
  // Catches: a failed settings read silently using the 7-day default and replacing good summaries with wrong counts.
  it('throws when the training settings do not load', async () => {
    await expect(state(world(), ['app_settings'])).rejects.toThrow('training settings')
  })
})

describe('runGettingStarted', () => {
  const claims = new Set<string>()
  const asked: number[] = []
  const admin = () => fakeAdmin({ detachments: [site('s1')] }, [], (_name, args) => {
    asked.push(args.p_min_interval_seconds)
    const won = !claims.has(args.p_key)
    claims.add(args.p_key)
    return { data: won, error: null }
  })
  beforeEach(() => {
    claims.clear(); asked.length = 0; vi.clearAllMocks()
    h.release.mockImplementation(async (key: string) => { claims.delete(key) })
    h.notify.mockResolvedValue({ inAppExpected: true, inAppWritten: true })
  })
  // Catches: two overlapping runs both passing the history read and sending the same site's notice twice.
  it('sends once when two runs overlap, and the loser reports no failure', async () => {
    const results = await Promise.all([runGettingStarted(admin(), NOW), runGettingStarted(admin(), NOW)])
    expect(h.notify).toHaveBeenCalledTimes(1)
    expect(results.map((r) => r.failed)).toEqual([0, 0])
    // PHT calendar days: a claim made any time on D-7 or earlier is older than this, one from D-6 is not.
    expect(asked[0]).toBe(6 * 86_400 + 6.5 * 3_600)
  })
  // Catches: a failed send using up the week.
  it('gives the claim back when nothing was written', async () => {
    h.notify.mockResolvedValueOnce({ inAppExpected: true, inAppWritten: false })
    expect(await runGettingStarted(admin(), NOW)).toEqual({ sent: 0, failed: 1 })
    expect(await runGettingStarted(admin(), NOW)).toEqual({ sent: 1, failed: 0 })
  })
})

describe('runSupervisorSummaryWithDeps', () => {
  // Catches: a failed read deleting yesterday's summaries and telling everyone there is nothing to do.
  it('never calls replace when a loader fails', async () => {
    const replace = vi.fn()
    await expect(runSupervisorSummaryWithDeps({
      today: '2027-03-02', summaryEnabled: async () => true, lastSuccess: async () => null, load: async () => { throw new Error('read failed') },
      replace, gettingStarted: async () => ({ sent: 0, failed: 0 }),
    })).rejects.toThrow('read failed')
    expect(replace).not.toHaveBeenCalled()
  })
  // Catches: the 08:30 run notifying everyone twice, or not retrying a morning that was never delivered.
  it.each([
    ['06:30 delivered', async () => '2027-03-01T22:31:00.000Z', 0],
    ['this morning failed', async () => '2027-02-28T22:31:00.000Z', 1],
    ['only a 00:30 manual run succeeded', async () => '2027-03-01T16:30:00.000Z', 1],
    ['the record cannot be read', async () => { throw new Error('read failed') }, 1],
  ])('second run, %s', async (_name, lastSuccess, replaced) => {
    const replace = vi.fn()
    const result = await runSupervisorSummaryWithDeps({
      today: '2027-03-02', summaryEnabled: async () => true, lastSuccess,
      load: async () => ({ recipients: [], counts: {}, siteNames: new Map() }), replace, gettingStarted: async () => ({ sent: 0, failed: 0 }),
    })
    expect(replace).toHaveBeenCalledTimes(replaced)
    // A run that did nothing must not drag the duration baseline down.
    expect('skipped' in result).toBe(replaced === 0)
  })
})

describe('loadDar', () => {
  // Catches: a filed row past the 1,000-row response cap making a filed date read as missed.
  it('reads past the first 1,000 DAR rows before calling a date missed', async () => {
    const row = (work_date: string) => ({ detachment_id: 's1', work_date, draft_or_submitted: 'submitted', escalation_fired_at: null })
    const tables: Record<string, object[]> = {
      detachments: [{ id: 's1', name: 'Site A', dar_enabled_at: null, dar_entries: [{ work_date: '2027-03-01' }] }],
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
  // Catches: dates from before the site's first filing listed as missed, and "file today's report" after it was filed.
  it('starts at the first filed date and leaves a site filed today out of the reminder', async () => {
    const admin = fakeAdmin({
      detachments: [site('s1'), site('s2')],
      dar_entries: [entry('s1', TODAY), entry('s2', '2027-03-05')],
      dar_escalations: [{ detachment_id: 's1', work_date: '2027-03-07' }, { detachment_id: 's2', work_date: '2027-03-04' }, { detachment_id: 's2', work_date: '2027-03-06' }],
    })
    const dar = await loadDar(admin, TODAY)
    expect(dar.missed_dar).toEqual(new Map([['s2', { count: 1, dates: ['2027-03-06'] }]]))
    expect([...dar.dar_today!.keys()]).toEqual(['s2'])
  })
})

describe('loadDarSites', () => {
  // Catches: a draft, or a filing from before DAR was switched back on, counting as started, so the site is never told how to start.
  it('counts only filings made since the switch-on date', async () => {
    const on = (id: string) => ({ ...site(id), dar_enabled_at: '2027-02-28T16:00:00.000Z' }) // 00:00 PHT on Mar 1
    const sites = await loadDarSites(fakeAdmin({ detachments: [on('s1'), on('s2')], dar_entries: [
      entry('s1', '2027-02-28'), entry('s2', '2027-01-10'), { ...entry('s2', '2027-03-01'), draft_or_submitted: 'draft' },
      entry('s2', '2027-03-04'), entry('s2', '2027-03-02'),
    ] }))
    expect(sites.map((s) => [s.id, s.started, s.firstFiled])).toEqual([['s1', false, null], ['s2', true, '2027-03-02']])
  })
  // Catches: the rollout table and the morning run going back to one request per DAR site.
  it('reads any number of ordinary sites in one request', async () => {
    const admin = fakeAdmin({
      detachments: [site('s1'), site('s2'), { ...site('s3'), dar_enabled_at: '2027-03-01T00:00:00.000Z' }],
      dar_entries: [entry('s1', '2027-03-02'), entry('s3', '2027-03-02')],
    })
    const from = vi.spyOn(admin, 'from')
    expect((await loadDarSites(admin)).map((s) => s.firstFiled)).toEqual(['2027-03-02', null, '2027-03-02'])
    expect(from.mock.calls).toEqual([['detachments']])
  })
})
