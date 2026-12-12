// @vitest-environment jsdom
// Unit tests for the prod walk's pure parts (scripts/lib/prod-walk.mjs): the in-page <time> scanner (run under
// jsdom), flag validation, target selection, and the verdict / exit-code rules. The script itself
// (scripts/smoke-prod-walk.mjs) is I/O; its usage-error exits are checked by spawning it with no env.
import { spawnSync } from 'node:child_process'
import { mkdtempSync, readFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { afterAll, describe, expect, it } from 'vitest'
import { formatPhtDateTime } from '@/lib/datetime/pht-datetime'
import {
  scanTimes, parseWalkArgs, selectTargets, idsNeeded, fillPath, judgeVisit, exitCodeFor, tallyBlocked, runActs,
  WALK_TARGETS, WALK_SCENARIOS, RENDER_WRITER_RE, ID_REASONS, statusOk, isSignInPath, makeResolvers, runWalkSessions,
} from '../lib/prod-walk.mjs'

const INSTANT = '2026-10-04T12:05:09Z' // Sun 2026-10-04 20:05:09 PHT
const scan = (html: string, sel?: string) => {
  document.body.innerHTML = html
  return scanTimes(sel)
}
const timeEl = (datetime: string, text: string, extra = '') => `<time datetime="${datetime}"${extra}>${text}</time>`

describe('scanTimes', () => {
  it('passes the long preset (the intended " at " joiner), as the app really prints it', () => {
    const text = formatPhtDateTime(INSTANT, 'long')
    expect(text).toContain(' at ')
    expect(scan(timeEl(INSTANT, text)).bad).toEqual([])
  })
  it('passes the long preset with whitespace around the text', () => {
    expect(scan(timeEl(INSTANT, `\n  ${formatPhtDateTime(INSTANT, 'long')}  `)).bad).toEqual([])
  })
  it('passes weekdayLong', () => {
    const text = formatPhtDateTime(INSTANT, 'weekdayLong')
    expect(text).toMatch(/^Sun, October 4, 2026 at /)
    expect(scan(timeEl(INSTANT, text)).bad).toEqual([])
  })
  it('passes the long preset in the UTC zone, even where the Manila day differs', () => {
    const iso = '2026-10-04T20:05:00Z' // UTC Oct 4, Manila Oct 5
    const utc = formatPhtDateTime(iso, 'long', { timeZone: 'UTC' })
    const manila = formatPhtDateTime(iso, 'long')
    expect(utc.startsWith('October 4, 2026 at')).toBe(true)
    expect(manila.startsWith('October 5, 2026 at')).toBe(true)
    expect(scan(timeEl(iso, utc) + timeEl(iso, manila)).bad).toEqual([])
  })
  it('passes narrow / no-break spaces inside the date half and the time half', () => {
    const text = formatPhtDateTime(INSTANT, 'long').replace(' at ', ' at ').replace(/ (?=[AP]M)/, ' ')
    expect(scan(timeEl(INSTANT, text)).bad).toEqual([])
  })
  it('FLAGS a medium-style date half joined with " at " (Safari raw toLocaleString)', () => {
    const r = scan(timeEl(INSTANT, 'Oct 4, 2026 at 8:05 PM'))
    expect(r.bad).toEqual(['" at " join: Oct 4, 2026 at 8:05 PM'])
  })
  it('FLAGS " at " when the date half is the right style but the wrong day', () => {
    expect(scan(timeEl(INSTANT, 'October 5, 2026 at 8:05 PM')).bad).toHaveLength(1)
  })
  it('FLAGS a text with two " at " joins, or an empty time half', () => {
    expect(scan(timeEl(INSTANT, 'October 4, 2026 at 8:05 PM at 9:00 PM')).bad).toHaveLength(1)
    expect(scan(timeEl(INSTANT, 'October 4, 2026 at ')).bad.length).toBeGreaterThan(0)
  })
  it('FLAGS "Invalid Date" and NaN text', () => {
    expect(scan(timeEl(INSTANT, 'Invalid Date')).bad).toEqual(['bad text: Invalid Date'])
    expect(scan(timeEl(INSTANT, 'NaN:NaN PM')).bad).toEqual(['bad text: NaN:NaN PM'])
  })
  it('FLAGS empty / whitespace-only text', () => {
    expect(scan(timeEl(INSTANT, '')).bad).toEqual([`empty text for ${INSTANT}`])
    expect(scan(timeEl(INSTANT, '   ')).bad).toEqual([`empty text for ${INSTANT}`])
  })
  it('FLAGS a datetime that is neither YYYY-MM-DD nor parseable', () => {
    expect(scan(timeEl('not-a-date', 'x')).bad).toEqual(['invalid datetime not-a-date'])
  })
  it('passes a YYYY-MM-DD datetime and an ordinary date text', () => {
    expect(scan(timeEl('2026-10-04', 'Oct 4, 2026')).bad).toEqual([])
  })
  it('reports counts, titled and two samples; hits follows the selector', () => {
    const r = scan(
      `<div id="a">${timeEl('2026-10-04', 'Oct 4, 2026', ' title="Sun"')}${timeEl('2026-10-05', 'Oct 5, 2026')}</div>` +
      `<p>${timeEl('2026-10-06', 'Oct 6, 2026')}</p>`,
      '#a time[datetime]',
    )
    expect(r.all).toBe(3)
    expect(r.hits).toBe(2)
    expect(r.titled).toBe(1)
    expect(r.sample).toEqual(['Oct 4, 2026 | 2026-10-04 | Sun', 'Oct 5, 2026 | 2026-10-05'])
  })
  it('hits defaults to every time[datetime]; a <time> without datetime is ignored', () => {
    const r = scan(`${timeEl('2026-10-04', 'Oct 4, 2026')}<time>no attr</time>`)
    expect([r.all, r.hits]).toEqual([1, 1])
  })
  it('is self-contained: its source names no module-scope binding (it is serialised into the page)', () => {
    const src = scanTimes.toString()
    for (const outer of ['WALK_', 'RENDER_', 'HYDRATION_RE', 'formatPhtDateTime', 'import(']) expect(src).not.toContain(outer)
    // evaluates with only the page globals
    const standalone = new Function(`return (${src})`)()
    document.body.innerHTML = timeEl(INSTANT, formatPhtDateTime(INSTANT, 'weekdayLong'))
    expect(standalone().bad).toEqual([])
  })
})

describe('parseWalkArgs', () => {
  const ok = { base: 'https://prod.example', email: 'a@b.co' }
  const parse = (args: Record<string, string>, argv?: string[]) =>
    parseWalkArgs(args, argv ?? Object.entries(args).flatMap(([k, v]) => (v === 'true' ? [`--${k}`] : [`--${k}`, v])))

  it('accepts the minimum and applies defaults', () => {
    const { errors, opts } = parse(ok)
    expect(errors).toEqual([])
    expect(opts).toMatchObject({ base: 'https://prod.example', email: 'a@b.co', set: 'all', only: null, out: null, headed: false })
    expect(opts!.scenarios.map((s: { name: string }) => s.name)).toEqual(['iphone13-webkit', 'pixel7-chromium'])
  })
  it('requires --base (no default, not even localhost) and --email', () => {
    expect(parse({ email: 'a@b.co' }).errors.join()).toMatch(/--base .* is required/)
    expect(parse({ base: 'https://x.example' }).errors.join()).toMatch(/--email .* is required/)
    expect(parse({}, []).errors).toHaveLength(2)
    expect(parse({}, []).opts).toBeNull()
  })
  it('rejects a base that is not an http(s) URL and a malformed email', () => {
    expect(parse({ ...ok, base: 'x' }).errors.join()).toMatch(/http\(s\) URL/)
    expect(parse({ ...ok, base: 'ftp://x.example' }).errors.join()).toMatch(/http\(s\) URL/)
    expect(parse({ ...ok, email: 'nobody' }).errors.join()).toMatch(/not an email/)
  })
  it('strips trailing slashes from --base', () => {
    expect(parse({ ...ok, base: 'https://prod.example//' }).opts!.base).toBe('https://prod.example')
  })
  it.each(['pages', 'deep', 'all'])('accepts --set %s', (set) => {
    expect(parse({ ...ok, set }).opts!.set).toBe(set)
  })
  it('rejects an unknown --set', () => {
    expect(parse({ ...ok, set: 'everything' }).errors.join()).toMatch(/--set must be one of pages\|deep\|all/)
  })
  it('rejects an unknown --only site, naming it, before anything runs', () => {
    const r = parse({ ...ok, only: 'NoSuchSite' })
    expect(r.opts).toBeNull()
    expect(r.errors.join()).toMatch(/unknown --only site\(s\) for --set all: "NoSuchSite"/)
  })
  it('accepts exact site names (deep label, pages path) and rejects a site outside the chosen --set', () => {
    expect(parse({ ...ok, only: 'UirViewSheet (D),/dashboard/admin' }).opts!.only).toEqual(['UirViewSheet (D)', '/dashboard/admin'])
    expect(parse({ ...ok, set: 'pages', only: 'UirViewSheet (D)' }).errors.join()).toMatch(/unknown --only site/)
    expect(parse({ ...ok, set: 'deep', only: '/dashboard/admin' }).errors.join()).toMatch(/unknown --only site/)
  })
  it('--scenarios: subset ok, unknown rejected', () => {
    expect(parse({ ...ok, scenarios: 'pixel7-chromium' }).opts!.scenarios.map((s: { name: string }) => s.name)).toEqual(['pixel7-chromium'])
    expect(parse({ ...ok, scenarios: 'iphone13-webkit,nokia' }).errors.join()).toMatch(/unknown --scenarios: nokia/)
  })
  it('rejects unknown options, valued options without a value, a valued --headed and stray tokens', () => {
    expect(parse({ ...ok, bogus: 'x' }).errors.join()).toMatch(/unknown option --bogus/)
    expect(parse({ ...ok, out: 'true' }, ['--base', 'https://prod.example', '--email', 'a@b.co', '--out']).errors.join()).toMatch(/--out needs a value/)
    expect(parse({ ...ok, headed: 'false' }).errors.join()).toMatch(/--headed is a flag/)
    expect(parse(ok, ['--base', 'https://prod.example', '--email', 'a@b.co', 'stray']).errors.join()).toMatch(/unexpected argument "stray"/)
  })
  it('--headed and --out are carried', () => {
    expect(parse({ ...ok, headed: 'true', out: '/tmp/walk' }).opts).toMatchObject({ headed: true, out: '/tmp/walk' })
  })
})

describe('target data', () => {
  it('has 27 page targets and 21 deep targets with unique site names', () => {
    expect(WALK_TARGETS.filter((t: { set: string }) => t.set === 'pages')).toHaveLength(27)
    expect(WALK_TARGETS.filter((t: { set: string }) => t.set === 'deep')).toHaveLength(21)
    const sites = WALK_TARGETS.map((t: { site: string }) => t.site)
    expect(new Set(sites).size).toBe(sites.length)
    expect(sites.every((s: string) => !s.includes(','))).toBe(true)
  })
  it('every deep target names a selector; every {placeholder} has a reason string', () => {
    for (const t of WALK_TARGETS) {
      if (t.set === 'deep') expect(t.sel, t.site).toBeTruthy()
      for (const k of [...t.path.matchAll(/\{(\w+)\}/g)].map((m) => m[1])) {
        expect(t.needs, t.site).toContain(k)
        expect(ID_REASONS[k], k).toMatch(/^no prod data: /)
      }
    }
  })
  it('no target path is a render-writer page', () => {
    const { run } = selectTargets({ ids: Object.fromEntries(Object.keys(ID_REASONS).map((k) => [k, 'abc'])) })
    expect(run.length).toBe(WALK_TARGETS.length)
    for (const t of run) expect(RENDER_WRITER_RE.test(t.url), t.url).toBe(false)
  })
  it('RENDER_WRITER_RE matches the writers and not the read-only training pages', () => {
    for (const p of ['/dashboard/documents', '/dashboard/documents/x', '/dashboard/training', '/dashboard/training?a=1']) expect(RENDER_WRITER_RE.test(p), p).toBe(true)
    for (const p of ['/dashboard/admin/training/compliance', '/dashboard/documentsX', '/dashboard/admin/documents']) expect(RENDER_WRITER_RE.test(p), p).toBe(false)
  })
  it('the DAR day page is only a target through darBanner (a detachment with an active post running that weekday)', () => {
    const dar = WALK_TARGETS.filter((t: { path: string }) => t.path.includes('/manhour/dar'))
    expect(dar.map((t: { needs?: string[] }) => t.needs)).toEqual([['darBanner']])
  })
  it('scenarios are the two phones in Manila', () => {
    expect(WALK_SCENARIOS.map((s: { name: string; tz: string }) => [s.name, s.tz])).toEqual([['iphone13-webkit', 'Asia/Manila'], ['pixel7-chromium', 'Asia/Manila']])
  })
})

describe('selectTargets', () => {
  const all = Object.fromEntries(Object.keys(ID_REASONS).map((k) => [k, `id-${k}`]))
  it('with every id: all targets run, paths are filled, nothing unreached', () => {
    const { run, unreached } = selectTargets({ ids: all })
    expect(unreached).toEqual([])
    expect(run.find((t: { site: string }) => t.site === 'IncidentViewSheet (D)')!.url).toBe('/dashboard/reports/securityassistant/critical-incident?view=id-ciEmailed')
    expect(run.find((t: { site: string }) => t.site === 'CriticalIncidentBanner (D)')!.url).toBe('/dashboard/admin/manhour/dar/id-darBanner')
    expect(run.every((t: { url: string }) => !t.url.includes('{'))).toBe(true)
  })
  it('without ids: id-less targets run, the rest are unreached with a "no prod data" reason', () => {
    const { run, unreached } = selectTargets({ ids: {} })
    expect(run.every((t: { needs?: string[] }) => !t.needs?.length)).toBe(true)
    expect(unreached.length).toBeGreaterThan(0)
    expect(run.length + unreached.length).toBe(WALK_TARGETS.length)
    for (const u of unreached) expect(u.reason).toMatch(/^no prod data: /)
    expect(unreached.find((u: { site: string }) => u.site === 'CriticalIncidentBanner (D)')!.reason).toMatch(/active post/)
  })
  it('a single missing id only drops the targets that need it', () => {
    const { unreached } = selectTargets({ ids: { ...all, darBanner: null } })
    expect(unreached.map((u: { site: string }) => u.site)).toEqual(['CriticalIncidentBanner (D)'])
  })
  it('--set and --only narrow the list', () => {
    expect(selectTargets({ set: 'pages', ids: all }).run.every((t: { set: string }) => t.set === 'pages')).toBe(true)
    expect(selectTargets({ set: 'deep', ids: all }).run).toHaveLength(21)
    const one = selectTargets({ only: ['SoundoffHero (E)'], ids: {} })
    expect(one.run).toEqual([])
    expect(one.unreached.map((u: { site: string }) => u.site)).toEqual(['SoundoffHero (E)'])
  })
  it('idsNeeded lists only the keys the chosen targets use', () => {
    expect(idsNeeded(selectTargets({ only: ['SoundoffHero (E)', 'DutyTodayCard (E)'], ids: all }).run)).toEqual(['guardOnDuty', 'saOnDuty'])
    expect(idsNeeded(selectTargets({ only: ['/dashboard/admin'], ids: {} }).run)).toEqual([])
  })
  it('fillPath throws on a missing value instead of printing "null"', () => {
    expect(() => fillPath('/x/{det}', { det: null })).toThrow(/no value for \{det\}/)
  })
})

describe('verdicts and exit code', () => {
  const clean = { set: 'pages', status: 200, finalPath: '/dashboard', hydration: [], bad: [], openedBad: [] }
  it('a clean visit has no failures', () => {
    expect(judgeVisit(clean)).toEqual({ fails: [], unreached: null })
  })
  it.each([
    ['hydration', { hydration: ['Hydration failed because the server rendered text'] }],
    ['bad <time>', { bad: ['empty text for 2026-10-04'] }],
    ['bad <time> after opening the row', { openedBad: ['bad text: NaN'] }],
    ['nav error', { navError: 'Timeout 90000ms exceeded', status: null }],
    ['500', { status: 500 }],
    ['404', { status: 404 }],
    ['no response', { status: null }],
    ['sign-in bounce', { finalPath: '/login' }],
  ])('fails on %s', (_n, patch) => {
    expect(judgeVisit({ ...clean, ...patch }).fails.length).toBeGreaterThan(0)
  })
  it('2xx and 304 are fine', () => {
    for (const s of [200, 204, 299, 304]) expect(statusOk(s)).toBe(true)
    for (const s of [301, 302, 400, 500, null, undefined]) expect(statusOk(s as number)).toBe(false)
  })
  it('isSignInPath', () => {
    expect(isSignInPath('/login')).toBe(true)
    expect(isSignInPath('/dashboard/login-history')).toBe(false)
  })
  it('a deep visit with no hits, or nothing to click, is unreached and does not fail', () => {
    const deep = { ...clean, set: 'deep' }
    expect(judgeVisit({ ...deep, hits: 0 })).toEqual({ fails: [], unreached: 'selector never appeared' })
    expect(judgeVisit({ ...deep, hits: 3, acted: false }).unreached).toMatch(/nothing to act on/)
    expect(judgeVisit({ ...deep, hits: 3, acted: 'act failed: boom' }).unreached).toBe('act failed: boom')
    expect(judgeVisit({ ...deep, hits: 3, acted: true })).toEqual({ fails: [], unreached: null })
  })
  const report = (patch = {}) => ({ signIn: 'ok', fatal: null, sessions: { failed: [] }, results: [{ fails: [] }], ...patch })
  it('exit code: 0 clean; 1 on a failed visit, failed sign-in, unrevoked session or fatal error; unreached never fails', () => {
    expect(exitCodeFor(report())).toBe(0)
    expect(exitCodeFor(report({ results: [{ fails: [], unreached: 'selector never appeared' }] }))).toBe(0)
    expect(exitCodeFor(report({ results: [{ fails: [] }, { fails: ['status 500'] }] }))).toBe(1)
    expect(exitCodeFor(report({ signIn: 'FAILED: generateLink' }))).toBe(1)
    expect(exitCodeFor(report({ signIn: null }))).toBe(1)
    expect(exitCodeFor(report({ sessions: { failed: ['walk'] } }))).toBe(1)
    expect(exitCodeFor(report({ fatal: 'boom' }))).toBe(1)
  })
  it('tallyBlocked groups by reason and action', () => {
    expect(tallyBlocked([{ reason: 'POST' }, { reason: 'POST' }, { reason: 'server action', action: 'saveX' }])).toEqual({ POST: 2, 'server action (saveX)': 1 })
  })
})

describe('makeResolvers', () => {
  // A supabase-js stand-in: every builder method chains, and awaiting the chain resolves to what the table hands back.
  // Like the real client it RESOLVES with { error } on a failed read; it never throws.
  const called = new Set<string>()
  // Runs after this block: every builder method any resolver reached is a read.
  afterAll(() => {
    expect([...called].filter((m) => !['select', 'eq', 'gte', 'lte', 'is', 'not', 'order', 'limit', 'in'].includes(m))).toEqual([])
  })
  const fakeAdmin = (tables: Record<string, { data?: unknown; count?: number | null; error?: { message: string } | null }>) => ({
    from: (table: string) => {
      const res = { data: null, count: null, error: null, ...(tables[table] ?? { error: { message: 'no fake for ' + table } }) }
      const chain: any = new Proxy({}, { get: (_t, k) => (k === 'then' ? (ok: (v: unknown) => void) => ok(res) : (called.add(String(k)), () => chain)) })
      return chain
    },
  })
  const TODAY = '2026-10-09'

  it('has a resolver for every id the targets can need, and nothing else', () => {
    expect(Object.keys(makeResolvers(fakeAdmin({}), { today: TODAY })).sort()).toEqual(Object.keys(ID_REASONS).sort())
  })
  it('a failed read REJECTS naming the table instead of reporting no prod data', async () => {
    const r = makeResolvers(fakeAdmin({}), { today: TODAY })
    for (const k of Object.keys(ID_REASONS)) await expect(r[k](), k).rejects.toThrow(/no fake for/)
  })
  it('an empty table is no prod data (null), not an error', async () => {
    const empty = { data: [], count: 0 }
    const r = makeResolvers(fakeAdmin({ detachments: empty, guard_requests: empty, detachment_posts: empty, guard_soundoffs: empty, sa_soundoffs: empty, sa_critical_incidents: empty, guard_uirs: empty }), { today: TODAY })
    for (const k of Object.keys(ID_REASONS)) expect(await r[k](), k).toBeNull()
  })
  it('guardOnDuty picks a guard whose LAST sound-off today is a start', async () => {
    const data = [
      { guard_id: 'g1', type: 'start', submitted_at: '2026-10-09T00:00:00Z' },
      { guard_id: 'g2', type: 'start', submitted_at: '2026-10-09T00:10:00Z' },
      { guard_id: 'g1', type: 'end', submitted_at: '2026-10-09T09:00:00Z' },
    ]
    expect(await makeResolvers(fakeAdmin({ guard_soundoffs: { data } }), { today: TODAY }).guardOnDuty()).toBe('g2')
  })
  it('darBanner needs an active post that RUNS on the visited weekday (the page writes an empty-pool notification otherwise)', async () => {
    // 2026-10-08T17:00Z is Fri 2026-10-09 01:00 PHT -> the page is visited for a friday.
    const incidents = { data: [{ id: 'c1', incident_date: '2026-10-08T17:00:00Z', detachment_id: 'd1', last_emailed_at: null }] }
    const dar = (posts: object) => makeResolvers(fakeAdmin({ sa_critical_incidents: incidents, detachment_posts: posts }), { today: TODAY }).darBanner()
    await expect(dar({ data: [] })).resolves.toBeNull()
    await expect(dar({ data: [{ days_active: ['saturday', 'sunday'] }, { days_active: [] }, { days_active: null }] })).resolves.toBeNull()
    await expect(dar({ data: [{ days_active: ['saturday'] }, { days_active: ['thursday', 'friday'] }] })).resolves.toBe('d1/2026-10-09')
    await expect(dar({ data: [{ days_active: ['friday'] }] })).resolves.toBe('d1/2026-10-09')
    await expect(dar({ data: [{ days_active: ['thursday'] }] })).resolves.toBeNull() // a weekday off by one
    await expect(dar({ error: { message: 'posts down' } })).rejects.toThrow(/posts down/)
  })

})

describe('runWalkSessions', () => {
  const plan = { run: [{ set: 'pages', site: '/a' }, { set: 'deep', site: 'D' }] }
  const scenarios = [{ name: 's1' }, { name: 's2' }]
  const harness = (over: Record<string, unknown> = {}) => {
    const log: string[] = []
    const report: Record<string, unknown> = { signIn: null, fatal: null }
    const deps = {
      scenarios, plan, report,
      mintCookies: async () => { log.push('mint'); return ['c'] },
      openContext: async (sc: { name: string }, set: string) => { log.push(`open ${sc.name}/${set}`); return { close: async () => { log.push(`close ${sc.name}/${set}`) } } },
      visit: async (_ctx: unknown, sc: { name: string }, t: { site: string }) => { log.push(`visit ${sc.name} ${t.site}`) },
      revoke: async () => { log.push('revoke') },
      closePool: async () => { log.push('closePool') },
      ...over,
    }
    return { log, report, run: () => runWalkSessions(deps as never) }
  }
  const exitOf = (report: Record<string, unknown>) => exitCodeFor({ ...report, results: [], sessions: { minted: 1, revoked: 1, failed: [] } } as never)
  it('visits every scenario x set in its own context, then revokes once and closes the pool', async () => {
    const h = harness(); await h.run()
    expect(h.report.signIn).toBe('ok')
    expect(h.log).toEqual(['mint', 'open s1/pages', 'visit s1 /a', 'close s1/pages', 'open s1/deep', 'visit s1 D', 'close s1/deep',
      'open s2/pages', 'visit s2 /a', 'close s2/pages', 'open s2/deep', 'visit s2 D', 'close s2/deep', 'revoke', 'closePool'])
    expect(exitOf(h.report)).toBe(0)
  })
  it('a failed mint: no visit, still revokes (a half-minted session), sign-in FAILED -> exit 1', async () => {
    const h = harness({ mintCookies: async () => { throw new Error('otp refused\nstack') } }); await h.run()
    expect(h.report.signIn).toBe('FAILED: otp refused')
    expect(h.log).toEqual(['revoke', 'closePool'])
    expect(exitOf(h.report)).toBe(1)
  })
  it('a throwing visit: closes that context, records fatal, still revokes -> exit 1', async () => {
    const h = harness({ visit: async () => { throw new Error('browser gone') } }); await h.run()
    expect(h.report.fatal).toBe('browser gone')
    expect(h.log).toEqual(['mint', 'open s1/pages', 'close s1/pages', 'revoke', 'closePool'])
    expect(exitOf(h.report)).toBe(1)
  })
  it('a throwing openContext or closePool still revokes', async () => {
    const h = harness({ openContext: async () => { throw new Error('no ctx') }, closePool: async () => { throw new Error('pool') } }); await h.run()
    expect(h.report.fatal).toBe('no ctx')
    expect(h.log).toEqual(['mint', 'revoke'])
  })
})

describe('runActs', () => {
  const fakePage = (counts: Record<string, number>) => {
    const log: string[] = []
    const locator = (key: string) => ({
      first: () => ({ count: async () => counts[key] ?? 0, click: async () => { log.push(`click ${key}`) }, getAttribute: async () => (counts[key] ? '/x?sa=1' : null) }),
      count: async () => counts[key] ?? 0, fill: async (v: string) => { log.push(`fill ${v}`) }, blur: async () => {},
    })
    return {
      log,
      page: {
        locator, waitForTimeout: async (ms: number) => { log.push(`wait ${ms}`) },
        getByRole: (role: string, o: { name: unknown }) => locator(`${role}:${String(o.name)}`),
        goto: async (u: string) => { log.push(`goto ${u}`) },
      },
    }
  }
  it('clicks, waits and reports whether the last element was found', async () => {
    const { page, log } = fakePage({ 'button:/^Approved/': 1 })
    expect(await runActs(page, [{ click: { role: 'button', nameRe: '^Approved' } }, { wait: 5 }], { base: 'https://b', plus7: '2026-10-11' })).toBe(true)
    expect(log).toEqual(['click button:/^Approved/', 'wait 5'])
    expect(await runActs(fakePage({}).page, [{ click: { css: '.none' } }], { base: 'https://b', plus7: 'x' })).toBe(false)
  })
  it('fills the +7d placeholder and follows an href on the base', async () => {
    const { page, log } = fakePage({ 'input[name=d]': 1, 'a[href*=sa]': 1 })
    await runActs(page, [{ fillDate: { css: 'input[name=d]', value: '{plus7}' } }, { followHref: { css: 'a[href*=sa]' } }], { base: 'https://b.example', plus7: '2026-10-11' })
    expect(log).toEqual(['fill 2026-10-11', 'goto https://b.example/x?sa=1'])
  })
  it('throws on an unknown act', async () => {
    await expect(runActs(fakePage({}).page, [{ nope: 1 }], { base: 'b', plus7: 'x' })).rejects.toThrow(/unknown act/)
  })
})

describe('scripts/smoke-prod-walk.mjs', () => {
  const script = path.resolve(__dirname, '../smoke-prod-walk.mjs')
  const run = (args: string[]) => {
    // an empty cwd: there is no .env.local, so reaching the env read would show up as a different message
    const cwd = mkdtempSync(path.join(tmpdir(), 'prod-walk-'))
    return spawnSync(process.execPath, [script, ...args], { cwd, encoding: 'utf8', timeout: 60_000 })
  }
  it('no args: exit 2 with usage, before any env read', () => {
    const r = run([])
    expect(r.status).toBe(2)
    expect(r.stderr).toMatch(/--base .* is required/)
    expect(r.stderr).toMatch(/Usage: node scripts\/smoke-prod-walk\.mjs/)
    expect(r.stderr).not.toMatch(/\.env/)
  })
  it('an unknown --only site: exit 2 before env / network', () => {
    const r = run(['--base', 'https://prod.invalid', '--email', 'a@b.co', '--only', 'NoSuchSite'])
    expect(r.status).toBe(2)
    expect(r.stderr).toMatch(/unknown --only site\(s\).*"NoSuchSite"/)
    expect(r.stderr).not.toMatch(/\.env/)
  })
  it('valid flags but no .env.local: exit 2 at the env read (nothing minted)', () => {
    const r = run(['--base', 'https://prod.invalid', '--email', 'a@b.co'])
    expect(r.status).toBe(2)
    expect(r.stderr).toMatch(/cannot read \.env\.local/)
  })
  it('the script only SELECTs: no write call on a supabase client, no localhost default, no hardcoded email', () => {
    const src = readFileSync(script, 'utf8')
    expect(src).not.toMatch(/\.(insert|update|upsert|delete|rpc)\(/)
    expect(readFileSync(path.resolve(__dirname, '../lib/prod-walk.mjs'), 'utf8')).not.toMatch(/\.(insert|update|upsert|delete|rpc)\(/)
    expect(src).not.toMatch(/localhost|127\.0\.0\.1|@eaglewatch\.ph|@gmail\.com/)
    expect(src).toMatch(/resolveExistingUser/)
    expect(src).toMatch(/signOut\(token, 'local'\)/)
  })
})
