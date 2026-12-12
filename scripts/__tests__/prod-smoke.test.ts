import { describe, it, expect, vi } from 'vitest'
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  AUTO_DEPLOY_MAX_MS, BACKEND_DOWN_LABEL, BACKEND_DOWN_RETRY_MS, BOT_AUTHOR, CANARY_CONFIRM_MS, LIVE_GRACE_MS, MAX_REPORTS_PER_RUN, OUTCOMES, RATE_LIMIT_BUDGET_MS, RED_OUTCOMES, baselinesFromComments, buildCandidate, chooseRollbackTarget, classifyBackendDown, crashResult, decideOutcome, formatBaselineMarker, formatOutputs, formatResultMarker,
  hostOfStatus, isRed, parseBaselineMarkers, parseBuildMarker, parseResultMarkers, parseSmokeResult, planBypass, probeSupabase, readHealthProbe, readIdentity, renderComment, resultsFromComments,
  runReconcile, sampleLive, selectReports, backendNoteText, probeMisconfiguredText,
} from '../lib/prod-smoke.mjs'
import { createGh, main, spawnHealth, writeOutputs } from '../prod-smoke-report.mjs'

const SHA_A = 'a'.repeat(40)
const SHA_B = 'b'.repeat(40)
const SHA_C = 'c'.repeat(40)
const NOW = Date.parse('2026-10-12T12:00:00Z')
const iso = (minAgo: number) => new Date(NOW - minAgo * 60_000).toISOString().replace(/\.\d{3}Z$/, 'Z')

type Cand = ReturnType<typeof cand>
function cand(id: number, sha: string, host: string, minAgo: number, state = 'success', statusId = id * 10) {
  return { id: String(id), sha, host, createdAt: iso(minAgo), status: { id: String(statusId), state, createdAt: iso(minAgo - 1 < 0 ? 0 : minAgo - 1) } }
}

describe('build marker', () => {
  it('parses sha and host, either attribute order', () => {
    const sha = 'd'.repeat(40)
    expect(parseBuildMarker(`<head><meta name="ewi-build" content="${sha}:ewiapp-abc-team.vercel.app"/></head>`)).toEqual({ sha, host: 'ewiapp-abc-team.vercel.app' })
    expect(parseBuildMarker(`<meta content="${sha}:x.vercel.app" name="ewi-build">`)).toEqual({ sha, host: 'x.vercel.app' })
  })
  it('turns unknown parts into null fields and a missing tag into null', () => {
    expect(parseBuildMarker('<meta name="ewi-build" content="unknown:unknown">')).toEqual({ sha: null, host: null })
    expect(parseBuildMarker(`<meta name="ewi-build" content="${SHA_A}:unknown">`)).toEqual({ sha: SHA_A, host: null })
    expect(parseBuildMarker('<html><meta name="other" content="x:y"></html>')).toBeNull()
    expect(parseBuildMarker('')).toBeNull()
  })
})

describe('result marker', () => {
  const obj = { sha: SHA_A, deployment: '123', status: '456', vercel: 'ewiapp-abc.vercel.app', outcome: 'passed', observed: '2026-10-12T12:00:00Z', run: '789' }
  it('round-trips and has the exact shape', () => {
    const line = formatResultMarker(obj)
    expect(line).toBe(`<!-- prod-smoke-result v=1 sha=${SHA_A} deployment=123 status=456 vercel=ewiapp-abc.vercel.app outcome=passed observed=2026-10-12T12:00:00Z run=789 -->`)
    expect(parseResultMarkers(`hello\n${line}\nbye`)).toEqual([obj])
  })
  it('refuses to format an invalid value', () => {
    expect(() => formatResultMarker({ ...obj, outcome: 'great' })).toThrow(/outcome/)
    expect(() => formatResultMarker({ ...obj, sha: 'abc' })).toThrow(/sha/)
  })
  it('parses strictly: unknown/missing/duplicate keys and bad values are skipped', () => {
    const good = formatResultMarker(obj)
    const unknownKey = good.replace(' -->', ' extra=1 -->')
    const missing = good.replace(' run=789', '')
    const dup = good.replace(' -->', ' run=1 -->')
    const badOutcome = good.replace('outcome=passed', 'outcome=lgtm')
    const badSha = good.replace(SHA_A, 'zz')
    const badTime = good.replace('2026-10-12T12:00:00Z', '2026-10-12 12:00')
    const badVersion = good.replace('v=1', 'v=2')
    expect(parseResultMarkers([unknownKey, missing, dup, badOutcome, badSha, badTime, badVersion].join('\n'))).toEqual([])
    expect(parseResultMarkers(`${unknownKey}\n${good}`)).toEqual([obj])
  })
  it('only reads markers from github-actions[bot] comments, for the right sha', () => {
    const body = formatResultMarker(obj)
    const comments = [
      { user: { login: 'someone' }, body },
      { user: { login: BOT_AUTHOR }, body },
      { user: { login: BOT_AUTHOR }, body: formatResultMarker({ ...obj, sha: SHA_B }) },
      { user: { login: 'vercel[bot]' }, body },
    ]
    expect(resultsFromComments(comments, SHA_A)).toEqual([obj])
    expect(resultsFromComments(comments)).toHaveLength(2)
  })
})

describe('baseline marker', () => {
  const ok = { deployment: '17', created: '2026-10-12T11:00:00Z', run: '42' }
  it('round-trips through format and parse', () => {
    const line = formatBaselineMarker(ok)
    expect(line).toBe('<!-- prod-smoke-baseline v=1 deployment=17 created=2026-10-12T11:00:00Z run=42 -->')
    expect(parseBaselineMarkers(`text\n${line}\nmore`)).toEqual([ok])
  })
  it('refuses to format an invalid one', () => {
    expect(() => formatBaselineMarker({ ...ok, created: 'yesterday' })).toThrow(/created/)
    expect(() => formatBaselineMarker({ ...ok, deployment: 'abc' })).toThrow(/deployment/)
  })
  it('is strict: unknown, duplicate or missing keys and bad values are ignored, never partially read', () => {
    const wrap = (inner: string) => `<!-- prod-smoke-baseline v=1 ${inner} -->`
    for (const bad of [
      'deployment=17 created=2026-10-12T11:00:00Z',
      'deployment=17 created=2026-10-12T11:00:00Z run=42 extra=1',
      'deployment=17 deployment=18 created=2026-10-12T11:00:00Z run=42',
      'deployment=17 created=2026-10-12 run=42',
      'deployment=17 created=2026-13-45T99:00:00Z run=42',
      'deployment=x created=2026-10-12T11:00:00Z run=42',
      'deployment=17 created=2026-10-12T11:00:00Z run=',
      'garbage',
    ]) expect(parseBaselineMarkers(wrap(bad))).toEqual([])
    expect(parseBaselineMarkers('<!-- prod-smoke-baseline v=2 deployment=17 created=2026-10-12T11:00:00Z run=42 -->')).toEqual([])
  })
  it('is read from bot comments only', () => {
    const body = formatBaselineMarker(ok)
    expect(baselinesFromComments([{ user: { login: 'mallory' }, body }, { user: { login: BOT_AUTHOR }, body }, { body }])).toEqual([ok])
  })
  it('is a separate line from the result marker, which is unchanged', () => {
    const result = formatResultMarker({ sha: SHA_A, deployment: '1', status: '10', vercel: 'a.vercel.app', outcome: 'passed', observed: iso(1), run: '1' })
    const body = `${result}\n${formatBaselineMarker(ok)}`
    expect(parseResultMarkers(body)).toHaveLength(1)
    expect(parseBaselineMarkers(body)).toEqual([ok])
    expect(parseBaselineMarkers(result)).toEqual([])
  })
})

describe('decideOutcome', () => {
  const dep = cand(1, SHA_A, 'one.vercel.app', 60)
  const newer = cand(2, SHA_B, 'two.vercel.app', 30)
  const older = cand(0, SHA_C, 'zero.vercel.app', 120)
  const byHost = new Map([dep, newer, older].map((c) => [c.host, c]))
  const base = { deployment: dep, latestStatus: dep.status, healthy: true, live: { sha: SHA_A, host: 'one.vercel.app' }, deploymentsByHost: byHost, now: NOW }

  it('passed when the live host is this deployment', () => expect(decideOutcome(base)).toBe('passed'))
  it('build-failed beats everything, even an unhealthy site', () => {
    const failed = { ...dep.status, state: 'failure' }
    expect(decideOutcome({ ...base, latestStatus: failed, healthy: false })).toBe('build-failed')
    expect(decideOutcome({ ...base, latestStatus: { ...dep.status, state: 'error' } })).toBe('build-failed')
  })
  it('unhealthy is failed only for the deployment that is live', () => {
    expect(decideOutcome({ ...base, healthy: false })).toBe('failed')
  })
  it('an unhealthy site never marks a deployment that is not live as failed', () => {
    // a newer deployment is live and sick: the older one is simply superseded
    expect(decideOutcome({ ...base, healthy: false, live: { sha: SHA_B, host: 'two.vercel.app' } })).toBe('superseded')
    // an older one is live: this deployment never got there, whatever the health
    expect(decideOutcome({ ...base, healthy: false, live: { sha: SHA_C, host: 'zero.vercel.app' } })).toBe('not-live')
  })
  it('live unknown: only the newest candidate is decided (failed when unhealthy, unverified when healthy)', () => {
    expect(decideOutcome({ ...base, live: null, healthy: false, isNewest: true })).toBe('failed')
    expect(decideOutcome({ ...base, live: null, isNewest: true })).toBe('unverified')
    expect(decideOutcome({ ...base, live: { sha: null, host: null }, isNewest: true })).toBe('unverified')
    expect(decideOutcome({ ...base, live: null, healthy: false })).toBeNull()
    expect(decideOutcome({ ...base, live: null })).toBeNull()
    expect(decideOutcome({ ...base, live: { sha: null, host: null }, healthy: false, isNewest: false })).toBeNull()
  })
  it('rateLimited decides nothing about production: null, except a build failure', () => {
    expect(decideOutcome({ ...base, rateLimited: true, live: null, healthy: false, isNewest: true })).toBeNull()
    expect(decideOutcome({ ...base, rateLimited: true })).toBeNull()
    expect(decideOutcome({ ...base, rateLimited: true, latestStatus: { ...dep.status, state: 'failure' }, live: null, healthy: false })).toBe('build-failed')
  })
  it('superseded when a newer deployment is live', () => {
    expect(decideOutcome({ ...base, live: { sha: SHA_B, host: 'two.vercel.app' } })).toBe('superseded')
  })
  it('an older/unknown live deployment: undecided while fresh, not-live afterwards', () => {
    const fresh = { ...dep, status: { ...dep.status, createdAt: iso(2) } }
    expect(decideOutcome({ ...base, deployment: fresh, latestStatus: fresh.status, live: { sha: SHA_C, host: 'zero.vercel.app' } })).toBeNull()
    expect(decideOutcome({ ...base, live: { sha: SHA_C, host: 'zero.vercel.app' } })).toBe('not-live')
    expect(decideOutcome({ ...base, live: { sha: SHA_C, host: 'never-heard-of.vercel.app' } })).toBe('not-live')
  })
  describe('a live commit that contains this deployment (inverted createdAt, PR 1689 / 1683)', () => {
    // GitHub recorded the OLDER commit's deployment last: the live host's deployment is older by createdAt
    const live = { sha: SHA_C, host: 'zero.vercel.app' }
    it('superseded when liveContainsDeployment is true, even though the live deployment was created earlier', () => {
      expect(decideOutcome({ ...base, live, liveContainsDeployment: true })).toBe('superseded')
    })
    it('superseded straight away, not undecided while the deployment is still fresh', () => {
      const fresh = { ...dep, status: { ...dep.status, createdAt: iso(2) } }
      expect(decideOutcome({ ...base, deployment: fresh, latestStatus: fresh.status, live, liveContainsDeployment: true })).toBe('superseded')
      expect(decideOutcome({ ...base, deployment: fresh, latestStatus: fresh.status, live })).toBeNull()
    })
    it('not-live without the flag (default false): the createdAt rule alone does not hold', () => {
      expect(decideOutcome({ ...base, live })).toBe('not-live')
      expect(decideOutcome({ ...base, live, liveContainsDeployment: false })).toBe('not-live')
    })
    it('the flag changes nothing when this deployment is the live one, or on a build failure / rate limit', () => {
      expect(decideOutcome({ ...base, liveContainsDeployment: true })).toBe('passed')
      expect(decideOutcome({ ...base, healthy: false, liveContainsDeployment: true })).toBe('failed')
      expect(decideOutcome({ ...base, live, liveContainsDeployment: true, latestStatus: { ...dep.status, state: 'failure' } })).toBe('build-failed')
      expect(decideOutcome({ ...base, live, liveContainsDeployment: true, rateLimited: true })).toBeNull()
    })
    it('an unknown live host is still judged by isNewest only', () => {
      expect(decideOutcome({ ...base, live: null, liveContainsDeployment: true })).toBeNull()
    })
  })
  it('two deployments sharing one sha are told apart by host', () => {
    const redeploy = cand(3, SHA_A, 'redeploy.vercel.app', 10)
    const map = new Map([dep, redeploy].map((c) => [c.host, c]))
    const live = { sha: SHA_A, host: 'redeploy.vercel.app' }
    expect(decideOutcome({ ...base, deploymentsByHost: map, live })).toBe('superseded') // the earlier one is not what is live
    expect(decideOutcome({ ...base, deployment: redeploy, latestStatus: redeploy.status, deploymentsByHost: map, live })).toBe('passed')
  })
})

describe('sampleLive', () => {
  const healthy: Health = { healthy: true, checks: [{ path: '/login', status: 200, ok: true, reason: null, ms: 5 }] }
  const bad: Health = { healthy: false, checks: [{ path: '/login', status: 500, ok: false, reason: 'status 500', ms: 5 }] }
  const id = (h: string) => ({ sha: SHA_A, host: h })
  const now = () => 0 // these paths never back off on a 429

  it('returns the identity when both reads agree', async () => {
    const sleep = vi.fn()
    const r = await sampleLive({ identity: async () => id('a.vercel.app'), health: async () => healthy, sleep, now })
    expect(r).toEqual({ live: id('a.vercel.app'), ...healthy, rateLimited: false })
    expect(sleep).not.toHaveBeenCalled()
  })
  it('resamples when the alias switches between the reads, then takes the stable answer', async () => {
    const reads = ['old.vercel.app', 'new.vercel.app', 'new.vercel.app', 'new.vercel.app']
    const sleep = vi.fn()
    const r = await sampleLive({ identity: async () => id(reads.shift()!), health: async () => healthy, sleep, now })
    expect(r.live).toEqual(id('new.vercel.app'))
    expect(sleep).toHaveBeenCalledTimes(1)
    expect(sleep).toHaveBeenCalledWith(30_000)
  })
  it('gives up with a null identity after 3 disagreeing attempts', async () => {
    let n = 0
    const sleep = vi.fn()
    const r = await sampleLive({ identity: async () => id(`h${n++}.vercel.app`), health: async () => healthy, sleep, now })
    expect(r.live).toBeNull()
    expect(n).toBe(6)
    expect(sleep).toHaveBeenCalledTimes(2)
  })
  it('rechecks an unhealthy answer once after 60s before believing it', async () => {
    const answers = [bad, healthy]
    const sleep = vi.fn()
    const r = await sampleLive({ identity: async () => id('a.vercel.app'), health: async () => answers.shift()!, sleep, now })
    expect(r.healthy).toBe(true)
    expect(sleep).toHaveBeenCalledWith(60_000)
    const still = await sampleLive({ identity: async () => id('a.vercel.app'), health: async () => bad, sleep: async () => {}, now })
    expect(still.healthy).toBe(false)
    expect(still.rateLimited).toBe(false)
  })
  it('a 5xx gets exactly one 60s recheck, not the rate-limit backoff', async () => {
    const sleep = vi.fn()
    await sampleLive({ identity: async () => id('a.vercel.app'), health: async () => bad, sleep, now })
    expect(sleep.mock.calls).toEqual([[60_000]])
  })

  describe('rate limit (HTTP 429)', () => {
    const limited = (retryAfter: number | null = null, mitigated: string | null = 'challenge') => ({ sha: null, host: null, status: 429, mitigated, retryAfter })
    const bad429: Health = { healthy: false, checks: [{ path: '/login', status: 429, ok: false, reason: 'status 429, expected 200', ms: 5 }] }
    // a fake clock: sleeping advances it, and so can a slow health check
    const fakeClock = () => {
      const c = { t: 0, now: () => c.t, sleep: vi.fn(async (ms: number) => { c.t += ms }) }
      return c
    }

    it('backs off 30s at a time inside the 5-minute budget, then gives up as rateLimited', async () => {
      const { sleep, now } = fakeClock()
      const r = await sampleLive({ identity: async () => limited(), health: async () => bad429, sleep, now })
      expect(sleep.mock.calls.every(([ms]) => ms === 30_000)).toBe(true)
      expect(sleep).toHaveBeenCalledTimes(RATE_LIMIT_BUDGET_MS / 30_000)
      expect(r).toEqual({ live: null, healthy: false, rateLimited: true, checks: bad429.checks, limitInfo: { status: 429, mitigated: 'challenge', retryAfter: null } })
    })
    it('waits the Retry-After seconds clamped to 30..120 s, and never past the budget', async () => {
      const waits = async (retryAfter: number) => {
        const { sleep, now } = fakeClock()
        await sampleLive({ identity: async () => limited(retryAfter), health: async () => bad429, sleep, now })
        return sleep.mock.calls.map(([ms]) => ms)
      }
      expect(await waits(600)).toEqual([120_000, 120_000]) // a third would pass the 5 minutes
      expect(await waits(5)).toEqual(Array(10).fill(30_000))
      expect(await waits(45)).toEqual(Array(6).fill(45_000))
    })
    it('recovers when a retry gets a real answer', async () => {
      let blocked = true
      const clock = fakeClock()
      const sleep = vi.fn(async (ms: number) => { blocked = false; await clock.sleep(ms) })
      const r = await sampleLive({
        identity: async () => (blocked ? limited() : id('a.vercel.app')),
        health: async () => (blocked ? bad429 : healthy),
        sleep, now: clock.now,
      })
      expect(sleep.mock.calls).toEqual([[30_000]])
      expect(r).toEqual({ live: id('a.vercel.app'), ...healthy, rateLimited: false })
    })
    it('a 429 on a health check alone (identity fine) is rateLimited too', async () => {
      const r = await sampleLive({ identity: async () => id('a.vercel.app'), health: async () => bad429, sleep: async () => {}, now: fakeClock().now })
      expect(r).toMatchObject({ live: null, healthy: false, rateLimited: true, limitInfo: { status: 429, mitigated: null, retryAfter: null } })
    })
    it('an unhealthy recheck that turns into a 429 is backed off, not believed', async () => {
      const answers = [bad, bad429]
      const { sleep, now } = fakeClock()
      const r = await sampleLive({ identity: async () => id('a.vercel.app'), health: async () => answers.shift() ?? bad429, sleep, now })
      expect(r.rateLimited).toBe(true)
      expect(sleep.mock.calls[0]).toEqual([60_000])
    })
    it('R1-B2: the budget is elapsed time, so slow health checks cannot run past it', async () => {
      const clock = fakeClock()
      let samples = 0
      const health = async () => { samples++; clock.t += 2 * 60_000; return bad429 } // every sample costs 2 minutes
      const r = await sampleLive({ identity: async () => limited(), health, sleep: clock.sleep, now: clock.now })
      expect(r.rateLimited).toBe(true)
      expect(samples).toBeLessThanOrEqual(3) // 11 samples (the sleep-only count) would be 22+ minutes
      expect(clock.t).toBeLessThanOrEqual(RATE_LIMIT_BUDGET_MS + 2 * 60_000)
    })
    it('R1-B2: a back-off that would pass the deadline is not slept', async () => {
      const clock = fakeClock()
      const health = async () => { clock.t += 4 * 60_000; return bad429 }
      const r = await sampleLive({ identity: async () => limited(), health, sleep: clock.sleep, now: clock.now })
      expect(r.rateLimited).toBe(true)
      expect(clock.sleep.mock.calls).toEqual([[30_000]]) // 4:00 + 0:30 fits; the next sample ends at 8:30 and nothing more is slept
    })
  })
})

describe('classifyBackendDown (issue 2055: Supabase down is not a verdict on the deploy)', () => {
  const ok = (path: string) => ({ path, status: 200, ok: true, reason: null, ms: 5 })
  const healthDown = { path: '/api/public/health', status: 503, ok: false, reason: 'status 503, expected 200; body does not contain "\\"ok\\":true"', ms: 5 }
  const probe = (status: number, json: unknown) => ({ status, json })

  it('health 503 + db down -> backend-down, naming the down check', () => {
    const checks = [ok('/login'), ok('/'), healthDown]
    expect(classifyBackendDown(checks, probe(503, { ok: false, checks: { db: 'fail', auth: 'ok' } }))).toEqual(['db'])
    expect(classifyBackendDown(checks, probe(503, { ok: false, checks: { db: 'ok', auth: 'fail' } }))).toEqual(['auth'])
    expect(classifyBackendDown(checks, probe(503, { ok: false, checks: { db: 'fail', auth: 'fail' } }))).toEqual(['db', 'auth'])
  })
  it('health 503 + another page failing -> failed (null)', () => {
    const checks = [{ path: '/login', status: 500, ok: false, reason: 'status 500', ms: 5 }, ok('/'), healthDown]
    expect(classifyBackendDown(checks, probe(503, { ok: false, checks: { db: 'fail', auth: 'ok' } }))).toBeNull()
  })
  it('a failing check that is not a 503 from the health path -> failed (null)', () => {
    const timedOut = { path: '/api/public/health', status: null, ok: false, reason: 'network error: timed out after 15s', ms: 5 }
    expect(classifyBackendDown([ok('/login'), timedOut], probe(503, { ok: false, checks: { db: 'fail', auth: 'ok' } }))).toBeNull()
    const five00 = { ...healthDown, status: 500 }
    expect(classifyBackendDown([ok('/login'), five00], probe(503, { ok: false, checks: { db: 'fail', auth: 'ok' } }))).toBeNull()
  })
  it('health 503 whose body reports ok, is unparseable, or is not the health shape -> failed (null)', () => {
    const checks = [ok('/login'), healthDown]
    expect(classifyBackendDown(checks, probe(503, { ok: true, checks: { db: 'ok', auth: 'ok' } }))).toBeNull()
    expect(classifyBackendDown(checks, probe(503, null))).toBeNull() // unparseable body
    expect(classifyBackendDown(checks, probe(503, 'down'))).toBeNull()
    expect(classifyBackendDown(checks, probe(503, { ok: false }))).toBeNull()
    expect(classifyBackendDown(checks, probe(503, { ok: false, checks: { db: 'ok' } }))).toBeNull()
    expect(classifyBackendDown(checks, probe(503, { ok: false, checks: { db: null, auth: 'ok' } }))).toBeNull()
  })
  it('a probe that no longer answers 503 (or never answered) -> failed (null)', () => {
    const checks = [ok('/login'), healthDown]
    expect(classifyBackendDown(checks, probe(200, { ok: true, checks: { db: 'ok', auth: 'ok' } }))).toBeNull()
    expect(classifyBackendDown(checks, probe(502, null))).toBeNull()
    expect(classifyBackendDown(checks, null)).toBeNull()
  })
  it('a healthy set (nothing failing) is never backend-down', () => {
    expect(classifyBackendDown([ok('/login')], probe(503, { ok: false, checks: { db: 'fail', auth: 'ok' } }))).toBeNull()
  })
})

describe('sampleLive: backend down (issue 2055)', () => {
  const id = { sha: SHA_A, host: 'a.vercel.app' }
  const login = { path: '/login', status: 200, ok: true, reason: null, ms: 5 }
  const healthDown = { path: '/api/public/health', status: 503, ok: false, reason: 'status 503', ms: 5 }
  const down: Health = { healthy: false, checks: [login, healthDown] }
  const healthy: Health = { healthy: true, checks: [login] }
  const dbDown = { status: 503, json: { ok: false, checks: { db: 'fail', auth: 'ok' } } }
  const authDown = { status: 503, json: { ok: false, checks: { db: 'ok', auth: 'fail' } } }
  const confirmAll = async (names: string[]) => ({ configured: true, down: names })
  const run = (health: () => Promise<Health>, healthBody?: () => Promise<unknown>, supabaseProbe: unknown = confirmAll) =>
    sampleLive({ identity: async () => id, health, healthBody, supabaseProbe, sleep: async () => {}, now: () => 0 } as Parameters<typeof sampleLive>[0])

  it('both the first and the rechecked sample Supabase-down -> backendDown names the down checks', async () => {
    const bodies = [dbDown, authDown]
    const r = await run(async () => down, async () => bodies.shift())
    expect(r.healthy).toBe(false)
    expect(r.backendDown).toEqual(['db', 'auth'])
  })
  it('probes once per unhealthy sample, never for a healthy one', async () => {
    const body = vi.fn(async () => dbDown)
    await run(async () => healthy, body, async () => ({ configured: true, down: [] as string[] }))
    expect(body).not.toHaveBeenCalled()
    await run(async () => down, body)
    expect(body).toHaveBeenCalledTimes(2)
  })
  it('only the first sample Supabase-down (the recheck fails otherwise) -> not backend-down', async () => {
    const answers = [down, { healthy: false, checks: [{ ...login, ok: false, status: 500 }, healthDown] }]
    const r = await run(async () => answers.shift()!, async () => dbDown)
    expect(r.backendDown).toBeUndefined()
  })
  it('only the rechecked sample Supabase-down -> not backend-down', async () => {
    const bodies = [{ status: 503, json: null }, dbDown]
    const r = await run(async () => down, async () => bodies.shift())
    expect(r.backendDown).toBeUndefined()
  })
  it('recovery on the recheck is healthy, with no backendDown', async () => {
    const answers = [down, healthy]
    const r = await run(async () => answers.shift()!, async () => dbDown)
    expect(r.healthy).toBe(true)
    expect(r.backendDown).toBeUndefined()
  })
  it('without a healthBody dep, or when it throws, an unhealthy sample is just unhealthy', async () => {
    expect((await run(async () => down)).backendDown).toBeUndefined()
    expect((await run(async () => down, async () => { throw new Error('boom') })).backendDown).toBeUndefined()
  })
  it('R1-B1: the deployment health 503 alone is not enough: no supabaseProbe dep -> failed, with the unconfigured note', async () => {
    const r = await run(async () => down, async () => dbDown, null)
    expect(r.backendDown).toBeUndefined()
    expect(r.backendNote).toEqual({ kind: 'unconfigured', names: ['db'] })
  })
  it('R1-B1: an unconfigured direct probe fails closed with the unconfigured note', async () => {
    const r = await run(async () => down, async () => dbDown, async () => ({ configured: false }))
    expect(r.backendDown).toBeUndefined()
    expect(r.backendNote).toEqual({ kind: 'unconfigured', names: ['db'] })
  })
  it('R1-B1: Supabase answering directly means a deployment-side problem: not backend-down, noted', async () => {
    const r = await run(async () => down, async () => dbDown, async () => ({ configured: true, down: [] }))
    expect(r.healthy).toBe(false)
    expect(r.backendDown).toBeUndefined()
    expect(r.backendNote).toEqual({ kind: 'supabase-up', names: ['db'] })
  })
  it('R2-B1: every component the health body claims down must be confirmed: a partial confirmation stays failed, noting the unconfirmed one', async () => {
    const both = { status: 503, json: { ok: false, checks: { db: 'fail', auth: 'fail' } } }
    const probe = vi.fn(async (_names: string[]) => ({ configured: true, down: ['auth'] }))
    const r = await run(async () => down, async () => both, probe)
    expect(probe).toHaveBeenCalledWith(['db', 'auth'])
    expect(r.healthy).toBe(false)
    expect(r.backendDown).toBeUndefined()
    expect(r.backendNote).toEqual({ kind: 'supabase-up', names: ['db'], confirmed: ['auth'] })
    // R3-F1: the note must not claim Supabase answers while a component is confirmed down
    const text = backendNoteText(r.backendNote)
    expect(text).toContain('Supabase auth is down, but db answers directly')
    expect(text).toContain('own db config also looks broken')
    expect(text).not.toContain('Supabase answers directly')
  })
  it('R3-F1: nothing confirmed keeps the original supabase-up wording and carries no confirmed field', async () => {
    const r = await run(async () => down, async () => dbDown, async () => ({ configured: true, down: [] }))
    expect(r.backendNote).toEqual({ kind: 'supabase-up', names: ['db'] })
    expect(backendNoteText(r.backendNote)).toBe("Supabase answers directly: the deployment's own backend config looks broken (its health check reported db down)")
  })
  it('R1-B1: all the claimed components confirmed down is backend-down, with every name', async () => {
    const both = { status: 503, json: { ok: false, checks: { db: 'fail', auth: 'fail' } } }
    const r = await run(async () => down, async () => both, async (names: string[]) => ({ configured: true, down: names }))
    expect(r.backendDown).toEqual(['db', 'auth'])
    expect(r.backendNote).toBeUndefined()
  })
  it('R1-B1: a throwing direct probe fails closed', async () => {
    const r = await run(async () => down, async () => dbDown, async () => { throw new Error('boom') })
    expect(r.backendDown).toBeUndefined()
    expect(r.backendNote?.kind).toBe('unconfigured')
  })
  // Issue 2125: a healthy sample never asks the probe about a CLAIMED component (there is none), but it calls it once as a canary for
  // both names. A probe that reports anything down while the deployment's own health answered 200 is misconfigured.
  const canaryUp = async () => ({ configured: true, down: [] as string[] })
  const sharedRun = (state: object, health: () => Promise<Health>, healthBody: () => Promise<unknown>, supabaseProbe: unknown) =>
    sampleLive({ identity: async () => id, health, healthBody, supabaseProbe, probeState: state, sleep: async () => {}, now: () => 0 } as Parameters<typeof sampleLive>[0])

  it('R1-B1 (updated for 2125): a healthy sample asks the probe once, as a canary for both names, and carries no note when it answers up', async () => {
    const probe = vi.fn(async (_names: string[]) => ({ configured: true, down: [] as string[] }))
    const r = await run(async () => healthy, async () => dbDown, probe)
    expect(probe).toHaveBeenCalledTimes(1)
    expect(probe).toHaveBeenCalledWith(['db', 'auth'])
    expect(r.backendNote).toBeUndefined()
    expect(r.probeMisconfigured).toBeUndefined()
    expect(r.healthy).toBe(true)
  })
  it('2125: healthy + canary reports down -> probeMisconfigured names it, and the sample itself is still healthy', async () => {
    const r = await run(async () => healthy, undefined, async () => ({ configured: true, down: ['db'] }))
    expect(r.healthy).toBe(true)
    expect(r.probeMisconfigured).toEqual(['db'])
    expect((await run(async () => healthy, undefined, confirmAll)).probeMisconfigured).toEqual(['db', 'auth'])
  })
  it('2125: the canary runs once per run, however many samples there are, and a verdict sticks', async () => {
    const probe = vi.fn(async (_names: string[]) => ({ configured: true, down: ['auth'] }))
    const state = {}
    const first = await sharedRun(state, async () => healthy, async () => ok200, probe)
    const second = await sharedRun(state, async () => healthy, async () => ok200, probe)
    expect(probe).toHaveBeenCalledTimes(2) // one canary = the probe plus its confirming second probe (R1-F1); the second sample asks nothing
    expect(first.probeMisconfigured).toEqual(['auth'])
    expect(second.probeMisconfigured).toEqual(['auth'])
  })
  it('2125: after a misconfigured canary a later unhealthy sample in the same run fails closed, never backend-down', async () => {
    const probe = vi.fn(async (names: string[]) => (names.length === 2 && probe.mock.calls.length === 1 ? { configured: true, down: ['db', 'auth'] } : { configured: true, down: names }))
    const state = {}
    await sharedRun(state, async () => healthy, async () => ok200, probe)
    const r = await sharedRun(state, async () => down, async () => dbDown, probe)
    expect(r.healthy).toBe(false)
    expect(r.backendDown).toBeUndefined()
    expect(r.probeMisconfigured).toEqual(['db', 'auth'])
    expect(probe).toHaveBeenCalledTimes(2) // the canary's probe and its confirmation; the unhealthy samples did not even ask it
  })
  it('2125: a canary that throws counts as misconfigured (fail closed)', async () => {
    const r = await run(async () => healthy, undefined, async () => { throw new Error('ETIMEDOUT') })
    expect(r.healthy).toBe(true)
    expect(r.probeMisconfigured).toEqual(['db', 'auth'])
  })
  it('2125: an unconfigured probe (or none) skips the canary silently', async () => {
    const probe = vi.fn(async (_names: string[]) => ({ configured: false }))
    const r = await run(async () => healthy, undefined, probe)
    expect(probe).toHaveBeenCalledTimes(1) // asked once, answered "not configured": nothing to say
    expect(r.probeMisconfigured).toBeUndefined()
    expect((await run(async () => healthy, undefined, null)).probeMisconfigured).toBeUndefined()
    expect((await run(async () => healthy, undefined, async () => null)).probeMisconfigured).toBeUndefined()
  })
  it('2125: an unhealthy run never runs the canary (only a healthy sample proves the deployment answers)', async () => {
    const probe = vi.fn(canaryUp)
    await run(async () => down, async () => ({ status: 503, json: null }), probe)
    expect(probe).not.toHaveBeenCalled()
    // recovery on the recheck IS a healthy sample: the canary runs then
    const answers = [down, healthy]
    const r = await run(async () => answers.shift()!, async () => dbDown, probe)
    expect(r.healthy).toBe(true)
    expect(probe).toHaveBeenCalledWith(['db', 'auth'])
  })
  // R1-F1: one unconfirmed canary probe must not latch "misconfigured" for the whole run. Confirm first: a health re-read that now answers 503
  // means Supabase is really going down (no latch, ask again on a later healthy sample); a health that stays up gets one more probe after a short wait.
  const ok200 = { status: 200, json: { ok: true, checks: { db: 'ok', auth: 'ok' } } }
  const sleeps = () => {
    const calls: number[] = []
    return { calls, sleep: async (ms: number) => { calls.push(ms) } }
  }
  it('R1-F1 (1): first sample 503, recheck 200, canary probe 5xx, health re-read 200, second probe fine -> no latch, silent green run', async () => {
    const answers = [down, healthy]
    const bodies = [dbDown, ok200] // sample 1 classify, then the canary's health re-read
    const probes = [{ configured: true, down: ['db'] }, { configured: true, down: ['db', 'auth'] }, { configured: true, down: [] as string[] }]
    const probe = vi.fn(async (_n: string[]) => probes.shift())
    const { calls, sleep } = sleeps()
    const r = await sampleLive({ identity: async () => id, health: async () => answers.shift()!, healthBody: async () => bodies.shift(), supabaseProbe: probe, sleep, now: () => 0 } as Parameters<typeof sampleLive>[0])
    expect(r.healthy).toBe(true)
    expect(r.probeMisconfigured).toBeUndefined()
    expect(probe).toHaveBeenCalledTimes(3)
    expect(calls).toContain(CANARY_CONFIRM_MS)
    expect(CANARY_CONFIRM_MS).toBeLessThanOrEqual(10_000)
  })
  it('R1-F1 (2): sample 1 healthy, canary probe down, health re-read 503 -> no latch, and the later 503 samples are backend-down', async () => {
    const state: { checked?: boolean; misconfigured?: string[] } = {}
    const probe = vi.fn(async (n: string[]) => ({ configured: true, down: n }))
    const { calls, sleep } = sleeps()
    const mk = (health: () => Promise<Health>) => sampleLive({ identity: async () => id, health, healthBody: async () => dbDown, supabaseProbe: probe, probeState: state, sleep, now: () => 0 } as Parameters<typeof sampleLive>[0])
    const first = await mk(async () => healthy)
    expect(first.healthy).toBe(true)
    expect(first.probeMisconfigured).toBeUndefined()
    expect(state.misconfigured).toBeUndefined()
    expect(state.checked).toBeFalsy() // a later healthy sample asks again
    expect(probe).toHaveBeenCalledTimes(1) // no second probe: the health re-read already explains it
    expect(calls).not.toContain(CANARY_CONFIRM_MS)
    const next = await mk(async () => down)
    expect(next.backendDown).toEqual(['db'])
    expect(next.probeMisconfigured).toBeUndefined()
  })
  it('R1-F1 (3): the probe down twice while health stays healthy still latches, after the short wait', async () => {
    const probe = vi.fn(async (_n: string[]) => ({ configured: true, down: ['db'] }))
    const { calls, sleep } = sleeps()
    const r = await sampleLive({ identity: async () => id, health: async () => healthy, healthBody: async () => ok200, supabaseProbe: probe, sleep, now: () => 0 } as Parameters<typeof sampleLive>[0])
    expect(probe).toHaveBeenCalledTimes(2)
    expect(calls).toEqual([CANARY_CONFIRM_MS])
    expect(r.probeMisconfigured).toEqual(['db'])
  })
  it('R1-F1: a probe that is down once and then throws still latches; one that is down once and then unconfigured does not', async () => {
    const throwing = [async () => ({ configured: true, down: ['auth'] }), async () => { throw new Error('ETIMEDOUT') }]
    const r = await run(async () => healthy, async () => ok200, async (n: string[]) => throwing.shift()!())
    expect(r.probeMisconfigured).toEqual(['db', 'auth'])
    const gone = [{ configured: true, down: ['auth'] }, { configured: false }]
    expect((await run(async () => healthy, async () => ok200, async () => gone.shift())).probeMisconfigured).toBeUndefined()
  })
  it('2125: the misconfigured line names the components and the secrets, never a URL or key', () => {
    const t = probeMisconfiguredText(['db', 'auth'])
    expect(t).toBe('Supabase probe misconfigured: db and auth reported down while production health was 200 — check secrets NEXT_PUBLIC_SUPABASE_URL / NEXT_PUBLIC_SUPABASE_ANON_KEY')
    expect(probeMisconfiguredText(['db'])).toContain('probe misconfigured: db reported down')
    expect(t).not.toMatch(/https?:/)
  })
})

describe('probeSupabase (R1-B1: the runner asks Supabase directly)', () => {
  const URL_OK = 'https://abcdefghij.supabase.co'
  const KEY = 'anon-key-for-tests-0123456789'
  const answer = (status: number) => vi.fn(async (..._a: unknown[]) => new Response('{}', { status }))
  const asFetch = (f: unknown) => f as unknown as typeof fetch

  it('auth: GET <url>/auth/v1/health with apikey + Authorization bearer anon, nothing else secret', async () => {
    const f = answer(200)
    const r = await probeSupabase(['auth'], { url: URL_OK, anonKey: KEY, fetch: asFetch(f) })
    expect(r).toEqual({ configured: true, down: [] })
    const [url, init] = f.mock.calls[0] as unknown as [string, RequestInit]
    expect(url).toBe('https://abcdefghij.supabase.co/auth/v1/health')
    expect(init.method).toBe('GET')
    expect(init.redirect).toBe('manual')
    expect(init.signal).toBeInstanceOf(AbortSignal)
    expect(init.headers).toEqual({ 'user-agent': 'claude-pipeline-smoke/1', apikey: KEY, authorization: `Bearer ${KEY}` })
  })
  it('R2-F1: db: GET <url>/rest/v1/payroll_batches?select=id&limit=1 (a real table anon is denied: a 401 permission-denied comes from Postgres, so it is up)', async () => {
    const f = answer(401)
    const r = await probeSupabase(['db'], { url: `${URL_OK}/`, anonKey: KEY, fetch: asFetch(f) })
    expect(r).toEqual({ configured: true, down: [] })
    const [url] = f.mock.calls[0] as unknown as [string]
    expect(url).toBe('https://abcdefghij.supabase.co/rest/v1/payroll_batches?select=id&limit=1')
  })
  it('down = status >= 500, a network error or a timeout; anything < 500 is up', async () => {
    expect(await probeSupabase(['db'], { url: URL_OK, anonKey: KEY, fetch: asFetch(answer(503)) })).toEqual({ configured: true, down: ['db'] })
    expect(await probeSupabase(['auth'], { url: URL_OK, anonKey: KEY, fetch: asFetch(answer(500)) })).toEqual({ configured: true, down: ['auth'] })
    expect(await probeSupabase(['auth'], { url: URL_OK, anonKey: KEY, fetch: asFetch(answer(499)) })).toEqual({ configured: true, down: [] })
    const boom = asFetch(async () => { throw new Error('ECONNREFUSED') })
    expect(await probeSupabase(['db', 'auth'], { url: URL_OK, anonKey: KEY, fetch: boom })).toEqual({ configured: true, down: ['db', 'auth'] })
    const hang = asFetch((_u: string, init: RequestInit) => new Promise((_res, rej) => { init.signal?.addEventListener('abort', () => rej(new Error('aborted'))) }))
    expect(await probeSupabase(['db'], { url: URL_OK, anonKey: KEY, fetch: hang, timeoutMs: 20 })).toEqual({ configured: true, down: ['db'] })
  })
  it('probes only the named components, only from the fixed list', async () => {
    const f = answer(200)
    await probeSupabase(['db', 'auth', 'evil'], { url: URL_OK, anonKey: KEY, fetch: asFetch(f) })
    expect(f).toHaveBeenCalledTimes(2)
    await probeSupabase([], { url: URL_OK, anonKey: KEY, fetch: asFetch(f) })
    expect(f).toHaveBeenCalledTimes(2)
  })
  it('missing or invalid config is { configured: false } and sends nothing (https only, no credentials, no key junk)', async () => {
    const f = answer(200)
    const bad = [
      { url: undefined, anonKey: KEY }, { url: URL_OK, anonKey: undefined }, { url: '', anonKey: KEY }, { url: URL_OK, anonKey: '  ' },
      { url: 'http://abcdefghij.supabase.co', anonKey: KEY }, { url: 'not a url', anonKey: KEY },
      { url: 'https://user:pw@abcdefghij.supabase.co', anonKey: KEY }, { url: 'https://abcdefghij.supabase.co/x?y=1', anonKey: KEY },
      { url: URL_OK, anonKey: 'short' }, { url: URL_OK, anonKey: `${KEY}\nX-Evil: 1` },
    ]
    for (const cfg of bad) expect(await probeSupabase(['db'], { ...cfg, fetch: asFetch(f) })).toEqual({ configured: false })
    expect(f).not.toHaveBeenCalled()
  })
  it('never puts the anon key (or any response text) in its result', async () => {
    const f = asFetch(async () => new Response(`secret ${KEY}`, { status: 502 }))
    expect(JSON.stringify(await probeSupabase(['db'], { url: URL_OK, anonKey: KEY, fetch: f }))).not.toContain(KEY)
  })
})

describe('readHealthProbe', () => {
  it('is a cookie-less GET of /api/public/health with the smoke headers and the bypass header when configured', async () => {
    const fetchFn = vi.fn(async () => new Response(JSON.stringify({ ok: false, checks: { db: 'fail', auth: 'ok' } }), { status: 503 }))
    const bypass = planBypass({ header: 'x-smoke-key', value: 'sekret', origins: ['https://ewiapp.eaglewatch.ph'] })
    const got = await readHealthProbe('https://ewiapp.eaglewatch.ph/', { fetch: fetchFn as unknown as typeof fetch, bypass })
    expect(got).toEqual({ status: 503, json: { ok: false, checks: { db: 'fail', auth: 'ok' } } })
    const [url, init] = fetchFn.mock.calls[0] as unknown as [string, RequestInit]
    expect(url).toBe('https://ewiapp.eaglewatch.ph/api/public/health')
    expect(init.method).toBe('GET')
    expect(init.redirect).toBe('manual')
    expect(init.headers).toEqual({ 'user-agent': 'claude-pipeline-smoke/1', 'cache-control': 'no-cache', 'x-smoke-key': 'sekret' })
    expect(init.body).toBeUndefined()
  })
  it('reads the body only for a 503; an unparseable body is json null; no answer is null', async () => {
    const answer = (res: () => Response) => (async () => res()) as unknown as typeof fetch
    expect(await readHealthProbe('https://x.test', { fetch: answer(() => new Response('{"ok":true}', { status: 200 })) })).toEqual({ status: 200, json: null })
    expect(await readHealthProbe('https://x.test', { fetch: answer(() => new Response('<html>', { status: 503 })) })).toEqual({ status: 503, json: null })
    expect(await readHealthProbe('https://x.test', { fetch: (async () => { throw new Error('boom') }) as unknown as typeof fetch })).toBeNull()
  })
})

describe('identity read', () => {
  it('is a cookie-less GET of /login with manual redirects, a timeout and exactly the smoke headers', async () => {
    const fetchFn = vi.fn(async () => new Response(`<meta name="ewi-build" content="${SHA_A}:a.vercel.app">`, { status: 200 }))
    const got = await readIdentity('https://ewiapp.eaglewatch.ph/', { fetch: fetchFn as unknown as typeof fetch })
    expect(got).toEqual({ sha: SHA_A, host: 'a.vercel.app', status: 200, mitigated: null, retryAfter: null })
    expect(fetchFn).toHaveBeenCalledTimes(1)
    const [url, init] = fetchFn.mock.calls[0] as unknown as [string, RequestInit]
    expect(url).toBe('https://ewiapp.eaglewatch.ph/login')
    expect(init.method).toBe('GET')
    expect(init.redirect).toBe('manual')
    expect(init.headers).toEqual({ 'user-agent': 'claude-pipeline-smoke/1', 'cache-control': 'no-cache' })
    expect(init.signal).toBeInstanceOf(AbortSignal)
    expect(init.body).toBeUndefined()
    expect(init.credentials).toBeUndefined()
  })
  it('answers with the HTTP status and null sha/host on a non-200 or a missing marker', async () => {
    expect(await readIdentity('https://x.test', { fetch: (async () => new Response('', { status: 307 })) as unknown as typeof fetch }))
      .toEqual({ sha: null, host: null, status: 307, mitigated: null, retryAfter: null })
    expect(await readIdentity('https://x.test', { fetch: (async () => new Response('<html></html>', { status: 200 })) as unknown as typeof fetch }))
      .toEqual({ sha: null, host: null, status: 200, mitigated: null, retryAfter: null })
    expect(await readIdentity('https://x.test', { fetch: (async () => new Response('', { status: 200 })) as unknown as typeof fetch }))
      .toMatchObject({ host: null, status: 200 })
  })
  it('is null only when there was no HTTP answer at all', async () => {
    expect(await readIdentity('https://x.test', { fetch: (async () => { throw new Error('boom') }) as unknown as typeof fetch })).toBeNull()
  })
  it('on a 429 reports the status, the sanitized x-vercel-mitigated and the integer Retry-After', async () => {
    const answer = (headers: Record<string, string>) => (async () => new Response('', { status: 429, headers })) as unknown as typeof fetch
    expect(await readIdentity('https://x.test', { fetch: answer({ 'x-vercel-mitigated': 'challenge', 'retry-after': '45' }) }))
      .toEqual({ sha: null, host: null, status: 429, mitigated: 'challenge', retryAfter: 45 })
    expect(await readIdentity('https://x.test', { fetch: answer({ 'x-vercel-mitigated': 'deny"<b>| x', 'retry-after': 'Wed, 21 Oct 2026 07:28:00 GMT' }) }))
      .toMatchObject({ status: 429, mitigated: 'denybx', retryAfter: null })
    expect(await readIdentity('https://x.test', { fetch: answer({}) })).toMatchObject({ status: 429, mitigated: null, retryAfter: null })
  })
})

describe('parseSmokeResult', () => {
  it('maps the smoke exit codes', () => {
    expect(parseSmokeResult({ code: 0, stdout: JSON.stringify({ ok: true, checks: [{ path: '/login', ok: true }] }) }).healthy).toBe(true)
    expect(parseSmokeResult({ code: 1, stdout: JSON.stringify({ ok: false, checks: [{ path: '/login', ok: false, reason: 'x' }] }) })).toMatchObject({ healthy: false, checks: [{ path: '/login' }] })
    const usage = parseSmokeResult({ code: 2, stdout: JSON.stringify({ ok: false, error: 'usage', message: 'missing --base' }) })
    expect(usage.healthy).toBe(false)
    expect(usage.checks[0].reason).toContain('missing --base')
    expect(parseSmokeResult({ code: 0, stdout: 'not json' }).healthy).toBe(false)
  })

  it('carries whether the firewall bypass header was sent (smoke.mjs `bypassHeader`), false when unknown', () => {
    const body = (extra: object) => JSON.stringify({ ok: true, checks: [{ path: '/login', ok: true }], ...extra })
    expect(parseSmokeResult({ code: 0, stdout: body({ bypassHeader: true }) }).bypassHeader).toBe(true)
    expect(parseSmokeResult({ code: 0, stdout: body({ bypassHeader: false }) }).bypassHeader).toBe(false)
    expect(parseSmokeResult({ code: 0, stdout: body({}) }).bypassHeader).toBe(false)
    const bad = JSON.stringify({ ok: false, bypassHeader: true, checks: [{ path: '/login', status: 429, ok: false, reason: 'x' }] })
    expect(parseSmokeResult({ code: 1, stdout: bad })).toMatchObject({ healthy: false, bypassHeader: true })
    expect(parseSmokeResult({ code: 2, stdout: JSON.stringify({ ok: false, error: 'usage', message: 'm' }) }).bypassHeader).toBe(false)
    expect(parseSmokeResult({ code: 0, stdout: 'not json' }).bypassHeader).toBe(false)
    // a non-boolean is not "sent"
    expect(parseSmokeResult({ code: 0, stdout: body({ bypassHeader: 'yes' }) }).bypassHeader).toBe(false)
  })
})

describe('candidates', () => {
  const dep = { id: 7, sha: SHA_A, created_at: iso(30), creator: { login: 'vercel[bot]' } }
  const st = (id: number, state: string, url = 'https://one.vercel.app', login = 'vercel[bot]') => ({ id, state, environment_url: url, created_at: iso(29), creator: { login } })

  it('takes the host of environment_url, falling back to target_url', () => {
    expect(hostOfStatus({ environment_url: 'https://One.Vercel.app/x' })).toBe('one.vercel.app')
    expect(hostOfStatus({ environment_url: '', target_url: 'https://two.vercel.app' })).toBe('two.vercel.app')
    expect(hostOfStatus({})).toBeNull()
  })
  it('uses the newest status, skips in-flight deployments, and ignores non-vercel creators', () => {
    expect(buildCandidate(dep, [st(2, 'success'), st(1, 'failure')])).toMatchObject({ id: '7', status: { id: '2', state: 'success' }, host: 'one.vercel.app' })
    expect(buildCandidate(dep, [st(3, 'in_progress'), st(2, 'success')])).toBeNull()
    expect(buildCandidate(dep, [st(2, 'success', 'https://one.vercel.app', 'mallory')])).toBeNull()
    expect(buildCandidate({ ...dep, creator: { login: 'mallory' } }, [st(2, 'success')])).toBeNull()
  })
  it('looks through inactive to the status under it', () => {
    expect(buildCandidate(dep, [st(3, 'inactive'), st(2, 'success')])).toMatchObject({ status: { id: '2' } })
  })
})

describe('selectReports', () => {
  const marker = (c: Cand, outcome: string, observed: string, status = c.status.id) => ({ sha: c.sha, deployment: c.id, status, vercel: c.host, outcome, observed, run: '1' })
  const item = (c: Cand, outcome: string | null, existing: ReturnType<typeof marker>[] = [], extra = {}) => ({ cand: c, outcome, existing, isLive: false, isDispatch: false, ...extra })

  it('reports a recent candidate with no result for its latest status id', () => {
    const c = cand(1, SHA_A, 'one.vercel.app', 60)
    expect(selectReports([item(c, 'superseded')], { now: NOW })).toHaveLength(1)
  })
  it('does not report one older than 48 hours, or an undecided one', () => {
    const old = cand(1, SHA_A, 'one.vercel.app', 3 * 24 * 60)
    expect(selectReports([item(old, 'passed')], { now: NOW })).toEqual([])
    expect(selectReports([item(cand(2, SHA_B, 'two.vercel.app', 5), null)], { now: NOW })).toEqual([])
  })
  it('does not re-report a status id that already has a result, even a stale failure after a later pass', () => {
    // status 11 failed and was reported; status 12 (the later pass) was reported too; a rerun must not repeat either
    const c = cand(1, SHA_A, 'one.vercel.app', 60, 'success', 12)
    const existing = [marker(c, 'build-failed', iso(50), '11'), marker(c, 'passed', iso(40), '12')]
    expect(selectReports([item(c, 'passed', existing, { isLive: true })], { now: NOW })).toEqual([])
    const stale = cand(1, SHA_A, 'one.vercel.app', 60, 'failure', 11)
    expect(selectReports([item(stale, 'build-failed', [marker(stale, 'build-failed', iso(50), '11')])], { now: NOW })).toEqual([])
  })
  it('a new status id on an already-reported deployment is reported', () => {
    const c = cand(1, SHA_A, 'one.vercel.app', 60, 'success', 12)
    expect(selectReports([item(c, 'passed', [marker(c, 'build-failed', iso(50), '11')])], { now: NOW })).toHaveLength(1)
  })
  it('reports the live deployment when health changed vs its newest result, not when it did not', () => {
    const c = cand(1, SHA_A, 'one.vercel.app', 60)
    const ok = marker(c, 'passed', iso(30))
    expect(selectReports([item(c, 'failed', [ok], { isLive: true })], { now: NOW })).toHaveLength(1)
    expect(selectReports([item(c, 'passed', [ok], { isLive: true })], { now: NOW })).toEqual([])
    // recovery after a failure is recorded: compare with the NEWEST result only
    const flapped = [marker(c, 'passed', iso(30)), marker(c, 'failed', iso(20))]
    expect(selectReports([item(c, 'passed', flapped, { isLive: true })], { now: NOW })).toHaveLength(1)
    // a non-live deployment never takes this rule
    expect(selectReports([item(c, 'failed', [ok])], { now: NOW })).toEqual([])
  })
  it('a presumed-live deployment (live host unknown) takes the health-changed rule like a live one, a plain one never does', () => {
    const c = cand(1, SHA_A, 'one.vercel.app', 60)
    const ok = marker(c, 'passed', iso(30))
    expect(selectReports([item(c, 'failed', [ok], { presumedLive: true })], { now: NOW })).toHaveLength(1)
    expect(selectReports([item(c, 'failed', [ok], { presumedLive: false })], { now: NOW })).toEqual([])
    // the same outcome is not repeated, and with no result yet there is nothing to compare against
    expect(selectReports([item(c, 'passed', [ok], { presumedLive: true })], { now: NOW })).toEqual([])
    const old = cand(2, SHA_B, 'two.vercel.app', 3 * 24 * 60)
    expect(selectReports([item(old, 'failed', [], { presumedLive: true })], { now: NOW })).toEqual([])
  })
  it('a dispatched PR is backfilled regardless of age, unless the same outcome is on record', () => {
    const old = cand(1, SHA_A, 'one.vercel.app', 30 * 24 * 60)
    expect(selectReports([item(old, 'passed', [], { isDispatch: true })], { now: NOW })).toHaveLength(1)
    expect(selectReports([item(old, 'passed', [marker(old, 'passed', iso(5))], { isDispatch: true })], { now: NOW })).toEqual([])
  })
  it('a dispatched live deployment records a recovery (passed -> failed -> dispatch passed), compared with the NEWEST result (#1476)', () => {
    const c = cand(1, SHA_A, 'one.vercel.app', 30 * 24 * 60)
    const history = [marker(c, 'passed', iso(30)), marker(c, 'failed', iso(20))]
    expect(selectReports([item(c, 'passed', history, { isDispatch: true, isLive: true })], { now: NOW })).toHaveLength(1)
    expect(selectReports([item(c, 'passed', history, { isDispatch: true, presumedLive: true })], { now: NOW })).toHaveLength(1)
  })
  it('a dispatched live deployment records a recurring failure (passed -> failed -> passed -> dispatch failed) (#1476)', () => {
    const c = cand(1, SHA_A, 'one.vercel.app', 30 * 24 * 60)
    const history = [marker(c, 'passed', iso(30)), marker(c, 'failed', iso(20)), marker(c, 'passed', iso(10))]
    expect(selectReports([item(c, 'failed', history, { isDispatch: true, isLive: true })], { now: NOW })).toHaveLength(1)
  })
  it('a dispatched live deployment whose newest result already has that outcome is not repeated', () => {
    const c = cand(1, SHA_A, 'one.vercel.app', 30 * 24 * 60)
    const history = [marker(c, 'failed', iso(30)), marker(c, 'passed', iso(20))]
    expect(selectReports([item(c, 'passed', history, { isDispatch: true, isLive: true })], { now: NOW })).toEqual([])
  })
})

describe('chooseRollbackTarget', () => {
  const a = cand(1, SHA_A, 'a.vercel.app', 300)
  const b = cand(2, SHA_B, 'b.vercel.app', 200)
  const c = cand(3, SHA_C, 'c.vercel.app', 100)
  const res = (host: string, outcome = 'passed') => ({ vercel: host, outcome })

  it('picks the most recent non-live deployment with a passed result', () => {
    expect(chooseRollbackTarget({ candidates: [c, b, a], results: [res('a.vercel.app'), res('b.vercel.app'), res('c.vercel.app')], liveHost: 'c.vercel.app' })).toBe('b.vercel.app')
  })
  it('skips deployments whose results were not passed, and the live one', () => {
    expect(chooseRollbackTarget({ candidates: [c, b, a], results: [res('b.vercel.app', 'failed'), res('a.vercel.app')], liveHost: 'c.vercel.app' })).toBe('a.vercel.app')
    expect(chooseRollbackTarget({ candidates: [c], results: [res('c.vercel.app')], liveHost: 'c.vercel.app' })).toBeNull()
  })
  it('skips a deployment whose newest health verdict is failed, even with an earlier passed (#1477)', () => {
    const at = (host: string, outcome: string, min: number) => ({ vercel: host, outcome, observed: iso(min) })
    const results = [at('b.vercel.app', 'failed', 50), at('a.vercel.app', 'passed', 90), at('a.vercel.app', 'failed', 40)]
    expect(chooseRollbackTarget({ candidates: [c, b, a], results, liveHost: 'c.vercel.app' })).toBeNull()
    // an older still-healthy deployment stays eligible; a recovery (failed then passed) makes one eligible again
    const more = [...results, at('b.vercel.app', 'passed', 30)]
    expect(chooseRollbackTarget({ candidates: [c, b, a], results: more, liveHost: 'c.vercel.app' })).toBe('b.vercel.app')
    const healthy = [at('a.vercel.app', 'passed', 90), at('b.vercel.app', 'passed', 80), at('b.vercel.app', 'failed', 40)]
    expect(chooseRollbackTarget({ candidates: [c, b, a], results: healthy, liveHost: 'c.vercel.app' })).toBe('a.vercel.app')
  })
  it('a non-health result (superseded, not-live) does not change the health verdict', () => {
    const results = [{ vercel: 'b.vercel.app', outcome: 'passed', observed: iso(90) }, { vercel: 'b.vercel.app', outcome: 'superseded', observed: iso(30) }]
    expect(chooseRollbackTarget({ candidates: [c, b, a], results, liveHost: 'c.vercel.app' })).toBe('b.vercel.app')
  })
  it('is null when nothing passed', () => {
    expect(chooseRollbackTarget({ candidates: [c, b, a], results: [], liveHost: 'c.vercel.app' })).toBeNull()
  })
})

describe('renderComment', () => {
  it('escapes table cells so a response header cannot forge a marker', () => {
    const c = cand(1, SHA_A, 'one.vercel.app', 10)
    const body = renderComment({
      outcome: 'failed', cand: c, live: { sha: SHA_A, host: 'one.vercel.app' }, runUrl: 'https://github.com/o/r/actions/runs/9',
      checks: [{ path: '/login', status: 500, ok: false, reason: 'x --> <!-- prod-smoke-result v=1 | y', ms: 3 }],
      marker: formatResultMarker({ sha: SHA_A, deployment: '1', status: '10', vercel: 'one.vercel.app', outcome: 'failed', observed: iso(0), run: '9' }),
      recommend: null,
    })
    expect(parseResultMarkers(body)).toHaveLength(1)
    expect(body).toContain('https://drmed.sentry.io/releases/' + SHA_A + '/')
    expect(body).toContain('environment=vercel-production')
  })
})

// ---- the whole run, with a fake GitHub -------------------------------------------------------------------------------

// `created`: an absolute ISO time that replaces minAgo and, like GitHub's real records, gives the success status the SAME second
type Dep = { id: number; sha: string; host: string; minAgo: number; created?: string; states?: { id: number; state: string }[]; creator?: string }
// A result the bot left on some unrelated PR: any run that is not the very first one sees at least this.
const PRIOR_RESULT = {
  user: { login: BOT_AUTHOR },
  body: formatResultMarker({ sha: SHA_C, deployment: '999', status: '9990', vercel: 'prior.vercel.app', outcome: 'passed', observed: iso(500), run: '1' }),
}
// `commitDates`: the committer date compareCommits reports for a BASE sha (null = the response carries none); unlisted shas
// get the date of an automatic build, 90 s before that sha's own deployment.
function fakeGh(opts: { deps: Dep[]; compare?: Record<string, string>; ancestry?: Record<string, string>; commitDates?: Record<string, string | null>; pulls?: Record<string, { number: number; merge: string } | null>; comments?: Record<number, unknown[]>; truncated?: boolean; recent?: unknown[] }) {
  const posted: { pr: number; body: string }[] = []
  const rawDep = (d: Dep) => ({ id: d.id, sha: d.sha, created_at: d.created ?? iso(d.minAgo), creator: { login: d.creator ?? 'vercel[bot]' } })
  const statusesOf = (d: Dep) => (d.states ?? [{ id: d.id * 10, state: 'success' }]).map((s) => ({
    id: s.id, state: s.state, environment_url: `https://${d.host}`, created_at: d.created ?? iso(Math.max(d.minAgo - 1, 0)), creator: { login: 'vercel[bot]' },
  }))
  const gh = {
    listDeployments: async () => ({ deployments: opts.deps.map(rawDep), truncated: opts.truncated ?? false }),
    getDeployment: async (id: number | string) => rawDep(opts.deps.find((d) => String(d.id) === String(id))!),
    listDeploymentsForSha: async (sha: string) => opts.deps.filter((d) => d.sha === sha).map(rawDep),
    listStatuses: async (id: number | string) => statusesOf(opts.deps.find((d) => String(d.id) === String(id))!),
    compareStatus: vi.fn(async (sha: string) => {
      const s = opts.compare?.[sha] ?? 'ahead'
      if (s === 'ERROR') throw new Error('404')
      return s
    }),
    // compare of base...head, keyed "base...head"; anything unlisted is unrelated ('diverged'); 'ERROR' throws
    compareCommits: vi.fn(async (base: string, head: string) => {
      const s = opts.ancestry?.[`${base}...${head}`] ?? 'diverged'
      if (s === 'ERROR') throw new Error('404')
      const dep = opts.deps.find((d) => d.sha === base)
      const own = dep ? (dep.created ? Date.parse(dep.created) : NOW - dep.minAgo * 60_000) - 90_000 : NOW
      const date = opts.commitDates && base in opts.commitDates ? opts.commitDates[base] : new Date(own).toISOString().replace(/\.\d{3}Z$/, 'Z')
      return date === null ? { status: s } : { status: s, baseCommitDate: date }
    }),
    commitPulls: async (sha: string) => {
      const p = opts.pulls?.[sha]
      if (p === null) return []
      const n = p?.number ?? 100 + opts.deps.findIndex((d) => d.sha === sha)
      return [{ number: n, merged_at: iso(1), merge_commit_sha: p?.merge ?? sha }]
    },
    getPull: async (n: number | string) => {
      const entry = Object.entries(opts.pulls ?? {}).find(([, v]) => v && String(v.number) === String(n))
      return { number: Number(n), merged_at: iso(1), merge_commit_sha: entry?.[0] ?? SHA_A }
    },
    listIssueComments: async (n: number) => opts.comments?.[n] ?? [],
    // repo-wide recent comments (the baseline read); `recent: []` is the very first run
    listRecentResultComments: vi.fn(async (_since: string) => opts.recent ?? [PRIOR_RESULT, ...Object.values(opts.comments ?? {}).flat()]),
    postComment: async (pr: number, body: string) => { posted.push({ pr: Number(pr), body }) },
  }
  return { gh, posted }
}

type Health = { healthy: boolean; bypassHeader?: boolean; checks: { path: string; status: number; ok: boolean; reason: string | null; ms: number }[] }
const healthy: Health = { healthy: true, checks: [{ path: '/login', status: 200, ok: true, reason: null, ms: 4 }] }
const unhealthy: Health = { healthy: false, checks: [{ path: '/login', status: 500, ok: false, reason: 'status 500, expected 200', ms: 4 }] }

function run(o: { now?: number; env?: Record<string, string>; gh: ReturnType<typeof fakeGh>['gh']; live: string | null; health?: Health; identity?: () => Promise<unknown>; sleep?: (ms: number) => Promise<void> }) {
  return runReconcile({
    env: { GITHUB_REPOSITORY: 'o/r', GH_TOKEN: 't', EVENT_NAME: 'schedule', GITHUB_RUN_ID: '42', GITHUB_SERVER_URL: 'https://github.com', ...o.env },
    production: { url: 'https://ewiapp.eaglewatch.ph', rollback: { notes: 'Promote after a rollback.' } },
    gh: o.gh,
    identity: o.identity ?? (async () => (o.live ? { sha: SHA_A, host: o.live } : null)),
    health: async () => o.health ?? healthy,
    sleep: o.sleep ?? (async () => {}),
    now: () => o.now ?? NOW,
  })
}

const rateLimitedId = async () => ({ sha: null, host: null, status: 429, mitigated: 'challenge', retryAfter: 60 })
const rateLimitedHealth: Health = { healthy: false, checks: [{ path: '/login', status: 429, ok: false, reason: 'status 429, expected 200', ms: 4 }] }
const shaOf = (i: number) => i.toString(16).padStart(40, '0')
const outcomesOf = (posted: { body: string }[]) => posted.map((p) => parseResultMarkers(p.body)[0].outcome)

describe('runReconcile', () => {
  it('reports a live healthy deployment as passed on its merged PR, once', async () => {
    const { gh, posted } = fakeGh({ deps: [{ id: 1, sha: SHA_A, host: 'one.vercel.app', minAgo: 30 }] })
    const r = await run({ gh, live: 'one.vercel.app' })
    expect(r).toMatchObject({ outcome: 'passed', clear: true })
    expect(posted).toHaveLength(1)
    expect(posted[0].pr).toBe(100)
    expect(parseResultMarkers(posted[0].body)[0]).toMatchObject({ sha: SHA_A, deployment: '1', status: '10', vercel: 'one.vercel.app', outcome: 'passed', run: '42' })
    // the comment now exists on the PR: a second run posts nothing
    const comments = { 100: [{ user: { login: BOT_AUTHOR }, body: posted[0].body }] }
    const again = fakeGh({ deps: [{ id: 1, sha: SHA_A, host: 'one.vercel.app', minAgo: 30 }], comments })
    expect((await run({ gh: again.gh, live: 'one.vercel.app' })).reports).toEqual([])
    expect(again.posted).toEqual([])
  })

  it('live unhealthy is failed, red, with a rollback recommendation that is never run', async () => {
    const { gh, posted } = fakeGh({
      deps: [
        { id: 2, sha: SHA_B, host: 'two.vercel.app', minAgo: 20 },
        { id: 1, sha: SHA_A, host: 'one.vercel.app', minAgo: 200 },
      ],
      comments: { 100: [{ user: { login: BOT_AUTHOR }, body: formatResultMarker({ sha: SHA_A, deployment: '1', status: '10', vercel: 'one.vercel.app', outcome: 'passed', observed: iso(190), run: '1' }) }] },
      pulls: { [SHA_A]: { number: 100, merge: SHA_A }, [SHA_B]: { number: 101, merge: SHA_B } },
    })
    const r = await run({ gh, live: 'two.vercel.app', health: unhealthy })
    expect(r.outcome).toBe('failed')
    expect(r.clear).toBe(false)
    const forTwo = posted.find((p) => p.pr === 101)!
    expect(forTwo.body).toContain('Recommended (NOT run)')
    expect(forTwo.body).toContain('`vercel rollback https://one.vercel.app --yes`')
    expect(forTwo.body).toContain('vercel inspect ewiapp.eaglewatch.ph')
    expect(forTwo.body).toContain('Promote after a rollback.')
  })

  it('live unknown and unhealthy is failed; live unknown and healthy is unverified (green)', async () => {
    const mk = () => fakeGh({ deps: [{ id: 1, sha: SHA_A, host: 'one.vercel.app', minAgo: 30 }] })
    const bad = await run({ gh: mk().gh, live: null, health: unhealthy })
    expect(bad.outcome).toBe('failed')
    const ok = mk()
    const r = await run({ gh: ok.gh, live: null })
    expect(r).toMatchObject({ outcome: 'passed', clear: true })
    expect(parseResultMarkers(ok.posted[0].body)[0].outcome).toBe('unverified')
  })

  it('names the no-rollback-target case', async () => {
    const { gh, posted } = fakeGh({ deps: [{ id: 1, sha: SHA_A, host: 'one.vercel.app', minAgo: 30 }] })
    await run({ gh, live: 'one.vercel.app', health: unhealthy })
    expect(posted[0].body).toContain('vercel rollback <known-good-deployment-url> --yes')
    expect(posted[0].body).toContain('pick a deployment whose smoke passed')
  })

  it('a commit outside main history is untrusted: no PR comment, summary only, red', async () => {
    const { gh, posted } = fakeGh({ deps: [{ id: 1, sha: SHA_A, host: 'one.vercel.app', minAgo: 30 }], compare: { [SHA_A]: 'diverged' } })
    const r = await run({ gh, live: 'one.vercel.app' })
    expect(posted).toEqual([])
    expect(r.outcome).toBe('untrusted')
    expect(r.clear).toBe(false)
    expect(r.detail).toContain('not in main history')
  })

  it('a compare API error is untrusted too', async () => {
    const { gh, posted } = fakeGh({ deps: [{ id: 1, sha: SHA_A, host: 'one.vercel.app', minAgo: 30 }], compare: { [SHA_A]: 'ERROR' } })
    expect((await run({ gh, live: 'one.vercel.app' })).outcome).toBe('untrusted')
    expect(posted).toEqual([])
  })

  it('resolves the PR by merge commit sha; a direct push has no PR and is summary only', async () => {
    const mismatch = fakeGh({ deps: [{ id: 1, sha: SHA_A, host: 'one.vercel.app', minAgo: 30 }], pulls: { [SHA_A]: { number: 55, merge: SHA_C } } })
    mismatch.gh.commitPulls = async () => [{ number: 55, merged_at: iso(1), merge_commit_sha: SHA_C }] // a PR that merged a different sha
    const r = await run({ gh: mismatch.gh, live: 'one.vercel.app' })
    expect(mismatch.posted).toEqual([])
    expect(r.outcome).toBe('passed')
    const direct = fakeGh({ deps: [{ id: 1, sha: SHA_A, host: 'one.vercel.app', minAgo: 30 }], pulls: { [SHA_A]: null } })
    await run({ gh: direct.gh, live: 'one.vercel.app' })
    expect(direct.posted).toEqual([])
  })

  it('a failed build is reported as build-failed and is red', async () => {
    const { gh, posted } = fakeGh({ deps: [{ id: 1, sha: SHA_A, host: 'one.vercel.app', minAgo: 30, states: [{ id: 10, state: 'failure' }] }] })
    const r = await run({ gh, live: 'older.vercel.app' })
    expect(parseResultMarkers(posted[0].body)[0].outcome).toBe('build-failed')
    expect(r.outcome).toBe('build-failed')
  })

  it('waits for the alias on a fresh deployment_status, then passes', async () => {
    const { gh, posted } = fakeGh({ deps: [{ id: 2, sha: SHA_B, host: 'two.vercel.app', minAgo: 2 }, { id: 1, sha: SHA_A, host: 'one.vercel.app', minAgo: 90 }] })
    let reads = 0
    const sleep = vi.fn(async () => { reads++ })
    const r = await runReconcile({
      env: { GITHUB_REPOSITORY: 'o/r', GH_TOKEN: 't', EVENT_NAME: 'deployment_status', EVENT_DEPLOYMENT_ID: '2', GITHUB_RUN_ID: '1' },
      production: { url: 'https://ewiapp.eaglewatch.ph' },
      gh,
      identity: async () => ({ sha: SHA_B, host: reads >= 2 ? 'two.vercel.app' : 'one.vercel.app' }),
      health: async () => healthy,
      sleep,
      now: () => NOW,
    })
    expect(sleep).toHaveBeenCalledWith(30_000)
    expect(r.outcome).toBe('passed')
    expect(posted.map((p) => parseResultMarkers(p.body)[0].outcome).sort()).toEqual(['passed', 'superseded'])
  })

  it('an event deployment that never becomes live after 10 minutes is not-live and red', async () => {
    const { gh } = fakeGh({ deps: [{ id: 2, sha: SHA_B, host: 'two.vercel.app', minAgo: 12 }, { id: 1, sha: SHA_A, host: 'one.vercel.app', minAgo: 90 }] })
    const r = await runReconcile({
      env: { GITHUB_REPOSITORY: 'o/r', GH_TOKEN: 't', EVENT_NAME: 'deployment_status', EVENT_DEPLOYMENT_ID: '2', GITHUB_RUN_ID: '1' },
      production: { url: 'https://ewiapp.eaglewatch.ph' }, gh,
      identity: async () => ({ sha: SHA_A, host: 'one.vercel.app' }), health: async () => healthy, sleep: async () => {}, now: () => NOW,
    })
    expect(r.outcome).toBe('not-live')
    expect(r.clear).toBe(false)
  })

  it('a dispatched PR backfills its deployment regardless of age', async () => {
    const { gh, posted } = fakeGh({
      deps: [{ id: 5, sha: SHA_C, host: 'old.vercel.app', minAgo: 20 * 24 * 60 }, { id: 6, sha: SHA_B, host: 'new.vercel.app', minAgo: 10 }],
      pulls: { [SHA_C]: { number: 77, merge: SHA_C }, [SHA_B]: { number: 78, merge: SHA_B } },
    })
    const r = await run({ gh, live: 'new.vercel.app', env: { EVENT_NAME: 'workflow_dispatch', DISPATCH_PR: '77' } })
    expect(posted.filter((p) => p.pr === 77)).toHaveLength(1)
    expect(parseResultMarkers(posted.find((p) => p.pr === 77)!.body)[0].outcome).toBe('superseded')
    expect(r.outcome).toBe('passed')
  })
})


describe('decideOutcome: backend down (issue 2055)', () => {
  const at = (minAgo: number) => cand(1, SHA_A, 'one.vercel.app', minAgo)
  const live = { sha: SHA_A, host: 'one.vercel.app' }
  const args = (minAgo: number, extra: Record<string, unknown> = {}) => {
    const dep = at(minAgo)
    return { deployment: dep, latestStatus: dep.status, healthy: false, backendDown: true, live, deploymentsByHost: new Map([[dep.host, dep]]), now: NOW, ...extra }
  }
  const HOUR = 60

  it('backend-down is an outcome but not a red one, and the run never exits red for it', () => {
    expect(OUTCOMES).toContain('backend-down')
    expect(RED_OUTCOMES).not.toContain('backend-down')
    expect(isRed('backend-down')).toBe(false)
    expect(BACKEND_DOWN_RETRY_MS).toBe(22 * 3600 * 1000) // 48 h window - 24 h daily run - 2 h slack
  })
  it('stays undecided (null) while a later run can still judge the deployment', () => {
    expect(decideOutcome(args(60))).toBeNull()
    expect(decideOutcome(args(21 * HOUR + 59))).toBeNull()
  })
  it('records the final backend-down once no later run would pick it up (the end of the window)', () => {
    expect(decideOutcome(args(22 * HOUR))).toBe('backend-down')
    expect(decideOutcome(args(30 * HOUR))).toBe('backend-down')
  })
  it('a later healthy sample is simply passed, whatever the age', () => {
    expect(decideOutcome(args(60, { healthy: true, backendDown: false }))).toBe('passed')
    expect(decideOutcome(args(30 * HOUR, { healthy: true, backendDown: false }))).toBe('passed')
  })
  it('without the backend-down flag an unhealthy live deployment is failed exactly as before, at any age', () => {
    expect(decideOutcome(args(60, { backendDown: false }))).toBe('failed')
    expect(decideOutcome(args(30 * HOUR, { backendDown: false }))).toBe('failed')
  })
  it('live unknown: only the newest candidate follows the same rule', () => {
    expect(decideOutcome(args(60, { live: null, isNewest: true }))).toBeNull()
    expect(decideOutcome(args(30 * HOUR, { live: null, isNewest: true }))).toBe('backend-down')
    expect(decideOutcome(args(30 * HOUR, { live: null }))).toBeNull()
  })
  it('build-failed still wins, and a deployment that is not live is judged by the old rules', () => {
    const dep = at(60)
    expect(decideOutcome(args(60, { latestStatus: { ...dep.status, state: 'failure' } }))).toBe('build-failed')
    const newer = cand(2, SHA_B, 'two.vercel.app', 10)
    expect(decideOutcome(args(30 * HOUR, { live: { sha: SHA_B, host: 'two.vercel.app' }, deploymentsByHost: new Map([[dep.host, dep], [newer.host, newer]]) }))).toBe('superseded')
  })
})

describe('runReconcile: backend down (issue 2055)', () => {
  const login = { path: '/login', status: 200, ok: true, reason: null, ms: 4 }
  const healthFail = { path: '/api/public/health', status: 503, ok: false, reason: 'status 503, expected 200', ms: 4 }
  const down: Health = { healthy: false, checks: [login, healthFail] }
  const dbDown = async () => ({ status: 503, json: { ok: false, checks: { db: 'fail', auth: 'ok' } } })
  const go = (gh: ReturnType<typeof fakeGh>['gh'], o: { minAgo?: number; health?: Health; healthBody?: () => Promise<unknown>; supabaseProbe?: unknown } = {}) => runReconcile({
    env: { GITHUB_REPOSITORY: 'o/r', GH_TOKEN: 't', EVENT_NAME: 'schedule', GITHUB_RUN_ID: '42', GITHUB_SERVER_URL: 'https://github.com' },
    production: { url: 'https://ewiapp.eaglewatch.ph', rollback: { notes: 'Promote after a rollback.' } },
    gh,
    identity: async () => ({ sha: SHA_A, host: 'one.vercel.app' }),
    health: async () => o.health ?? down,
    healthBody: o.healthBody ?? dbDown,
    supabaseProbe: o.supabaseProbe ?? (async (names: string[]) => ({ configured: true, down: names })),
    sleep: async () => {},
    now: () => NOW,
  } as Parameters<typeof runReconcile>[0])
  const dep = (minAgo: number) => ({ id: 1, sha: SHA_A, host: 'one.vercel.app', minAgo })

  it('inside the retry window: no comment, run outcome backend-down (not red, not clear) naming db', async () => {
    const { gh, posted } = fakeGh({ deps: [dep(60)] })
    const r = await go(gh)
    expect(posted).toEqual([]) // undecided: not locked by an append-only result
    expect(r.outcome).toBe('backend-down')
    expect(isRed(r.outcome)).toBe(false)
    expect(r.clear).toBe(false)
    expect(r.inconclusive).toBe(false)
    expect(r.summary).toContain('BACKEND DOWN: Supabase (db) was down at every check')
    expect(r.detail).toContain('**BACKEND DOWN: Supabase (db) was down at every check')
    expect(r.detail).not.toContain('Recommended (NOT run)')
    expect(r.detail).not.toContain('Unresolved')
  })
  it('at the end of the window the final backend-down is recorded on the PR, with the plain label and no rollback advice', async () => {
    const { gh, posted } = fakeGh({ deps: [dep(23 * 60)] })
    const r = await go(gh, { healthBody: async () => ({ status: 503, json: { ok: false, checks: { db: 'fail', auth: 'fail' } } }) })
    expect(r.outcome).toBe('backend-down')
    expect(posted).toHaveLength(1)
    expect(parseResultMarkers(posted[0].body)[0]).toMatchObject({ outcome: 'backend-down', deployment: '1' })
    expect(posted[0].body).toContain('### Production smoke BACKEND DOWN: Supabase (db and auth) was down at every check, so this deployment was not judged')
    expect(posted[0].body).not.toContain('Recommended (NOT run)')
    expect(posted[0].body).not.toContain('vercel rollback')
    expect(r.detail).not.toContain('Recommended (NOT run)')
  })
  it('a later healthy run judges the deployment passed (nothing was locked in)', async () => {
    const first = fakeGh({ deps: [dep(60)] })
    await go(first.gh)
    expect(first.posted).toEqual([])
    const second = fakeGh({ deps: [dep(60)] })
    const r = await go(second.gh, { health: healthy })
    expect(r).toMatchObject({ outcome: 'passed', clear: true })
    expect(outcomesOf(second.posted)).toEqual(['passed'])
  })
  it('a recorded backend-down is followed by passed when production recovers (the health-changed rule)', async () => {
    const recorded = formatResultMarker({ sha: SHA_A, deployment: '1', status: '10', vercel: 'one.vercel.app', outcome: 'backend-down', observed: iso(120), run: '7' })
    const { gh, posted } = fakeGh({ deps: [dep(23 * 60)], comments: { 100: [{ user: { login: BOT_AUTHOR }, body: recorded }] } })
    await go(gh, { health: healthy })
    expect(outcomesOf(posted)).toEqual(['passed'])
  })
  it('a 503 whose probe says ok, or any other failing page, is still failed and red, with the rollback advice', async () => {
    const ok = fakeGh({ deps: [dep(60)] })
    const a = await go(ok.gh, { healthBody: async () => ({ status: 503, json: { ok: true, checks: { db: 'ok', auth: 'ok' } } }) })
    expect(a.outcome).toBe('failed')
    expect(ok.posted[0].body).toContain('Recommended (NOT run)')
    const other = fakeGh({ deps: [dep(60)] })
    const b = await go(other.gh, { health: { healthy: false, checks: [{ ...login, ok: false, status: 500, reason: 'status 500' }, healthFail] } })
    expect(b.outcome).toBe('failed')
    expect(isRed(b.outcome)).toBe(true)
  })
  it('a red outcome that does not depend on the sample (a failed build) still wins over backend-down', async () => {
    const { gh } = fakeGh({ deps: [{ ...dep(60), states: [{ id: 10, state: 'failure' }] }] })
    expect((await go(gh)).outcome).toBe('build-failed')
  })
  it('R1-B1: the deployment 503 with Supabase answering directly is failed and red (a deployment-side problem), naming why', async () => {
    const { gh, posted } = fakeGh({ deps: [dep(60)] })
    const r = await go(gh, { supabaseProbe: async () => ({ configured: true, down: [] }) })
    expect(r.outcome).toBe('failed')
    expect(isRed(r.outcome)).toBe(true)
    expect(r.summary).toContain("Supabase answers directly: the deployment's own backend config looks broken")
    expect(r.summary).not.toContain('BACKEND DOWN')
    expect(outcomesOf(posted)).toEqual(['failed'])
  })
  it('R2-F2: no probe config fails closed to failed with one note naming the two GitHub secrets, not the step env names', async () => {
    const { gh } = fakeGh({ deps: [dep(60)] })
    const r = await go(gh, { supabaseProbe: async () => ({ configured: false }) })
    expect(r.outcome).toBe('failed')
    expect(r.summary).toContain('the GitHub secrets NEXT_PUBLIC_SUPABASE_URL / NEXT_PUBLIC_SUPABASE_ANON_KEY are not set')
    expect(r.summary.match(/NEXT_PUBLIC_SUPABASE_URL/g)).toHaveLength(1)
    expect(r.summary).not.toContain('SUPABASE_PROBE')
    expect(r.detail).toContain('the GitHub secrets NEXT_PUBLIC_SUPABASE_URL / NEXT_PUBLIC_SUPABASE_ANON_KEY are not set')
    expect(r.detail).not.toContain('SUPABASE_PROBE')
  })
  it('R1-B1: main() reads SUPABASE_PROBE_URL / SUPABASE_PROBE_ANON_KEY and probes Supabase directly with the anon key only', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'prod-smoke-'))
    const out = join(dir, 'out')
    writeFileSync(out, '')
    const stdout = vi.spyOn(process.stdout, 'write').mockImplementation(() => true)
    const seen: { url: string; headers: Record<string, string> }[] = []
    const realFetch = globalThis.fetch
    globalThis.fetch = (async (url: string, init: RequestInit) => { seen.push({ url: String(url), headers: init.headers as Record<string, string> }); return new Response('{}', { status: 503 }) }) as unknown as typeof fetch
    try {
      const { gh } = fakeGh({ deps: [dep(60)] })
      const code = await main({
        env: { GITHUB_OUTPUT: out, GITHUB_REPOSITORY: 'o/r', GH_TOKEN: 't', EVENT_NAME: 'schedule', SUPABASE_PROBE_URL: 'https://abcdefghij.supabase.co', SUPABASE_PROBE_ANON_KEY: 'anon-key-for-tests-0123456789', PIPELINE_SMOKE_BYPASS_KEY: 'bypass-secret-value' } as unknown as NodeJS.ProcessEnv,
        deps: { gh: gh as never, identity: (async () => ({ sha: SHA_A, host: 'one.vercel.app' })) as never, health: async () => down, healthBody: dbDown as never, sleep: async () => {}, now: () => NOW },
      })
      expect(code).toBe(0)
      expect(readFileSync(out, 'utf8')).toContain('outcome=backend-down\n')
      expect(seen.length).toBeGreaterThan(0)
      for (const s of seen) {
        expect(s.url.startsWith('https://abcdefghij.supabase.co/')).toBe(true)
        expect(JSON.stringify(s.headers)).not.toContain('bypass-secret-value')
        expect(s.headers.apikey).toBe('anon-key-for-tests-0123456789')
      }
    } finally {
      globalThis.fetch = realFetch
      stdout.mockRestore()
    }
  })
  it('main() without the probe env fails closed: failed, exit 1', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'prod-smoke-'))
    const out = join(dir, 'out')
    writeFileSync(out, '')
    const stdout = vi.spyOn(process.stdout, 'write').mockImplementation(() => true)
    try {
      const { gh } = fakeGh({ deps: [dep(60)] })
      const code = await main({
        env: { GITHUB_OUTPUT: out, GITHUB_REPOSITORY: 'o/r', GH_TOKEN: 't', EVENT_NAME: 'schedule' } as unknown as NodeJS.ProcessEnv,
        deps: { gh: gh as never, identity: (async () => ({ sha: SHA_A, host: 'one.vercel.app' })) as never, health: async () => down, healthBody: dbDown as never, sleep: async () => {}, now: () => NOW },
      })
      expect(code).toBe(1)
      expect(readFileSync(out, 'utf8')).toContain('outcome=failed\n')
    } finally {
      stdout.mockRestore()
    }
  })
  it('R1-B2: a recent live deployment outside main history stays untrusted (red) while its backend-down verdict is deferred', async () => {
    const { gh, posted } = fakeGh({ deps: [dep(60)], compare: { [SHA_A]: 'diverged' } })
    const r = await go(gh)
    expect(r.outcome).toBe('untrusted')
    expect(isRed(r.outcome)).toBe(true)
    expect(posted).toEqual([]) // an untrusted commit never gets a PR comment
    expect(r.detail).toContain('commit is not in main history')
  })
  it('R1-B2: a trusted recent live deployment is still deferred (no item), as before', async () => {
    const { gh } = fakeGh({ deps: [dep(60)] })
    expect((await go(gh)).outcome).toBe('backend-down')
  })
  it('R1-F1: inside the window the line says a later run judges it', async () => {
    const { gh } = fakeGh({ deps: [dep(60)] })
    const r = await go(gh)
    expect(r.summary).toContain('not a red result: no alert, no rollback recommendation; a later run judges it')
  })
  it('R1-F1: on a red run the line never says it is not red or that a later run judges it', async () => {
    const { gh } = fakeGh({ deps: [dep(60)], compare: { [SHA_A]: 'diverged' } })
    const r = await go(gh)
    expect(r.outcome).toBe('untrusted')
    expect(r.summary).toContain('BACKEND DOWN')
    expect(r.summary).not.toContain('not a red result')
    expect(r.summary).not.toContain('no alert')
    expect(r.summary).not.toContain('a later run judges it')
    expect(r.detail).not.toContain('not a red result')
    expect(r.detail).not.toContain('a later run judges it')
    const failedBuild = fakeGh({ deps: [{ ...dep(60), states: [{ id: 10, state: 'failure' }] }] })
    const b = await go(failedBuild.gh)
    expect(b.outcome).toBe('build-failed')
    expect(b.summary).not.toContain('not a red result')
    expect(b.summary).not.toContain('a later run judges it')
  })
  it('R1-F1: when this run recorded the final backend-down (deployment >= 22 h) it does not say a later run judges it', async () => {
    const { gh, posted } = fakeGh({ deps: [dep(23 * 60)] })
    const r = await go(gh)
    expect(r.outcome).toBe('backend-down')
    expect(posted).toHaveLength(1)
    expect(r.summary).toContain('BACKEND DOWN')
    expect(r.summary).not.toContain('a later run judges it')
    expect(r.summary).toContain('final backend-down result')
    expect(r.summary).not.toContain('no alert, no rollback recommendation;') // no claim about a push this line cannot know
  })
  it('R2-F4: a deployment at the end of its window whose backend-down this run did not post (no PR) does not claim this run recorded it', async () => {
    const { gh, posted } = fakeGh({ deps: [dep(23 * 60)], pulls: { [SHA_A]: null } })
    const r = await go(gh)
    expect(r.outcome).toBe('backend-down')
    expect(posted).toHaveLength(0)
    expect(r.summary).toContain('BACKEND DOWN')
    expect(r.summary).not.toContain('this run recorded')
    expect(r.summary).not.toContain('a later run judges it')
    expect(r.summary).toContain('the final backend-down result stands')
    expect(r.detail).not.toContain('this run recorded')
  })
  it('main() exits 0 for backend-down and writes it, not clear, not inconclusive', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'prod-smoke-'))
    const out = join(dir, 'out')
    writeFileSync(out, '')
    const stdout = vi.spyOn(process.stdout, 'write').mockImplementation(() => true)
    try {
      const { gh } = fakeGh({ deps: [dep(60)] })
      const code = await main({
        env: { GITHUB_OUTPUT: out, GITHUB_REPOSITORY: 'o/r', GH_TOKEN: 't', EVENT_NAME: 'schedule' } as unknown as NodeJS.ProcessEnv,
        deps: { gh: gh as never, identity: (async () => ({ sha: SHA_A, host: 'one.vercel.app' })) as never, health: async () => down, healthBody: dbDown as never, supabaseProbe: (async (names: string[]) => ({ configured: true, down: names })) as never, sleep: async () => {}, now: () => NOW },
      })
      expect(code).toBe(0)
      expect(readFileSync(out, 'utf8')).toContain('outcome=backend-down\nclear=false\ninconclusive=false\n')
    } finally {
      stdout.mockRestore()
    }
  })
})

describe('runReconcile: probe canary (issue 2125)', () => {
  const login = { path: '/login', status: 200, ok: true, reason: null, ms: 4 }
  const healthFail = { path: '/api/public/health', status: 503, ok: false, reason: 'status 503, expected 200', ms: 4 }
  const down: Health = { healthy: false, checks: [login, healthFail] }
  const dbDown = async () => ({ status: 503, json: { ok: false, checks: { db: 'fail', auth: 'ok' } } })
  const dep = { id: 1, sha: SHA_A, host: 'one.vercel.app', minAgo: 60 }
  const go = (gh: ReturnType<typeof fakeGh>['gh'], o: { health?: () => Promise<Health>; supabaseProbe?: unknown; identity?: () => Promise<unknown>; healthBody?: () => Promise<unknown>; eventId?: string } = {}) => runReconcile({
    env: { GITHUB_REPOSITORY: 'o/r', GH_TOKEN: 't', EVENT_NAME: o.eventId ? 'deployment_status' : 'schedule', ...(o.eventId ? { EVENT_DEPLOYMENT_ID: o.eventId } : {}), GITHUB_RUN_ID: '42', GITHUB_SERVER_URL: 'https://github.com' },
    production: { url: 'https://ewiapp.eaglewatch.ph', rollback: { notes: 'Promote after a rollback.' } },
    gh,
    identity: o.identity ?? (async () => ({ sha: SHA_A, host: 'one.vercel.app' })),
    health: o.health ?? (async () => healthy),
    healthBody: o.healthBody ?? (async () => ({ status: 200, json: { ok: true, checks: { db: 'ok', auth: 'ok' } } })),
    supabaseProbe: o.supabaseProbe,
    sleep: async () => {},
    now: () => NOW,
  } as Parameters<typeof runReconcile>[0])

  it('a green run with a canary that answers up: no note, output false, outcome passed and clear', async () => {
    const probe = vi.fn(async (_n: string[]) => ({ configured: true, down: [] as string[] }))
    const r = await go(fakeGh({ deps: [dep] }).gh, { supabaseProbe: probe })
    expect(probe).toHaveBeenCalledTimes(1)
    expect(r).toMatchObject({ outcome: 'passed', clear: true, probeMisconfigured: false, probeLine: null })
    expect(r.summary).not.toContain('probe misconfigured')
    expect(formatOutputs(r, 'EOF_X')).toContain('probe_misconfigured=false')
  })
  it('a canary that reports down while health was 200: the run says so loudly but stays passed and clears', async () => {
    const r = await go(fakeGh({ deps: [dep] }).gh, { supabaseProbe: async (n: string[]) => ({ configured: true, down: n }) })
    expect(r).toMatchObject({ outcome: 'passed', clear: true, probeMisconfigured: true })
    const line = 'Supabase probe misconfigured: db and auth reported down while production health was 200 — check secrets NEXT_PUBLIC_SUPABASE_URL / NEXT_PUBLIC_SUPABASE_ANON_KEY'
    expect(r.probeLine).toBe(line)
    expect(r.summary).toContain(line)
    expect(r.detail).toContain(`**${line}**`)
    expect(formatOutputs(r, 'EOF_X')).toContain('probe_misconfigured=true')
    expect(`${r.summary}${r.detail}`).not.toMatch(/supabase\.co|https?:\/\/[a-z0-9-]+\.supabase/)
  })
  it('a canary that throws is the same as a canary that reports down', async () => {
    const r = await go(fakeGh({ deps: [dep] }).gh, { supabaseProbe: async () => { throw new Error('ENOTFOUND') } })
    expect(r).toMatchObject({ outcome: 'passed', clear: true, probeMisconfigured: true })
  })
  it('an unconfigured probe skips the canary silently', async () => {
    const r = await go(fakeGh({ deps: [dep] }).gh, { supabaseProbe: async () => ({ configured: false }) })
    expect(r).toMatchObject({ outcome: 'passed', clear: true, probeMisconfigured: false, probeLine: null })
    expect((await go(fakeGh({ deps: [dep] }).gh)).probeMisconfigured).toBe(false)
  })
  it('the canary is asked once even when the run samples many times (waiting for the alias), and the later 503 stays failed', async () => {
    // an event for a fresh deployment: the first samples see another host live, then the alias arrives and production is down
    const fresh = { id: 1, sha: SHA_A, host: 'one.vercel.app', minAgo: 1 }
    const probe = vi.fn(async (n: string[]) => ({ configured: true, down: n }))
    let healthCalls = 0
    const r = await go(fakeGh({ deps: [fresh] }).gh, {
      eventId: '1',
      supabaseProbe: probe,
      healthBody: async () => (healthCalls <= 2 ? { status: 200, json: { ok: true, checks: { db: 'ok', auth: 'ok' } } } : await dbDown()),
      // the alias is on another host for the first two health samples, then on this deployment
      identity: async () => ({ sha: SHA_A, host: healthCalls >= 3 ? 'one.vercel.app' : 'two.vercel.app' }),
      health: async () => (++healthCalls <= 2 ? healthy : down),
    })
    expect(healthCalls).toBeGreaterThanOrEqual(4) // two healthy polls, then the unhealthy sample and its recheck
    expect(probe).toHaveBeenCalledTimes(2) // the canary's probe and its confirmation, once for the whole run
    expect(probe).toHaveBeenCalledWith(['db', 'auth'])
    // the health body claims db down and the (misconfigured) probe would "confirm" it: fail closed instead
    expect(r).toMatchObject({ outcome: 'failed', clear: false, probeMisconfigured: true })
    expect(r.summary).not.toContain('BACKEND DOWN')
  })
  it('R1-S1: a run that latched the canary on a healthy sample and then ends rate-limited still carries the probe line in its detail', async () => {
    const fresh = { id: 1, sha: SHA_A, host: 'one.vercel.app', minAgo: 1 }
    const limited: Health = { healthy: false, checks: [{ path: '/login', status: 429, ok: false, reason: 'status 429', ms: 4 }] }
    let healthCalls = 0
    const r = await go(fakeGh({ deps: [fresh] }).gh, {
      eventId: '1',
      supabaseProbe: async (n: string[]) => ({ configured: true, down: n }),
      healthBody: async () => ({ status: 200, json: { ok: true, checks: { db: 'ok', auth: 'ok' } } }),
      identity: async () => ({ sha: SHA_A, host: 'two.vercel.app' }), // the alias never moves: the run keeps polling
      health: async () => (++healthCalls === 1 ? healthy : limited),
    })
    expect(r.probeMisconfigured).toBe(true)
    expect(r.summary).toContain('production could not be checked (HTTP 429)')
    expect(r.summary).toContain(r.probeLine!)
    expect(r.detail).toContain(`**${r.probeLine}**`)
  })
  it('R1-F1: a canary probe that fails just as Supabase goes down (health re-read 503) latches nothing: the following 503 samples are backend-down, not failed', async () => {
    const fresh = { id: 1, sha: SHA_A, host: 'one.vercel.app', minAgo: 1 }
    const probe = vi.fn(async (n: string[]) => ({ configured: true, down: n }))
    let healthCalls = 0
    const r = await go(fakeGh({ deps: [fresh] }).gh, {
      eventId: '1',
      supabaseProbe: probe,
      healthBody: dbDown, // Supabase is already down when the canary re-reads the health
      identity: async () => ({ sha: SHA_A, host: healthCalls >= 3 ? 'one.vercel.app' : 'two.vercel.app' }),
      health: async () => (++healthCalls <= 2 ? healthy : down),
    })
    expect(r).toMatchObject({ outcome: 'backend-down', clear: false, probeMisconfigured: false, probeLine: null })
    expect(r.summary).toContain('BACKEND DOWN')
    expect(r.summary).not.toContain('probe misconfigured')
    expect(r.reports).toHaveLength(0)
  })
  it('main() writes probe_misconfigured=true and a ::warning:: annotation without the secrets', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'prod-smoke-'))
    const out = join(dir, 'out')
    writeFileSync(out, '')
    const stdout = vi.spyOn(process.stdout, 'write').mockImplementation(() => true)
    try {
      const { gh } = fakeGh({ deps: [dep] })
      const code = await main({
        env: { GITHUB_OUTPUT: out, GITHUB_REPOSITORY: 'o/r', GH_TOKEN: 't', EVENT_NAME: 'schedule' } as unknown as NodeJS.ProcessEnv,
        deps: { gh: gh as never, identity: (async () => ({ sha: SHA_A, host: 'one.vercel.app' })) as never, health: async () => healthy, healthBody: (async () => ({ status: 200, json: { ok: true, checks: { db: 'ok', auth: 'ok' } } })) as never, supabaseProbe: (async (names: string[]) => ({ configured: true, down: names })) as never, sleep: async () => {}, now: () => NOW },
      })
      expect(code).toBe(0)
      expect(readFileSync(out, 'utf8')).toContain('outcome=passed\nclear=true\ninconclusive=false\nalert_open=true\nblind_open=true\nbackend_down_open=true\nprobe_misconfigured=true\n')
      const written = stdout.mock.calls.map((c) => String(c[0])).join('')
      expect(written).toContain('::warning::Supabase probe misconfigured: db and auth reported down while production health was 200')
      expect(written).not.toMatch(/https?:/)
    } finally {
      stdout.mockRestore()
    }
  })
})

describe('runReconcile: a live commit that descends from the deployment (inverted createdAt, PR 1689 / 1683)', () => {
  // 64afbc4 merged first, its direct descendant 4371e9f 7 s later; GitHub recorded 4371e9f's deployment at 13:45:37 and
  // 64afbc4's at 13:45:49, so the OLDER commit has the NEWER createdAt. Production serves 4371e9f.
  const OLD = '64afbc48c'.padEnd(40, '0') // the ancestor
  const NEW = '4371e9f5f'.padEnd(40, '0') // the descendant, live
  const deps: Dep[] = [
    { id: 2, sha: OLD, host: 'old.vercel.app', minAgo: 30 }, // created 12 s AFTER the descendant's deployment
    { id: 1, sha: NEW, host: 'new.vercel.app', minAgo: 30.2 },
  ]
  const liveNew = async () => ({ sha: NEW, host: 'new.vercel.app' })
  const pulls = { [OLD]: { number: 1689, merge: OLD }, [NEW]: { number: 1683, merge: NEW } }
  const bodies = (posted: { body: string }[]) => posted.map((p) => p.body).join('\n')

  it('is superseded, green, with no alert verdict and no rollback recommendation', async () => {
    const { gh, posted } = fakeGh({ deps, pulls, ancestry: { [`${OLD}...${NEW}`]: 'ahead' } })
    const r = await run({ gh, live: 'new.vercel.app', identity: liveNew })
    expect(r).toMatchObject({ outcome: 'passed', clear: true })
    const byHost = Object.fromEntries(posted.map((p) => [parseResultMarkers(p.body)[0].vercel, parseResultMarkers(p.body)[0].outcome]))
    expect(byHost).toEqual({ 'old.vercel.app': 'superseded', 'new.vercel.app': 'passed' })
    expect(bodies(posted)).not.toContain('vercel rollback')
    expect(gh.compareCommits).toHaveBeenCalledWith(OLD, NEW)
    expect(gh.compareCommits).toHaveBeenCalledTimes(1) // cached per sha pair
  })

  it('the deployment event ends its polling at once (no 10 minute grace wait) and is superseded', async () => {
    const fresh: Dep[] = [{ ...deps[0], minAgo: 2 }, { ...deps[1], minAgo: 2.2 }]
    const { gh, posted } = fakeGh({ deps: fresh, pulls, ancestry: { [`${OLD}...${NEW}`]: 'ahead' } })
    const sleep = vi.fn(async () => { throw new Error('the event run must not keep polling') })
    const r = await runReconcile({
      env: { GITHUB_REPOSITORY: 'o/r', GH_TOKEN: 't', EVENT_NAME: 'deployment_status', EVENT_DEPLOYMENT_ID: '2', GITHUB_RUN_ID: '1' },
      production: { url: 'https://ewiapp.eaglewatch.ph' }, gh, identity: liveNew, health: async () => healthy, sleep, now: () => NOW,
    })
    expect(sleep).not.toHaveBeenCalled()
    expect(r.outcome).toBe('passed')
    expect(outcomesOf(posted).sort()).toEqual(['passed', 'superseded'])
    expect(bodies(posted)).not.toContain('vercel rollback')
  })

  describe('stays not-live', () => {
    const notLive = async (o: { ancestry?: Record<string, string>; identity?: () => Promise<unknown>; live?: string | null }) => {
      const { gh, posted } = fakeGh({ deps, pulls, ancestry: o.ancestry })
      const r = await run({ gh, live: o.live === undefined ? 'new.vercel.app' : o.live, identity: o.identity ?? liveNew })
      return { r, posted, gh }
    }
    const oldOutcome = (posted: { body: string }[]) => parseResultMarkers(posted.find((p) => p.body.includes('old.vercel.app'))!.body)[0].outcome

    it.each(['behind', 'diverged', 'identical'])('compare says %s (older or unrelated live commit)', async (status) => {
      const { r, posted } = await notLive({ ancestry: { [`${OLD}...${NEW}`]: status } })
      expect(oldOutcome(posted)).toBe('not-live')
      expect(r.outcome).toBe('not-live')
      expect(r.clear).toBe(false)
    })
    it('the compare throws', async () => {
      const { r, posted } = await notLive({ ancestry: { [`${OLD}...${NEW}`]: 'ERROR' } })
      expect(oldOutcome(posted)).toBe('not-live')
      expect(r.outcome).toBe('not-live')
    })
    it('the live sha is unknown: no compare is made', async () => {
      const { r, gh } = await notLive({ identity: async () => ({ sha: null, host: 'new.vercel.app' }), ancestry: { [`${OLD}...${NEW}`]: 'ahead' } })
      expect(r.outcome).toBe('not-live')
      expect(gh.compareCommits).not.toHaveBeenCalled()
    })
    it('a redeploy of the same sha on another host that is not live asks nothing and is not-live', async () => {
      const same: Dep[] = [{ id: 2, sha: NEW, host: 'redeploy.vercel.app', minAgo: 30 }, { id: 1, sha: NEW, host: 'new.vercel.app', minAgo: 30.2 }]
      const { gh, posted } = fakeGh({ deps: same, ancestry: { [`${NEW}...${NEW}`]: 'ahead' } })
      const r = await run({ gh, live: 'new.vercel.app', identity: liveNew })
      expect(gh.compareCommits).not.toHaveBeenCalled()
      expect(r.outcome).toBe('not-live')
      expect(posted.map((p) => parseResultMarkers(p.body)[0]).find((m) => m.vercel === 'redeploy.vercel.app')?.outcome).toBe('not-live')
    })
    it('a rollback: a live OLDER deployment does not turn the newer deployment into superseded', async () => {
      // 4371e9f is the newer commit and deployment but production was rolled back to 64afbc4
      const { gh, posted } = fakeGh({
        deps: [{ id: 3, sha: NEW, host: 'new.vercel.app', minAgo: 30 }, { id: 2, sha: OLD, host: 'old.vercel.app', minAgo: 90 }],
        pulls, ancestry: { [`${NEW}...${OLD}`]: 'behind' },
      })
      const r = await run({ gh, live: 'old.vercel.app', identity: async () => ({ sha: OLD, host: 'old.vercel.app' }) })
      expect(r.outcome).toBe('not-live')
      expect(parseResultMarkers(posted.find((p) => p.body.includes('new.vercel.app'))!.body)[0].outcome).toBe('not-live')
    })
  })

  // The ancestry exception only applies to a candidate whose deployment was an AUTOMATIC build of its own commit: recorded
  // within AUTO_DEPLOY_MAX_MS after that commit's committer date. A deliberate redeploy of an ancestor comes later, builds, never
  // takes the alias, and is ahead on the compare, but it is NOT superseded.
  describe('the automatic-build rule', () => {
    const SEC = 1000
    const ancestry = { [`${OLD}...${NEW}`]: 'ahead' }
    const at = (hhmmss: string) => `2026-10-12T${hhmmss}Z`
    const clock = (hhmmss: string) => Date.parse(at(hhmmss))
    const outcomeOn = (posted: { body: string }[], host: string) => parseResultMarkers(posted.find((p) => p.body.includes(host))!.body)[0].outcome
    // A (the ancestor, never live) created 12:05:00 with its success status the same second; B (live) created 12:00:00
    const redeploy = (commitDate: string | null): { deps: Dep[]; commitDates: Record<string, string | null> } => ({
      deps: [{ id: 2, sha: OLD, host: 'old.vercel.app', minAgo: 0, created: at('12:05:00') }, { id: 1, sha: NEW, host: 'new.vercel.app', minAgo: 0, created: at('12:00:00') }],
      commitDates: { [OLD]: commitDate },
    })
    const reconcile = async (o: { commitDate: string | null; now?: string; compare?: string }) => {
      const { deps, commitDates } = redeploy(o.commitDate)
      const { gh, posted } = fakeGh({ deps, pulls, commitDates, ancestry: { [`${OLD}...${NEW}`]: o.compare ?? 'ahead' } })
      const r = await run({ gh, live: 'new.vercel.app', identity: liveNew, now: clock(o.now ?? '12:30:00') })
      return { r, posted, gh }
    }

    it('exports the age limit as 5 minutes', () => {
      expect(AUTO_DEPLOY_MAX_MS).toBe(5 * 60 * SEC)
    })

    describe('the real incidents, success status recorded in the same second as the deployment', () => {
      it('PR 1689 / 1683: 64afbc4 (commit 13:44:04, deployed 13:45:49) vs live 4371e9f (commit 13:44:10, deployed 13:45:37)', async () => {
        const { gh, posted } = fakeGh({
          deps: [{ id: 2, sha: OLD, host: 'old.vercel.app', minAgo: 0, created: at('13:45:49') }, { id: 1, sha: NEW, host: 'new.vercel.app', minAgo: 0, created: at('13:45:37') }],
          pulls, commitDates: { [OLD]: at('13:44:04') }, ancestry,
        })
        const r = await run({ gh, live: 'new.vercel.app', identity: liveNew, now: clock('13:50:00') })
        expect(outcomeOn(posted, 'old.vercel.app')).toBe('superseded')
        expect(r).toMatchObject({ outcome: 'passed', clear: true })
        expect(posted.map((p) => p.body).join('\n')).not.toContain('vercel rollback')
      })
      it('PR 1638: cda3288 (commit 12:42:28, deployed 12:44:16) vs live b74a8b5 (commit 12:42:33, deployed 12:44:11, status 12:44:12)', async () => {
        const A = 'cda3288'.padEnd(40, '0')
        const B = 'b74a8b5'.padEnd(40, '0')
        const { gh, posted } = fakeGh({
          deps: [{ id: 2, sha: A, host: 'a.vercel.app', minAgo: 0, created: at('12:44:16') }, { id: 1, sha: B, host: 'b.vercel.app', minAgo: 0, created: at('12:44:11') }],
          pulls: { [A]: { number: 1638, merge: A }, [B]: { number: 1637, merge: B } }, commitDates: { [A]: at('12:42:28') }, ancestry: { [`${A}...${B}`]: 'ahead' },
        })
        const r = await run({ gh, live: 'b.vercel.app', identity: async () => ({ sha: B, host: 'b.vercel.app' }), now: clock('12:50:00') })
        expect(outcomeOn(posted, 'a.vercel.app')).toBe('superseded')
        expect(r).toMatchObject({ outcome: 'passed', clear: true })
        expect(posted.map((p) => p.body).join('\n')).not.toContain('vercel rollback')
      })
    })

    it('R2-B1: an ancestor deliberately redeployed after the live deployment (commit 11:57, deployed 12:05) that never took the alias stays not-live, alert kept', async () => {
      const { r, posted, gh } = await reconcile({ commitDate: at('11:57:00') })
      expect(outcomeOn(posted, 'old.vercel.app')).toBe('not-live')
      expect(r).toMatchObject({ outcome: 'not-live', clear: false })
      expect(gh.compareCommits).toHaveBeenCalledTimes(1) // allowed: the age comes from the compare response
    })
    it('an ancestor redeployed hours after its own commit: not-live', async () => {
      const { r, posted } = await reconcile({ commitDate: at('08:00:00') })
      expect(outcomeOn(posted, 'old.vercel.app')).toBe('not-live')
      expect(r.clear).toBe(false)
    })
    it('boundary: exactly 5 minutes after its own commit is superseded', async () => {
      const { r, posted } = await reconcile({ commitDate: at('12:00:00') })
      expect(outcomeOn(posted, 'old.vercel.app')).toBe('superseded')
      expect(r).toMatchObject({ outcome: 'passed', clear: true })
    })
    it('boundary: 1 second over 5 minutes is not-live', async () => {
      const { r, posted } = await reconcile({ commitDate: at('11:59:59') })
      expect(outcomeOn(posted, 'old.vercel.app')).toBe('not-live')
      expect(r.clear).toBe(false)
    })
    it('boundary: a deployment recorded the same second as its commit is superseded', async () => {
      const { posted } = await reconcile({ commitDate: at('12:05:00') })
      expect(outcomeOn(posted, 'old.vercel.app')).toBe('superseded')
    })
    it('clock skew: a commit dated after its deployment is not-live', async () => {
      const { r, posted } = await reconcile({ commitDate: at('12:05:01') })
      expect(outcomeOn(posted, 'old.vercel.app')).toBe('not-live')
      expect(r.clear).toBe(false)
    })
    it.each([['missing', null], ['garbage', 'not a date'], ['empty', '']])('the base commit date is %s: not-live', async (_n, commitDate) => {
      const { r, posted } = await reconcile({ commitDate })
      expect(outcomeOn(posted, 'old.vercel.app')).toBe('not-live')
      expect(r.clear).toBe(false)
    })
    it('two deployments of one ancestor sha are judged by their own age, with one compare for the pair', async () => {
      const { gh, posted } = fakeGh({
        deps: [
          { id: 3, sha: OLD, host: 'redeploy.vercel.app', minAgo: 0, created: at('12:05:00') },
          { id: 2, sha: OLD, host: 'old.vercel.app', minAgo: 0, created: at('12:01:00') },
          { id: 1, sha: NEW, host: 'new.vercel.app', minAgo: 0, created: at('12:00:00') },
        ],
        pulls, commitDates: { [OLD]: at('11:59:30') }, ancestry,
      })
      await run({ gh, live: 'new.vercel.app', identity: liveNew, now: clock('12:30:00') })
      expect(outcomeOn(posted, 'old.vercel.app')).toBe('superseded')
      expect(outcomeOn(posted, 'redeploy.vercel.app')).toBe('not-live')
      expect(gh.compareCommits).toHaveBeenCalledTimes(1)
    })
    it('the live deployment is not in the listing: not-live, no compare', async () => {
      const { deps, commitDates } = redeploy(at('12:04:00'))
      const { gh, posted } = fakeGh({ deps: [deps[0]], pulls, commitDates, ancestry })
      const r = await run({ gh, live: 'new.vercel.app', identity: liveNew, now: clock('12:30:00') })
      expect(outcomeOn(posted, 'old.vercel.app')).toBe('not-live')
      expect(r.clear).toBe(false)
      expect(gh.compareCommits).not.toHaveBeenCalled()
    })

    describe('the event path', () => {
      const event = async (commitDate: string) => {
        let t = clock('12:05:30')
        const sleep = vi.fn(async (ms: number) => { t += ms })
        const { deps, commitDates } = redeploy(commitDate)
        const { gh, posted } = fakeGh({ deps, pulls, commitDates, ancestry })
        const r = await runReconcile({
          env: { GITHUB_REPOSITORY: 'o/r', GH_TOKEN: 't', EVENT_NAME: 'deployment_status', EVENT_DEPLOYMENT_ID: '2', GITHUB_RUN_ID: '1' },
          production: { url: 'https://ewiapp.eaglewatch.ph' }, gh, identity: liveNew, health: async () => healthy, sleep, now: () => t,
        })
        return { r, posted, sleep, waited: t - clock('12:05:30') }
      }
      it('an out-of-rule ancestor keeps polling until the grace, then is not-live', async () => {
        const { r, posted, sleep, waited } = await event(at('11:57:00'))
        expect(sleep).toHaveBeenCalled()
        expect(waited).toBeGreaterThanOrEqual(LIVE_GRACE_MS - 60_000)
        expect(outcomeOn(posted, 'old.vercel.app')).toBe('not-live')
        expect(r.clear).toBe(false)
      })
      it('an in-rule ancestor stops polling at once and is superseded', async () => {
        const { r, posted, sleep } = await event(at('12:03:30'))
        expect(sleep).not.toHaveBeenCalled()
        expect(outcomeOn(posted, 'old.vercel.app')).toBe('superseded')
        expect(r).toMatchObject({ outcome: 'passed', clear: true })
      })
    })
  })
})

describe('runReconcile: rate limit, unhealthy attribution, baseline and cap', () => {
  const days = (n: number) => n * 24 * 60

  it('an unhealthy live deployment fails only itself: older deployments are superseded, not failed', async () => {
    const { gh, posted } = fakeGh({
      deps: [
        { id: 4, sha: shaOf(4), host: 'four.vercel.app', minAgo: 10 },
        { id: 3, sha: shaOf(3), host: 'three.vercel.app', minAgo: 100 },
        { id: 2, sha: shaOf(2), host: 'two.vercel.app', minAgo: 200 },
        { id: 1, sha: shaOf(1), host: 'one.vercel.app', minAgo: 300 },
      ],
    })
    const r = await run({ gh, live: 'four.vercel.app', health: unhealthy })
    expect(r.outcome).toBe('failed')
    const byHost = Object.fromEntries(posted.map((p) => [parseResultMarkers(p.body)[0].vercel, parseResultMarkers(p.body)[0].outcome]))
    expect(byHost).toEqual({ 'four.vercel.app': 'failed', 'three.vercel.app': 'superseded', 'two.vercel.app': 'superseded', 'one.vercel.app': 'superseded' })
  })

  it('live unknown and unhealthy: only the newest deployment is failed, older ones are left alone', async () => {
    const { gh, posted } = fakeGh({
      deps: [
        { id: 3, sha: shaOf(3), host: 'three.vercel.app', minAgo: 10 },
        { id: 2, sha: shaOf(2), host: 'two.vercel.app', minAgo: 100 },
        { id: 1, sha: shaOf(1), host: 'one.vercel.app', minAgo: 200 },
      ],
    })
    const r = await run({ gh, live: null, health: unhealthy })
    expect(r.outcome).toBe('failed')
    expect(posted.map((p) => parseResultMarkers(p.body)[0].vercel)).toEqual(['three.vercel.app'])
    expect(outcomesOf(posted)).toEqual(['failed'])
  })

  describe('the live host cannot be read (issue 1458)', () => {
    const resultOn = (c: { sha: string; id: string; status: string; host: string }, outcome: string, minAgo: number) => ({
      user: { login: BOT_AUTHOR },
      body: formatResultMarker({ sha: c.sha, deployment: c.id, status: c.status, vercel: c.host, outcome, observed: iso(minAgo), run: '1' }),
    })
    const one = { sha: SHA_A, id: '1', status: '10', host: 'one.vercel.app' }
    const deps = [{ id: 1, sha: SHA_A, host: 'one.vercel.app', minAgo: 30 }]

    it('(a) an outage with an unreadable build marker supersedes the earlier passed result on the newest deployment', async () => {
      const { gh, posted } = fakeGh({ deps, comments: { 100: [resultOn(one, 'passed', 20)] } })
      const r = await run({ gh, live: null, health: unhealthy })
      expect(outcomesOf(posted)).toEqual(['failed'])
      expect(posted.map((p) => p.pr)).toEqual([100])
      expect(r).toMatchObject({ outcome: 'failed', clear: false })
      // the failed comment is now the newest result: a second outage run does not repeat it
      const again = fakeGh({ deps, comments: { 100: [resultOn(one, 'passed', 20), { user: { login: BOT_AUTHOR }, body: posted[0].body }] } })
      await run({ gh: again.gh, live: null, health: unhealthy })
      expect(again.posted).toEqual([])
    })

    it('(b) the recovery is recorded when the site is healthy again but the marker is still unreadable', async () => {
      const { gh, posted } = fakeGh({ deps, comments: { 100: [resultOn(one, 'passed', 40), resultOn(one, 'failed', 20)] } })
      const r = await run({ gh, live: null })
      expect(outcomesOf(posted)).toEqual(['unverified'])
      expect(r).toMatchObject({ outcome: 'passed', clear: true })
    })

    it('(c) a rate-limited run never does this', async () => {
      const { gh, posted } = fakeGh({ deps, comments: { 100: [resultOn(one, 'passed', 20)] } })
      const r = await run({ gh, live: null, identity: rateLimitedId, health: rateLimitedHealth })
      expect(posted).toEqual([])
      expect(r).toMatchObject({ outcome: 'inconclusive', clear: false })
    })

    it('(d) an older candidate is never presumed live', async () => {
      const two = { sha: SHA_B, id: '2', status: '20', host: 'two.vercel.app' }
      const mk = () => fakeGh({
        deps: [{ id: 2, sha: SHA_B, host: 'two.vercel.app', minAgo: 10 }, { id: 1, sha: SHA_A, host: 'one.vercel.app', minAgo: 100 }],
        pulls: { [SHA_A]: { number: 100, merge: SHA_A }, [SHA_B]: { number: 101, merge: SHA_B } },
        comments: { 100: [resultOn(one, 'passed', 90)], 101: [resultOn(two, 'failed', 5)] },
      })
      // the newest already carries the same failed result; the older one's earlier pass must stay untouched
      const { gh, posted } = mk()
      await run({ gh, live: null, health: unhealthy })
      expect(posted).toEqual([])
      // and once the newest changes (healthy again) only IT is updated, never the older deployment
      const healthyRun = mk()
      await run({ gh: healthyRun.gh, live: null })
      expect(healthyRun.posted.map((p) => p.pr)).toEqual([101])
      expect(outcomesOf(healthyRun.posted)).toEqual(['unverified'])
    })
  })

  describe('HTTP 429 from production', () => {
    it('is inconclusive: nothing reported, not red, not clear, no minutes-long grace polling', async () => {
      const { gh, posted } = fakeGh({ deps: [{ id: 2, sha: SHA_B, host: 'two.vercel.app', minAgo: 2 }, { id: 1, sha: SHA_A, host: 'one.vercel.app', minAgo: 90 }] })
      const slept: number[] = []
      const sleep = async (ms: number) => { slept.push(ms); if (slept.length > 60) throw new Error('polling forever') }
      const r = await run({
        gh, live: null, identity: rateLimitedId, sleep,
        health: rateLimitedHealth,
        env: { EVENT_NAME: 'deployment_status', EVENT_DEPLOYMENT_ID: '2' },
      })
      expect(posted).toEqual([])
      expect(r).toMatchObject({ outcome: 'inconclusive', clear: false, inconclusive: true, reports: [] })
      expect(isRed(r.outcome)).toBe(false)
      // only the 429 backoff slept (60 s waits within the 5-minute budget), never the 30 s grace poll
      expect(slept.reduce((a, b) => a + b, 0)).toBeLessThanOrEqual(RATE_LIMIT_BUDGET_MS)
      expect(slept.every((ms) => ms === 60_000)).toBe(true)
      expect(r.summary).toContain('could not be checked (HTTP 429)')
      expect(r.detail).toContain('x-vercel-mitigated: challenge')
      expect(r.detail).toContain('retry-after: 60')
      expect(r.detail).toContain('Nothing was reported; production was NOT verified.')
      expect(r.detail).toContain("the owner decides a bypass rule")
    })

    it('the 116-candidate regression: a healthy production answering 429 posts nothing, first run or not', async () => {
      const deps = Array.from({ length: 116 }, (_, i) => ({ id: i + 1, sha: shaOf(i + 1), host: `h${i + 1}.vercel.app`, minAgo: 10 + i * 20 }))
      for (const recent of [[], undefined]) {
        const { gh, posted } = fakeGh({ deps, recent })
        const r = await run({ gh, live: null, identity: rateLimitedId, health: rateLimitedHealth })
        expect(posted).toEqual([])
        expect(r).toMatchObject({ outcome: 'inconclusive', clear: false })
      }
    })

    it('a build failure is still reported (it comes from GitHub, not production) and stays red', async () => {
      const { gh, posted } = fakeGh({ deps: [{ id: 1, sha: SHA_A, host: 'one.vercel.app', minAgo: 30, states: [{ id: 10, state: 'failure' }] }] })
      const r = await run({ gh, live: null, identity: rateLimitedId, health: rateLimitedHealth })
      expect(outcomesOf(posted)).toEqual(['build-failed'])
      expect(r).toMatchObject({ outcome: 'build-failed', clear: false, inconclusive: false })
    })

    it('...and it still says production was rate limited (rateLimited), so the smoke job can mark a run that checked nothing about Supabase (issue 2329)', async () => {
      const { gh } = fakeGh({ deps: [{ id: 1, sha: SHA_A, host: 'one.vercel.app', minAgo: 30, states: [{ id: 10, state: 'failure' }] }] })
      expect(await run({ gh, live: null, identity: rateLimitedId, health: rateLimitedHealth })).toMatchObject({ outcome: 'build-failed', rateLimited: true })
      expect(await run({ gh: fakeGh({ deps: [{ id: 1, sha: SHA_A, host: 'one.vercel.app', minAgo: 30 }] }).gh, live: 'one.vercel.app' })).toMatchObject({ rateLimited: false })
    })

    describe('an older build failure that a newer deployment already resolved (R1-B1)', () => {
      const botComment = (o: Parameters<typeof formatResultMarker>[0]) => ({ user: { login: BOT_AUTHOR }, body: formatResultMarker(o) })
      const failedMarker = botComment({ sha: SHA_A, deployment: '1', status: '10', vercel: 'one.vercel.app', outcome: 'build-failed', observed: iso(150), run: '7' })
      const passedMarker = botComment({ sha: SHA_B, deployment: '2', status: '20', vercel: 'two.vercel.app', outcome: 'passed', observed: iso(50), run: '8' })
      const deps = [
        { id: 2, sha: SHA_B, host: 'two.vercel.app', minAgo: 60 },
        { id: 1, sha: SHA_A, host: 'one.vercel.app', minAgo: 200, states: [{ id: 10, state: 'failure' }] },
      ]
      const pulls = { [SHA_B]: { number: 100, merge: SHA_B }, [SHA_A]: { number: 101, merge: SHA_A } }

      it('a healthy run is passed, and the same deployments under a 429 are inconclusive (no flag)', async () => {
        const comments = { 100: [passedMarker], 101: [failedMarker] }
        const healthyRun = fakeGh({ deps, comments, pulls })
        expect(await run({ gh: healthyRun.gh, live: 'two.vercel.app' })).toMatchObject({ outcome: 'passed', clear: true })
        const limited = fakeGh({ deps, comments, pulls })
        const r = await run({ gh: limited.gh, live: null, identity: rateLimitedId, health: rateLimitedHealth })
        expect(limited.posted).toEqual([])
        expect(r).toMatchObject({ outcome: 'inconclusive', clear: false, inconclusive: true })
        expect(isRed(r.outcome)).toBe(false)
      })

      it('the newer pass may be recorded on any PR (a recent repo-wide comment) and is matched by deployment', async () => {
        const { gh, posted } = fakeGh({ deps, comments: { 101: [failedMarker] }, pulls, recent: [passedMarker, failedMarker] })
        const r = await run({ gh, live: null, identity: rateLimitedId, health: rateLimitedHealth })
        expect(posted).toEqual([])
        expect(r).toMatchObject({ outcome: 'inconclusive', inconclusive: true })
      })

      it('an old build failure with NO newer passed result still counts red', async () => {
        const { gh, posted } = fakeGh({ deps, comments: { 101: [failedMarker] }, pulls, recent: [failedMarker] })
        const r = await run({ gh, live: null, identity: rateLimitedId, health: rateLimitedHealth })
        expect(posted).toEqual([])
        expect(r).toMatchObject({ outcome: 'build-failed', clear: false, inconclusive: false })
      })

      it('a recorded pass that is OLDER than the failure does not resolve it', async () => {
        const olderPass = botComment({ sha: SHA_C, deployment: '3', status: '30', vercel: 'three.vercel.app', outcome: 'passed', observed: iso(400), run: '5' })
        const { gh } = fakeGh({ deps: [deps[1], { id: 3, sha: SHA_C, host: 'three.vercel.app', minAgo: 400 }], comments: { 101: [failedMarker] }, pulls, recent: [olderPass, failedMarker] })
        const r = await run({ gh, live: null, identity: rateLimitedId, health: rateLimitedHealth })
        expect(r).toMatchObject({ outcome: 'build-failed', clear: false })
      })
    })

    it('main() exits 0 and writes inconclusive=true', async () => {
      const dir = mkdtempSync(join(tmpdir(), 'prod-smoke-'))
      const out = join(dir, 'out')
      writeFileSync(out, '')
      const stdout = vi.spyOn(process.stdout, 'write').mockImplementation(() => true)
      try {
        const { gh } = fakeGh({ deps: [{ id: 1, sha: SHA_A, host: 'one.vercel.app', minAgo: 30 }] })
        const code = await main({
          env: { GITHUB_OUTPUT: out, GITHUB_REPOSITORY: 'o/r', GH_TOKEN: 't', EVENT_NAME: 'schedule' } as unknown as NodeJS.ProcessEnv,
          deps: { gh: gh as never, identity: rateLimitedId as never, health: async () => rateLimitedHealth, sleep: async () => {}, now: () => NOW },
        })
        expect(code).toBe(0)
        const text = readFileSync(out, 'utf8')
        expect(text).toContain('outcome=inconclusive\nclear=false\ninconclusive=true\n')
      } finally {
        stdout.mockRestore()
      }
    })
  })

  describe('baseline (no earlier results)', () => {
    const many = (n: number) => Array.from({ length: n }, (_, i) => ({ id: i + 1, sha: shaOf(i + 1), host: `h${i + 1}.vercel.app`, minAgo: 10 + i * 60 }))

    it('reports only the newest deployment, whatever the backlog', async () => {
      const { gh, posted } = fakeGh({ deps: many(30), recent: [] })
      const r = await run({ gh, live: 'h1.vercel.app' })
      expect(posted).toHaveLength(1)
      expect(parseResultMarkers(posted[0].body)[0]).toMatchObject({ vercel: 'h1.vercel.app', outcome: 'passed' })
      expect(r.detail).toContain('Baseline: no earlier results, reporting only the newest deployment')
      expect(gh.listRecentResultComments).toHaveBeenCalledTimes(1)
      expect(Date.parse(gh.listRecentResultComments.mock.calls[0][0])).toBe(NOW - 48 * 3600 * 1000)
    })

    it('still reports the forced deployments: the event one and a dispatched PR', async () => {
      const deps = many(6)
      const { gh, posted } = fakeGh({ deps, recent: [], pulls: { [deps[4].sha]: { number: 77, merge: deps[4].sha } } })
      await run({ gh, live: 'h1.vercel.app', env: { EVENT_NAME: 'workflow_dispatch', DISPATCH_PR: '77' } })
      expect(posted.map((p) => parseResultMarkers(p.body)[0].vercel).sort()).toEqual(['h1.vercel.app', 'h5.vercel.app'])
    })

    it('is not baseline once any bot result exists in the window', async () => {
      const { gh, posted } = fakeGh({ deps: many(3) })
      const r = await run({ gh, live: 'h1.vercel.app' })
      expect(posted).toHaveLength(3)
      expect(r.detail).not.toContain('Baseline')
    })

    it('ignores a non-bot or malformed comment when deciding it is the first run', async () => {
      const { gh, posted } = fakeGh({ deps: many(3), recent: [{ user: { login: 'mallory' }, body: PRIOR_RESULT.body }, { user: { login: BOT_AUTHOR }, body: 'no marker' }] })
      await run({ gh, live: 'h1.vercel.app' })
      expect(posted).toHaveLength(1)
    })
  })

  describe('the baseline cutoff outlives the baseline run (R1-S1)', () => {
    const mk = (id: number, minAgo: number) => ({ id, sha: shaOf(id), host: `h${id}.vercel.app`, minAgo })
    const old = Array.from({ length: 12 }, (_, i) => mk(20 + i, 900 + i * 60)) // newest old one = 20, the baseline deployment
    const pulls = (deps: { id: number; sha: string }[]) => Object.fromEntries(deps.map((d) => [d.sha, { number: 200 + d.id, merge: d.sha }]))
    const botComments = (posted: { pr: number; body: string }[]) => posted.map((p) => ({ user: { login: BOT_AUTHOR }, body: p.body }))
    const byPr = (posted: { pr: number; body: string }[]) => {
      const out: Record<number, unknown[]> = {}
      for (const p of posted) (out[p.pr] ??= []).push({ user: { login: BOT_AUTHOR }, body: p.body })
      return out
    }

    it('run 1 stamps the baseline deployment on the comment it posts; later runs do not stamp', async () => {
      const first = fakeGh({ deps: old, recent: [], pulls: pulls(old) })
      await run({ gh: first.gh, live: 'h20.vercel.app' })
      expect(first.posted).toHaveLength(1)
      expect(parseBaselineMarkers(first.posted[0].body)).toEqual([{ deployment: '20', created: iso(900), run: '42' }])
      expect(parseResultMarkers(first.posted[0].body)).toHaveLength(1)
      const dep = mk(99, 5)
      const second = fakeGh({ deps: [dep, ...old], recent: botComments(first.posted), comments: byPr(first.posted), pulls: pulls([dep, ...old]) })
      await run({ gh: second.gh, live: 'h99.vercel.app' })
      expect(second.posted).toHaveLength(1)
      expect(parseBaselineMarkers(second.posted[0].body)).toEqual([])
    })

    it('run 2 posts nothing for the older backlog, and says how many it skipped', async () => {
      const first = fakeGh({ deps: old, recent: [], pulls: pulls(old) })
      await run({ gh: first.gh, live: 'h20.vercel.app' })
      const second = fakeGh({ deps: old, recent: botComments(first.posted), comments: byPr(first.posted), pulls: pulls(old) })
      const r = await run({ gh: second.gh, live: 'h20.vercel.app' })
      expect(second.posted).toEqual([])
      expect(r).toMatchObject({ outcome: 'passed', clear: true })
      expect(r.detail).not.toContain('Baseline:')
      expect(r.detail).toContain(`11 deployments older than the baseline (${iso(900)}) skipped`)
    })

    it('a deployment created after the cutoff is still reported', async () => {
      const first = fakeGh({ deps: old, recent: [], pulls: pulls(old) })
      await run({ gh: first.gh, live: 'h20.vercel.app' })
      const fresh = mk(99, 5)
      const deps = [fresh, ...old]
      const second = fakeGh({ deps, recent: botComments(first.posted), comments: byPr(first.posted), pulls: pulls(deps) })
      await run({ gh: second.gh, live: 'h99.vercel.app' })
      expect(second.posted.map((p) => parseResultMarkers(p.body)[0].vercel)).toEqual(['h99.vercel.app'])
    })

    it('reports the cap deferred, newer than the cutoff, on the following run', async () => {
      const first = fakeGh({ deps: old, recent: [], pulls: pulls(old) })
      await run({ gh: first.gh, live: 'h20.vercel.app' })
      const fresh = Array.from({ length: 7 }, (_, i) => mk(50 + i, 10 + i * 30))
      const deps = [...fresh, ...old]
      const second = fakeGh({ deps, recent: botComments(first.posted), comments: byPr(first.posted), pulls: pulls(deps) })
      await run({ gh: second.gh, live: 'h50.vercel.app' })
      expect(second.posted.map((p) => parseResultMarkers(p.body)[0].vercel)).toEqual(['h50', 'h51', 'h52', 'h53', 'h54'].map((h) => `${h}.vercel.app`))
      const sofar = [...first.posted, ...second.posted]
      const third = fakeGh({ deps, recent: botComments(sofar), comments: byPr(sofar), pulls: pulls(deps) })
      await run({ gh: third.gh, live: 'h50.vercel.app' })
      expect(third.posted.map((p) => parseResultMarkers(p.body)[0].vercel).sort()).toEqual(['h55.vercel.app', 'h56.vercel.app'])
    })

    it('forced deployments (event, dispatch) older than the cutoff are still reported', async () => {
      const first = fakeGh({ deps: old, recent: [], pulls: pulls(old) })
      await run({ gh: first.gh, live: 'h20.vercel.app' })
      const second = fakeGh({ deps: old, recent: botComments(first.posted), comments: byPr(first.posted), pulls: pulls(old) })
      await run({ gh: second.gh, live: 'h20.vercel.app', env: { EVENT_NAME: 'workflow_dispatch', DISPATCH_PR: '225' } })
      expect(second.posted.map((p) => parseResultMarkers(p.body)[0].vercel)).toEqual(['h25.vercel.app'])
    })

    it('ignores a baseline marker from a non-bot, and a malformed one', async () => {
      const marker = (created: string) => `<!-- prod-smoke-baseline v=1 deployment=1 created=${created} run=1 -->`
      for (const comment of [
        { user: { login: 'mallory' }, body: marker(iso(1)) },
        { user: { login: BOT_AUTHOR }, body: marker('not-a-date') },
        { user: { login: BOT_AUTHOR }, body: '<!-- prod-smoke-baseline v=1 deployment=1 created=2026-10-12T11:59:00Z -->' },
      ]) {
        const deps = Array.from({ length: 5 }, (_, i) => mk(i + 1, 10 + i * 60))
        const { gh, posted } = fakeGh({ deps, recent: [PRIOR_RESULT, comment] })
        const r = await run({ gh, live: 'h1.vercel.app' })
        expect(posted).toHaveLength(5)
        expect(r.detail).not.toContain('older than the baseline')
      }
    })

    it('uses the NEWEST baseline marker as the cutoff', async () => {
      const marker = (created: string) => ({ user: { login: BOT_AUTHOR }, body: formatBaselineMarker({ deployment: '1', created, run: '1' }) })
      const deps = Array.from({ length: 5 }, (_, i) => mk(i + 1, 10 + i * 60)) // 10, 70, 130, 190, 250 min ago
      const { gh, posted } = fakeGh({ deps, recent: [PRIOR_RESULT, marker(iso(500)), marker(iso(100))] })
      await run({ gh, live: 'h1.vercel.app' })
      expect(posted.map((p) => parseResultMarkers(p.body)[0].vercel)).toEqual(['h1.vercel.app', 'h2.vercel.app'])
    })
  })

  describe('report cap and window', () => {
    it('posts at most 5 per run, newest first, and lists the rest as deferred', async () => {
      const deps = Array.from({ length: 12 }, (_, i) => ({ id: i + 1, sha: shaOf(i + 1), host: `h${i + 1}.vercel.app`, minAgo: 10 + i * 60 }))
      const { gh, posted } = fakeGh({ deps })
      const r = await run({ gh, live: 'h1.vercel.app' })
      expect(MAX_REPORTS_PER_RUN).toBe(5)
      expect(posted.map((p) => parseResultMarkers(p.body)[0].vercel)).toEqual(['h1', 'h2', 'h3', 'h4', 'h5'].map((h) => `${h}.vercel.app`))
      expect(r.reports).toHaveLength(5)
      expect(r.detail).toContain('Deferred to the next run (cap of 5 per run)')
      const deferred = r.detail.split('Deferred to the next run (cap of 5 per run)')[1]
      expect((deferred.match(/vercel\.app/g) ?? [])).toHaveLength(7)
      expect(deferred).toContain('h12.vercel.app')
    })

    it('the live and event deployments are posted before newer unreported ones', async () => {
      const deps = Array.from({ length: 8 }, (_, i) => ({ id: i + 1, sha: shaOf(i + 1), host: `h${i + 1}.vercel.app`, minAgo: 10 + i * 60 }))
      const { gh, posted } = fakeGh({ deps })
      // h1 is newest but h3 is live and h8 (the oldest) is the event deployment (long past its grace, so not-live)
      await run({ gh, live: 'h3.vercel.app', env: { EVENT_NAME: 'deployment_status', EVENT_DEPLOYMENT_ID: '8' } })
      const hosts = posted.map((p) => parseResultMarkers(p.body)[0].vercel)
      expect(hosts.slice(0, 2)).toEqual(['h8.vercel.app', 'h3.vercel.app'])
      expect(hosts).toHaveLength(5)
    })

    // A failure counts while it is unresolved (no newer deployment passed since), whether or not this run posted it. The
    // live deployment here is the OLDEST, so every newer one is not-live and unresolved; the cap defers the oldest of them.
    it('a deferred red item still decides the run verdict', async () => {
      const deps = [
        ...Array.from({ length: 6 }, (_, i) => ({ id: i + 2, sha: shaOf(i + 2), host: `h${i + 2}.vercel.app`, minAgo: 10 + i * 60 })),
        { id: 1, sha: shaOf(1), host: 'h1.vercel.app', minAgo: 1000 },
      ]
      const { gh, posted } = fakeGh({ deps })
      const r = await run({ gh, live: 'h1.vercel.app' })
      expect(posted).toHaveLength(5)
      const deferred = r.detail.split('Deferred to the next run (cap of 5 per run)')[1]
      expect(deferred).toContain('h7.vercel.app')
      expect(deferred).toContain('not-live')
      expect(r.outcome).toBe('not-live')
      expect(r.clear).toBe(false)
    })

    it('does not look back past 48 hours', async () => {
      const { gh, posted } = fakeGh({ deps: [{ id: 2, sha: SHA_B, host: 'two.vercel.app', minAgo: 10 }, { id: 1, sha: SHA_A, host: 'one.vercel.app', minAgo: days(3) }] })
      await run({ gh, live: 'two.vercel.app' })
      expect(posted.map((p) => parseResultMarkers(p.body)[0].vercel)).toEqual(['two.vercel.app'])
    })
  })
})

describe('unresolved failures stay red', () => {
  const commentsFrom = (posted: { pr: number; body: string }[]) => {
    const out: Record<number, unknown[]> = {}
    for (const p of posted) (out[p.pr] ??= []).push({ user: { login: BOT_AUTHOR }, body: p.body })
    return out
  }
  const deps = [{ id: 2, sha: SHA_B, host: 'two.vercel.app', minAgo: 12 }, { id: 1, sha: SHA_A, host: 'one.vercel.app', minAgo: 90 }]

  it('an already-reported not-live deployment keeps the schedule run red, with no duplicate comment, until it is live and healthy', async () => {
    const event = fakeGh({ deps })
    const first = await run({ gh: event.gh, live: 'one.vercel.app', env: { EVENT_NAME: 'deployment_status', EVENT_DEPLOYMENT_ID: '2' } })
    expect(first).toMatchObject({ outcome: 'not-live', clear: false })
    const comments = commentsFrom(event.posted)
    expect(event.posted.map((p) => parseResultMarkers(p.body)[0].outcome).sort()).toEqual(['not-live', 'passed'])

    const later = fakeGh({ deps, comments })
    const second = await run({ gh: later.gh, live: 'one.vercel.app' })
    expect(later.posted).toEqual([])
    expect(second.reports).toEqual([])
    expect(second).toMatchObject({ outcome: 'not-live', clear: false })
    expect(second.detail).toContain('Unresolved')

    const recovered = fakeGh({ deps, comments })
    const third = await run({ gh: recovered.gh, live: 'two.vercel.app' })
    expect(third).toMatchObject({ outcome: 'passed', clear: true })
    expect(recovered.posted.map((p) => parseResultMarkers(p.body)[0].outcome)).toEqual(['passed'])
  })

  it('a reported build failure stays red while it is the newest, and clears once a newer deployment passes', async () => {
    const failing = [{ id: 2, sha: SHA_B, host: 'two.vercel.app', minAgo: 30, states: [{ id: 20, state: 'failure' }] }, { id: 1, sha: SHA_A, host: 'one.vercel.app', minAgo: 90 }]
    const pulls = { [SHA_B]: { number: 100, merge: SHA_B }, [SHA_A]: { number: 101, merge: SHA_A }, [SHA_C]: { number: 102, merge: SHA_C } }
    const first = fakeGh({ deps: failing, pulls })
    await run({ gh: first.gh, live: 'one.vercel.app' })
    const comments = commentsFrom(first.posted)
    const again = fakeGh({ deps: failing, comments, pulls })
    expect(await run({ gh: again.gh, live: 'one.vercel.app' })).toMatchObject({ outcome: 'build-failed', clear: false })
    expect(again.posted).toEqual([])
    const fixed = [{ id: 3, sha: SHA_C, host: 'three.vercel.app', minAgo: 5 }, ...failing]
    const next = fakeGh({ deps: fixed, comments, pulls })
    expect(await run({ gh: next.gh, live: 'three.vercel.app' })).toMatchObject({ outcome: 'passed', clear: true })
  })

  // issue 1481: the reporting window decides what gets a NEW comment, never whether the current state is red.
  it('a newest deployment that failed stays red past the reporting window while the older one stays live', async () => {
    const failing = [
      { id: 2, sha: SHA_B, host: 'two.vercel.app', minAgo: 3 * 24 * 60, states: [{ id: 20, state: 'failure' }] },
      { id: 1, sha: SHA_A, host: 'one.vercel.app', minAgo: 4 * 24 * 60 },
    ]
    const { gh } = fakeGh({ deps: failing })
    const r = await run({ gh, live: 'one.vercel.app' })
    expect(r).toMatchObject({ outcome: 'build-failed', clear: false })
    expect(r.detail).toContain('Unresolved')
  })

  it('a newest deployment that never went live stays red past the reporting window', async () => {
    const stuck = [{ id: 2, sha: SHA_B, host: 'two.vercel.app', minAgo: 3 * 24 * 60 }, { id: 1, sha: SHA_A, host: 'one.vercel.app', minAgo: 4 * 24 * 60 }]
    const { gh } = fakeGh({ deps: stuck })
    expect(await run({ gh, live: 'one.vercel.app' })).toMatchObject({ outcome: 'not-live', clear: false })
  })

  // issue 1480: a historical failure is reported, but the run's verdict is the CURRENT state (unresolved failures only).
  describe('a historical failure that a newer passing deployment resolved does not turn the run red', () => {
    const history = [
      { id: 2, sha: SHA_B, host: 'two.vercel.app', minAgo: 60 },
      { id: 1, sha: SHA_A, host: 'one.vercel.app', minAgo: 120, states: [{ id: 10, state: 'failure' }] },
    ]
    const pulls = { [SHA_B]: { number: 200, merge: SHA_B }, [SHA_A]: { number: 201, merge: SHA_A } }

    it('a late deployment_status event for the old failure', async () => {
      const { gh, posted } = fakeGh({ deps: history, pulls })
      const r = await run({ gh, live: 'two.vercel.app', env: { EVENT_NAME: 'deployment_status', EVENT_DEPLOYMENT_ID: '1' } })
      expect(posted.filter((p) => p.pr === 201).map((p) => parseResultMarkers(p.body)[0].outcome)).toEqual(['build-failed'])
      expect(r).toMatchObject({ outcome: 'passed', clear: true })
    })

    it('a dispatched backfill of the old failure, whatever its age', async () => {
      const old = [history[0], { ...history[1], minAgo: 20 * 24 * 60 }]
      const { gh, posted } = fakeGh({ deps: old, pulls })
      const r = await run({ gh, live: 'two.vercel.app', env: { EVENT_NAME: 'workflow_dispatch', DISPATCH_PR: '201' } })
      expect(posted.filter((p) => p.pr === 201).map((p) => parseResultMarkers(p.body)[0].outcome)).toEqual(['build-failed'])
      expect(r).toMatchObject({ outcome: 'passed', clear: true })
    })

    it('a scheduled run that posts the old failure for the first time', async () => {
      const { gh, posted } = fakeGh({ deps: history, pulls })
      const r = await run({ gh, live: 'two.vercel.app' })
      expect(outcomesOf(posted).sort()).toEqual(['build-failed', 'passed'])
      expect(r).toMatchObject({ outcome: 'passed', clear: true })
    })
  })
})

describe('deployment listing', () => {
  const dep = (id: number, minAgo: number) => ({ id, sha: SHA_A, created_at: iso(minAgo), creator: { login: 'vercel[bot]' } })
  const DAY = 24 * 60
  function ghWith(pages: Record<number, unknown[]>) {
    const calls: string[] = []
    const exec = vi.fn((_cmd: string, args: string[]) => {
      calls.push(args[1])
      const page = Number(/[?&]page=(\d+)/.exec(args[1])?.[1] ?? 1)
      return JSON.stringify(pages[page] ?? [])
    })
    return { gh: createGh({ repo: 'o/r', env: { ...process.env }, exec: exec as never, now: () => NOW }), calls }
  }
  const full = (startId: number, startAgo: number, stepMin: number) => Array.from({ length: 20 }, (_, i) => dep(startId + i, startAgo + i * stepMin))

  it('pages past the first 20 and stops once a page reaches back beyond the 48-hour window', async () => {
    const { gh, calls } = ghWith({
      1: full(100, 10, 60),
      2: full(200, 1300, 60), // oldest is ~40h old: still inside the window, keep going
      3: full(300, 2 * DAY + 20, 60), // oldest is older than 48h: last page
      4: full(400, 3 * DAY, 60),
    })
    const r = gh.listDeployments()
    expect(r.truncated).toBe(false)
    expect(r.deployments).toHaveLength(60)
    expect(calls).toHaveLength(3)
    expect(calls[2]).toContain('environment=Production')
    expect(calls[2]).toContain('page=3')
  })

  it('asks for open issues carrying the label, one row is enough, and answers with how many came back', () => {
    const answer = (rows: unknown[]) => {
      const exec = vi.fn((_cmd: string, _args: string[]) => JSON.stringify(rows))
      const gh = createGh({ repo: 'o/r', env: { ...process.env }, exec: exec as never, now: () => NOW })
      return { gh, exec }
    }
    const open = answer([{ number: 7 }])
    expect(open.gh.openAlertCount('prod-smoke-failed')).toBe(1)
    expect(open.exec.mock.calls[0][1]).toEqual(['api', 'repos/o/r/issues?labels=prod-smoke-failed&state=open&per_page=1'])
    expect(answer([]).gh.openAlertCount('prod-smoke-failed')).toBe(0)
  })

  it('reads the recent bot-result comments repo-wide, since the window start, flattened across pages', () => {
    const exec = vi.fn((_cmd: string, _args: string[]) => JSON.stringify([[{ id: 1 }, { id: 2 }], [{ id: 3 }]]))
    const gh = createGh({ repo: 'o/r', env: { ...process.env }, exec: exec as never, now: () => NOW })
    const since = '2026-10-10T12:00:00Z'
    expect(gh.listRecentResultComments(since)).toEqual([{ id: 1 }, { id: 2 }, { id: 3 }])
    expect(exec.mock.calls[0][1]).toEqual(['api', '--paginate', '--slurp', `repos/o/r/issues/comments?since=${since}&per_page=100`])
  })

  it('stops on a short page', async () => {
    const { gh, calls } = ghWith({ 1: full(100, 10, 60), 2: [dep(1, 5000)] })
    const r = gh.listDeployments()
    expect(r.deployments).toHaveLength(21)
    expect(r.truncated).toBe(false)
    expect(calls).toHaveLength(2)
  })

  it('is hard-capped at 10 pages and says so when the window is still not reached', async () => {
    const pages: Record<number, unknown[]> = {}
    for (let p = 1; p <= 12; p++) pages[p] = full(p * 100, 1 + (p - 1) * 20, 1)
    const { gh, calls } = ghWith(pages)
    const r = gh.listDeployments()
    expect(calls).toHaveLength(10)
    expect(r.deployments).toHaveLength(200)
    expect(r.truncated).toBe(true)
  })

  it('looks a dispatched PR deployment up by sha, so its age does not matter', () => {
    const { gh, calls } = ghWith({ 1: [dep(9, 30 * DAY)] })
    expect(gh.listDeploymentsForSha(SHA_C)).toHaveLength(1)
    expect(calls[0]).toBe(`repos/o/r/deployments?environment=Production&sha=${SHA_C}&per_page=20`)
  })

  it('reports a truncated listing in the summary and detail', async () => {
    const { gh } = fakeGh({ deps: [{ id: 1, sha: SHA_A, host: 'one.vercel.app', minAgo: 30 }], truncated: true })
    const r = await run({ gh, live: 'one.vercel.app' })
    expect(r.summary).toContain('truncated at 10 pages')
    expect(r.detail).toContain('10-page cap')
    expect(r.detail).toContain('48-hour window')
  })
})

describe('outputs', () => {
  it('formats the heredoc output and never lets the detail contain its own delimiter', () => {
    const text = formatOutputs({ outcome: 'failed', clear: false, summary: 'one\nline', detail: 'a\nEOF_X\nb' }, 'EOF_X')
    expect(text).toBe('outcome=failed\nclear=false\ninconclusive=false\nalert_open=true\nblind_open=false\nbackend_down_open=false\nprobe_misconfigured=false\nsummary=one line\ndetail<<EOF_X_\na\nEOF_X\nb\nEOF_X_\nbackend_down=false\nrate_limited=false\n')
    expect(formatOutputs({ outcome: 'build-failed', clear: false, rateLimited: true, summary: 's', detail: 'd' }, 'EOF_X')).toMatch(/\nbackend_down=false\nrate_limited=true\n$/)
    expect(formatOutputs(crashResult(new Error('x')), 'EOF_X')).toMatch(/\nrate_limited=false\n$/)
    expect(formatOutputs({ outcome: 'inconclusive', clear: false, inconclusive: true, summary: 's', detail: 'd' }, 'EOF_X')).toContain('clear=false\ninconclusive=true\nalert_open=true\nblind_open=false\nbackend_down_open=false\nprobe_misconfigured=false\nsummary=s')
    expect(formatOutputs({ outcome: 'passed', clear: true, alertOpen: false, summary: 's', detail: 'd' }, 'EOF_X')).toContain('clear=true\ninconclusive=false\nalert_open=false\nblind_open=false\nbackend_down_open=false\nprobe_misconfigured=false\nsummary=s')
    expect(formatOutputs({ outcome: 'passed', clear: true, probeMisconfigured: true, summary: 's', detail: 'd' }, 'EOF_X')).toContain('blind_open=false\nbackend_down_open=false\nprobe_misconfigured=true\nsummary=s')
  })

  it('writes GITHUB_OUTPUT and the step summary', () => {
    const dir = mkdtempSync(join(tmpdir(), 'prod-smoke-'))
    const out = join(dir, 'out'); const sum = join(dir, 'sum')
    writeFileSync(out, ''); writeFileSync(sum, '')
    const result = { outcome: 'passed', clear: true, summary: 's', detail: '**d**' }
    writeOutputs(result, { env: { GITHUB_OUTPUT: out, GITHUB_STEP_SUMMARY: sum } as unknown as NodeJS.ProcessEnv, uuid: (() => 'u') as never })
    expect(readFileSync(out, 'utf8')).toBe('outcome=passed\nclear=true\ninconclusive=false\nalert_open=true\nblind_open=false\nbackend_down_open=false\nprobe_misconfigured=false\nsummary=s\ndetail<<EOF_u\n**d**\nEOF_u\nbackend_down=false\nrate_limited=false\n')
    expect(readFileSync(sum, 'utf8')).toBe('**d**\n')
  })

  describe('alert_open (is there a prod-smoke-failed issue for the clear job to close?)', () => {
    const withAlerts = (count: number | Error) => {
      const f = fakeGh({ deps: [{ id: 1, sha: SHA_A, host: 'one.vercel.app', minAgo: 30 }] })
      const openAlertCount = vi.fn(async (_label: string) => { if (count instanceof Error) throw count; return count })
      return { ...f, gh: { ...f.gh, openAlertCount }, openAlertCount }
    }

    it('is false on a green run with no open alert issue, true when one is open', async () => {
      const none = withAlerts(0)
      expect(await run({ gh: none.gh, live: 'one.vercel.app' })).toMatchObject({ clear: true, alertOpen: false })
      expect(none.openAlertCount).toHaveBeenCalledWith('prod-smoke-failed')
      expect(await run({ gh: withAlerts(1).gh, live: 'one.vercel.app' })).toMatchObject({ clear: true, alertOpen: true })
    })

    it('fails toward running clear: true when the lookup throws or the client cannot ask', async () => {
      const err = vi.spyOn(console, 'error').mockImplementation(() => {})
      try {
        expect(await run({ gh: withAlerts(new Error('403')).gh, live: 'one.vercel.app' })).toMatchObject({ clear: true, alertOpen: true })
        expect(err.mock.calls[0][0]).toBe('[prod-smoke] open-alert lookup failed')
        const bare = fakeGh({ deps: [{ id: 1, sha: SHA_A, host: 'one.vercel.app', minAgo: 30 }] })
        expect(await run({ gh: bare.gh, live: 'one.vercel.app' })).toMatchObject({ clear: true, alertOpen: true })
      } finally {
        err.mockRestore()
      }
    })

    it('is only looked up on a clear run; a red or inconclusive run reports true', async () => {
      const red = withAlerts(0)
      expect(await run({ gh: red.gh, live: 'one.vercel.app', health: unhealthy })).toMatchObject({ clear: false, alertOpen: true })
      expect(red.openAlertCount).not.toHaveBeenCalled()
      const limited = withAlerts(0)
      expect(await run({ gh: limited.gh, live: null, identity: rateLimitedId, health: rateLimitedHealth })).toMatchObject({ inconclusive: true, alertOpen: true })
      expect(limited.openAlertCount).not.toHaveBeenCalled()
    })

    it('main() writes alert_open=false to GITHUB_OUTPUT', async () => {
      const dir = mkdtempSync(join(tmpdir(), 'prod-smoke-'))
      const out = join(dir, 'out')
      writeFileSync(out, '')
      const stdout = vi.spyOn(process.stdout, 'write').mockImplementation(() => true)
      try {
        const { gh } = withAlerts(0)
        const code = await main({
          env: { GITHUB_OUTPUT: out, GITHUB_REPOSITORY: 'o/r', GH_TOKEN: 't', EVENT_NAME: 'schedule' } as unknown as NodeJS.ProcessEnv,
          deps: { gh: gh as never, identity: async () => ({ sha: SHA_A, host: 'one.vercel.app' }), health: async () => healthy, sleep: async () => {}, now: () => NOW },
        })
        expect(code).toBe(0)
        expect(readFileSync(out, 'utf8')).toContain('clear=true\ninconclusive=false\nalert_open=false\n')
      } finally {
        stdout.mockRestore()
      }
    })
  })

  it('main() with no GitHub env writes a crashed outcome and exits non-zero without touching the network', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'prod-smoke-'))
    const out = join(dir, 'out')
    writeFileSync(out, '')
    const err = vi.spyOn(console, 'error').mockImplementation(() => {})
    const stdout = vi.spyOn(process.stdout, 'write').mockImplementation(() => true)
    const fetchSpy = vi.spyOn(globalThis, 'fetch')
    try {
      const code = await main({ env: { GITHUB_OUTPUT: out } as unknown as NodeJS.ProcessEnv, cwd: process.cwd(), deps: { sleep: async () => {} } })
      expect(code).toBe(1)
      expect(fetchSpy).not.toHaveBeenCalled()
      const text = readFileSync(out, 'utf8')
      expect(text).toContain('outcome=crashed')
      expect(text).toContain('clear=false')
      expect(text).toContain('GITHUB_REPOSITORY and GH_TOKEN are required')
      // the server-log rule: constant first argument
      expect(err.mock.calls[0][0]).toBe('[prod-smoke] reconcile crashed')
    } finally {
      err.mockRestore(); stdout.mockRestore(); fetchSpy.mockRestore()
    }
  })

  it('main() writes outputs when the reconciler throws mid-run', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'prod-smoke-'))
    const out = join(dir, 'out')
    writeFileSync(out, '')
    const err = vi.spyOn(console, 'error').mockImplementation(() => {})
    const stdout = vi.spyOn(process.stdout, 'write').mockImplementation(() => true)
    try {
      const gh = { listDeployments: async () => { throw new Error('API down') } }
      const code = await main({
        env: { GITHUB_OUTPUT: out, GITHUB_REPOSITORY: 'o/r', GH_TOKEN: 't', EVENT_NAME: 'schedule' } as unknown as NodeJS.ProcessEnv,
        deps: { gh: gh as never, identity: async () => null, health: async () => healthy, sleep: async () => {}, now: () => NOW },
      })
      expect(code).toBe(1)
      expect(readFileSync(out, 'utf8')).toContain('outcome=crashed')
      expect(readFileSync(out, 'utf8')).toContain('API down')
    } finally {
      err.mockRestore(); stdout.mockRestore()
    }
  })

  it('crashResult is red and never clear', () => {
    const r = crashResult(new Error('x\ny'))
    expect(r).toMatchObject({ outcome: 'crashed', clear: false, inconclusive: false })
    expect(formatOutputs(r, 'EOF_X')).toContain('alert_open=true')
    // a crash proves nothing about production: it must never close the blind-production issue
    expect(r).toMatchObject({ blindOpen: false })
    expect(formatOutputs(r, 'EOF_X')).toContain('blind_open=false')
    expect(formatOutputs(r, 'EOF_X')).toContain('probe_misconfigured=false')
    expect(r.summary).not.toContain('\n')
  })
})

describe('firewall bypass header, as the run reports it', () => {
  const sentHealth: Health = { ...healthy, bypassHeader: true }
  const fresh = () => fakeGh({ deps: [{ id: 1, sha: SHA_A, host: 'one.vercel.app', minAgo: 30 }] })

  it('says "sent" when smoke sent the header, and never prints the key', async () => {
    const r = await run({ gh: fresh().gh, live: 'one.vercel.app', health: sentHealth, env: { PIPELINE_SMOKE_BYPASS_KEY: 'super-secret-value' } })
    expect(r.detail).toContain('Firewall bypass header: sent')
    expect(r).toMatchObject({ bypassHeader: true })
    expect(JSON.stringify(r)).not.toContain('super-secret-value')
  })

  it('says "not sent (SMOKE_BYPASS_KEY not set)" when the key is empty or missing', async () => {
    for (const env of [{}, { PIPELINE_SMOKE_BYPASS_KEY: '' }, { PIPELINE_SMOKE_BYPASS_KEY: '  ' }] as Record<string, string>[]) {
      const r = await run({ gh: fresh().gh, live: 'one.vercel.app', env })
      expect(r.detail).toContain('Firewall bypass header: not sent (SMOKE_BYPASS_KEY not set)')
      expect(r).toMatchObject({ bypassHeader: false })
    }
  })

  it('a key that is set but not sent (unconfigured header or another origin) is named differently, still without the value', async () => {
    const r = await run({ gh: fresh().gh, live: 'one.vercel.app', env: { PIPELINE_SMOKE_BYPASS_KEY: 'super-secret-value' } })
    expect(r.detail).toContain('Firewall bypass header: not sent (smoke_bypass_header / smoke_bypass_origins in .claude/pipeline.yml do not cover this origin)')
    expect(r.detail).not.toContain('super-secret-value')
  })

  it('survives a 429 sample: the inconclusive detail still says whether the header went out, and hints when it did', async () => {
    const sent = await run({ gh: fresh().gh, live: null, identity: rateLimitedId, health: { ...rateLimitedHealth, bypassHeader: true }, env: { PIPELINE_SMOKE_BYPASS_KEY: 'k' } })
    expect(sent).toMatchObject({ outcome: 'inconclusive', bypassHeader: true })
    expect(sent.detail).toContain('Firewall bypass header: sent')
    expect(sent.detail).toContain('still answered HTTP 429 although the bypass header was sent')
    const unsent = await run({ gh: fresh().gh, live: null, identity: rateLimitedId, health: rateLimitedHealth })
    expect(unsent.detail).toContain('Firewall bypass header: not sent (SMOKE_BYPASS_KEY not set)')
    expect(unsent.detail).not.toContain('although the bypass header was sent')
  })
})

describe('blind_open (is there a prod-smoke-blind issue for the clear-blind job to close?)', () => {
  const withBlind = (count: number | Error) => {
    const f = fakeGh({ deps: [{ id: 1, sha: SHA_A, host: 'one.vercel.app', minAgo: 30 }] })
    const openLabelCount = vi.fn(async (_label: string) => { if (count instanceof Error) throw count; return count })
    return { ...f, gh: { ...f.gh, openLabelCount }, openLabelCount }
  }

  it('is looked up when production WAS checked: false with no issue open, true with one', async () => {
    const none = withBlind(0)
    expect(await run({ gh: none.gh, live: 'one.vercel.app' })).toMatchObject({ blindOpen: false })
    expect(none.openLabelCount).toHaveBeenCalledWith('prod-smoke-blind')
    expect(await run({ gh: withBlind(2).gh, live: 'one.vercel.app' })).toMatchObject({ blindOpen: true })
  })

  it('also when the check came back red (production was reached)', async () => {
    const w = withBlind(1)
    expect(await run({ gh: w.gh, live: 'one.vercel.app', health: unhealthy })).toMatchObject({ clear: false, blindOpen: true })
    expect(w.openLabelCount).toHaveBeenCalled()
  })

  it('fails toward clearing: true when the lookup throws or the client cannot ask', async () => {
    const err = vi.spyOn(console, 'error').mockImplementation(() => {})
    try {
      expect(await run({ gh: withBlind(new Error('403')).gh, live: 'one.vercel.app' })).toMatchObject({ blindOpen: true })
      expect(err.mock.calls[0][0]).toBe('[prod-smoke] open-blind-issue lookup failed')
      expect(await run({ gh: fakeGh({ deps: [{ id: 1, sha: SHA_A, host: 'one.vercel.app', minAgo: 30 }] }).gh, live: 'one.vercel.app' })).toMatchObject({ blindOpen: true })
    } finally {
      err.mockRestore()
    }
  })

  it('is false, with no lookup, when production could not be checked (a 429 never closes the blind issue)', async () => {
    const w = withBlind(1)
    expect(await run({ gh: w.gh, live: null, identity: rateLimitedId, health: rateLimitedHealth })).toMatchObject({ inconclusive: true, blindOpen: false })
    expect(w.openLabelCount).not.toHaveBeenCalled()
    // a build failure reported during a 429 is red, but production was still not checked
    const failed = fakeGh({ deps: [{ id: 1, sha: SHA_A, host: 'one.vercel.app', minAgo: 30, states: [{ id: 10, state: 'failure' }] }] })
    const w2 = { ...failed.gh, openLabelCount: vi.fn(async () => 1) }
    expect(await run({ gh: w2, live: null, identity: rateLimitedId, health: rateLimitedHealth })).toMatchObject({ outcome: 'build-failed', inconclusive: false, blindOpen: false })
    expect(w2.openLabelCount).not.toHaveBeenCalled()
  })

  it('main() writes blind_open to GITHUB_OUTPUT', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'prod-smoke-'))
    const out = join(dir, 'out')
    writeFileSync(out, '')
    const stdout = vi.spyOn(process.stdout, 'write').mockImplementation(() => true)
    try {
      const { gh } = withBlind(1)
      const code = await main({
        env: { GITHUB_OUTPUT: out, GITHUB_REPOSITORY: 'o/r', GH_TOKEN: 't', EVENT_NAME: 'schedule' } as unknown as NodeJS.ProcessEnv,
        deps: { gh: gh as never, identity: async () => ({ sha: SHA_A, host: 'one.vercel.app' }), health: async () => healthy, sleep: async () => {}, now: () => NOW },
      })
      expect(code).toBe(0)
      expect(readFileSync(out, 'utf8')).toContain('alert_open=true\nblind_open=true\n')
    } finally {
      stdout.mockRestore()
    }
  })

  it('createGh.compareCommits compares base...head and returns the status and the base commit date', () => {
    const exec = vi.fn((..._args: unknown[]) => '{"status":"ahead","base_commit":{"commit":{"committer":{"date":"2026-10-12T11:58:30Z"}}}}')
    const gh = createGh({ repo: 'o/r', env: {} as NodeJS.ProcessEnv, exec: exec as never })
    expect(gh.compareCommits(SHA_A, SHA_B)).toEqual({ status: 'ahead', baseCommitDate: '2026-10-12T11:58:30Z' })
    expect(exec.mock.calls[0][1]).toEqual(['api', `repos/o/r/compare/${SHA_A}...${SHA_B}`])
  })

  it('createGh.compareCommits tolerates a response without a base commit date', () => {
    const exec = vi.fn((..._args: unknown[]) => '{"status":"diverged"}')
    const gh = createGh({ repo: 'o/r', env: {} as NodeJS.ProcessEnv, exec: exec as never })
    expect(gh.compareCommits(SHA_A, SHA_B)).toEqual({ status: 'diverged', baseCommitDate: undefined })
  })

  it('createGh.openLabelCount asks for one open issue with the label', () => {
    const exec = vi.fn((..._args: unknown[]) => '[{"number":9}]')
    const gh = createGh({ repo: 'o/r', env: {} as NodeJS.ProcessEnv, exec: exec as never })
    expect(gh.openLabelCount('prod-smoke-blind')).toBe(1)
    expect(exec.mock.calls[0][1]).toEqual(['api', 'repos/o/r/issues?labels=prod-smoke-blind&state=open&per_page=1'])
  })
})

describe('spawnHealth', () => {
  it('runs the vendored smoke with the inherited environment and returns its bypassHeader flag', () => {
    const spawn = vi.fn((..._args: unknown[]) => ({ status: 0, stdout: JSON.stringify({ ok: true, bypassHeader: true, checks: [] }) }))
    expect(spawnHealth('https://x.test', { cwd: '/w', spawn: spawn as never })).toEqual({ healthy: true, checks: [], bypassHeader: true })
    const [, args, opts] = spawn.mock.calls[0] as unknown as [string, string[], Record<string, unknown>]
    expect(args).toEqual(['scripts/pipeline/smoke.mjs', '--base', 'https://x.test', '--production'])
    // no `env` option: the child inherits PIPELINE_SMOKE_BYPASS_KEY from the step; the key is never an argument
    expect(opts).not.toHaveProperty('env')
  })
})

describe('firewall bypass on the identity read (R1-B1)', () => {
  const ORIGIN = 'https://ewiapp.eaglewatch.ph'
  const KEY = 'sup3r-secret-key'
  const cfg = (over: Record<string, unknown> = {}) => ({ header: 'x-smoke-key', origins: [ORIGIN], value: KEY, ...over })
  const okFetch = () => vi.fn(async (..._a: unknown[]) => new Response(`<meta name="ewi-build" content="${SHA_A}:a.vercel.app">`, { status: 200 }))
  const sentHeaders = (fetchFn: ReturnType<typeof okFetch>) => (fetchFn.mock.calls[0][1] as RequestInit).headers as Record<string, string>

  it('is sent to the configured origin, next to the identity headers', async () => {
    const fetchFn = okFetch()
    const got = await readIdentity(ORIGIN, { fetch: fetchFn as unknown as typeof fetch, bypass: planBypass(cfg()) })
    expect(got).toMatchObject({ sha: SHA_A, host: 'a.vercel.app' })
    expect(sentHeaders(fetchFn)).toEqual({ 'user-agent': 'claude-pipeline-smoke/1', 'cache-control': 'no-cache', 'x-smoke-key': KEY })
    // still a cookie-less manual-redirect GET
    expect(fetchFn.mock.calls[0][1]).toMatchObject({ method: 'GET', redirect: 'manual' })
  })

  it('is not sent to another origin, a preview host, a different port/scheme, or loopback', async () => {
    for (const base of ['https://other.example', 'https://ewiapp-abc-team.vercel.app', 'https://ewiapp.eaglewatch.ph:8443', 'http://ewiapp.eaglewatch.ph', 'http://localhost:4000', 'http://127.0.0.1:3000']) {
      const fetchFn = okFetch()
      await readIdentity(base, { fetch: fetchFn as unknown as typeof fetch, bypass: planBypass(cfg({ origins: [ORIGIN, 'https://localhost:4000'] })) })
      expect(sentHeaders(fetchFn), base).not.toHaveProperty('x-smoke-key')
    }
    // loopback never gets it even when someone lists it
    const lo = okFetch()
    await readIdentity('https://localhost', { fetch: lo as unknown as typeof fetch, bypass: planBypass(cfg({ origins: ['https://localhost'] })) })
    expect(sentHeaders(lo)).not.toHaveProperty('x-smoke-key')
  })

  it('is not sent when the value is empty or missing, or no header is configured; no plan = no header', async () => {
    for (const bypass of [planBypass(cfg({ value: '' })), planBypass(cfg({ value: '   ' })), planBypass(cfg({ value: undefined })), planBypass(cfg({ header: null })), planBypass(undefined), undefined]) {
      const fetchFn = okFetch()
      await readIdentity(ORIGIN, { fetch: fetchFn as unknown as typeof fetch, ...(bypass ? { bypass } : {}) })
      expect(Object.keys(sentHeaders(fetchFn)).sort()).toEqual(['cache-control', 'user-agent'])
    }
  })

  it('trims the value, and validates like smoke.mjs without ever quoting it', () => {
    expect(planBypass(cfg({ value: `  ${KEY}\n` })).headersFor(new URL(ORIGIN))).toEqual({ 'x-smoke-key': KEY })
    for (const header of ['Authorization', 'cookie', 'x-UPPER', 'x-', 'x-' + 'a'.repeat(61)]) {
      expect(() => planBypass(cfg({ header }))).toThrow(/smoke_bypass_header must be a lowercase header name/)
    }
    const bad = 'has space secret'
    let message = ''
    try { planBypass(cfg({ value: bad })) } catch (e) { message = String((e as Error).message) }
    expect(message).toContain('PIPELINE_SMOKE_BYPASS_KEY must be printable ASCII')
    expect(message).not.toContain(bad)
    expect(message).not.toContain('secret')
  })

  it('never puts the value into the identity result, even when the server echoes it', async () => {
    const echo = vi.fn(async (..._a: unknown[]) => new Response('', { status: 429, headers: { 'x-vercel-mitigated': KEY, 'retry-after': KEY } }))
    const got = await readIdentity(ORIGIN, { fetch: echo as unknown as typeof fetch, bypass: planBypass(cfg()) })
    expect(JSON.stringify(got)).not.toContain('secret')
    const boom = async () => { throw new Error(`socket hang up ${KEY}`) }
    expect(await readIdentity(ORIGIN, { fetch: boom as unknown as typeof fetch, bypass: planBypass(cfg()) })).toBeNull()
  })

  it('main() builds the plan from config + PIPELINE_SMOKE_BYPASS_KEY and hands it to the default identity read; a bad value crashes without printing it', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'prod-smoke-'))
    const out = join(dir, 'out')
    writeFileSync(out, '')
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockImplementation((async (..._a: unknown[]) => new Response('', { status: 429 })) as never)
    const err = vi.spyOn(console, 'error').mockImplementation(() => {})
    const stdout = vi.spyOn(process.stdout, 'write').mockImplementation(() => true)
    try {
      const { gh } = fakeGh({ deps: [{ id: 1, sha: SHA_A, host: 'one.vercel.app', minAgo: 30 }] })
      const env = (key: string) => ({ GITHUB_OUTPUT: out, GITHUB_REPOSITORY: 'o/r', GH_TOKEN: 't', EVENT_NAME: 'schedule', PIPELINE_SMOKE_BYPASS_KEY: key }) as unknown as NodeJS.ProcessEnv
      // a good key: the real production.url from .claude/pipeline.yml is configured as a bypass origin, so the header goes out on /login
      await main({ env: env(KEY), deps: { gh: gh as never, health: async () => healthy, sleep: async () => {}, now: () => NOW } })
      const idCall = fetchSpy.mock.calls.find((c) => String(c[0]).endsWith('/login'))!
      expect(((idCall[1] as RequestInit).headers as Record<string, string>)['x-smoke-key']).toBe(KEY)
      expect(readFileSync(out, 'utf8')).not.toContain(KEY)
      // a malformed key is a loud, value-free crash
      writeFileSync(out, '')
      const code = await main({ env: env('bad key value'), deps: { gh: gh as never, health: async () => healthy, sleep: async () => {}, now: () => NOW } })
      expect(code).toBe(1)
      expect(readFileSync(out, 'utf8')).toContain('outcome=crashed')
      expect(readFileSync(out, 'utf8')).not.toContain('bad key value')
    } finally {
      fetchSpy.mockRestore(); err.mockRestore(); stdout.mockRestore()
    }
  })
})

describe('runReconcile: a merge-queue Preview deployment is not a Production candidate', () => {
  // Vercel builds a Preview of every gh-readonly-queue/main/pr-<n>-<sha> ref. Its deployment_status event carries that
  // deployment's id; the workflow filters on environment == Production, and the reconciler must not rely on that alone.
  const QUEUE_REF = `gh-readonly-queue/main/pr-12-${SHA_B}`
  it('buildCandidate drops a Preview deployment and a queue-ref deployment', () => {
    const st = (id: number) => ({ id, state: 'success', environment_url: 'https://q.vercel.app', created_at: iso(1), creator: { login: 'vercel[bot]' } })
    const base = { id: 7, sha: SHA_B, created_at: iso(2), creator: { login: 'vercel[bot]' } }
    expect(buildCandidate({ ...base, environment: 'Preview', ref: QUEUE_REF }, [st(1)])).toBeNull()
    expect(buildCandidate({ ...base, environment: 'Preview' }, [st(1)])).toBeNull()
    expect(buildCandidate({ ...base, ref: QUEUE_REF }, [st(1)])).toBeNull()
    expect(buildCandidate({ ...base, environment: 'Production', ref: 'main' }, [st(1)])).toMatchObject({ id: '7' })
  })

  it('a deployment_status event for the queue Preview posts nothing', async () => {
    const { gh, posted } = fakeGh({ deps: [{ id: 1, sha: SHA_A, host: 'one.vercel.app', minAgo: 30 }, { id: 2, sha: SHA_B, host: 'queue.vercel.app', minAgo: 5 }] })
    // GitHub's environment=Production listing never returns the Preview; only the by-id read (the event's deployment) can
    const listed = gh.listDeployments
    gh.listDeployments = async () => { const r = await listed(); return { ...r, deployments: r.deployments.filter((d: { id: number }) => d.id !== 2) } }
    const real = gh.getDeployment
    gh.getDeployment = async (id: number | string) => ({ ...(await real(id)), ...(String(id) === '2' ? { environment: 'Preview', ref: QUEUE_REF } : {}) })
    // time advances with every sleep, so a candidate wrongly treated as Production cannot spin the alias wait forever
    let t = NOW
    await runReconcile({
      env: { GITHUB_REPOSITORY: 'o/r', GH_TOKEN: 't', EVENT_NAME: 'deployment_status', EVENT_DEPLOYMENT_ID: '2', GITHUB_RUN_ID: '1' },
      production: { url: 'https://ewiapp.eaglewatch.ph' },
      gh,
      identity: async () => ({ sha: SHA_A, host: 'one.vercel.app' }),
      health: async () => healthy,
      sleep: async (ms: number) => { t += ms },
      now: () => t,
    })
    expect(posted.map((p) => parseResultMarkers(p.body)[0].sha)).not.toContain(SHA_B)
  })
})

describe('backend_down_open (is there a prod-smoke-backend-down issue for the clear-backend-down job to close? issues 2178 / 2180)', () => {
  const login = { path: '/login', status: 200, ok: true, reason: null, ms: 4 }
  const healthFail = { path: '/api/public/health', status: 503, ok: false, reason: 'status 503, expected 200', ms: 4 }
  const downHealth: Health = { healthy: false, checks: [login, healthFail] }
  const dbDown = async () => ({ status: 503, json: { ok: false, checks: { db: 'fail', auth: 'ok' } } })
  const withDown = (count: number | Error) => {
    const f = fakeGh({ deps: [{ id: 1, sha: SHA_A, host: 'one.vercel.app', minAgo: 30 }] })
    const openLabelCount = vi.fn(async (_label: string) => { if (count instanceof Error) throw count; return count })
    return { ...f, gh: { ...f.gh, openLabelCount }, openLabelCount }
  }
  // a run that production answered backend-down on (Supabase down on both samples)
  const goDown = (gh: ReturnType<typeof fakeGh>['gh'], over: Record<string, unknown> = {}) => runReconcile({
    env: { GITHUB_REPOSITORY: 'o/r', GH_TOKEN: 't', EVENT_NAME: 'schedule', GITHUB_RUN_ID: '42', GITHUB_SERVER_URL: 'https://github.com' },
    production: { url: 'https://ewiapp.eaglewatch.ph', rollback: { notes: 'Promote after a rollback.' } },
    gh,
    identity: async () => ({ sha: SHA_A, host: 'one.vercel.app' }),
    health: async () => downHealth,
    healthBody: dbDown,
    supabaseProbe: async (names: string[]) => ({ configured: true, down: names }),
    sleep: async () => {},
    now: () => NOW,
    ...over,
  } as Parameters<typeof runReconcile>[0])

  it('backend_down (issue 2202): the sample confirmed Supabase down, whatever the outcome; false on a crash and on a clean run', async () => {
    expect(formatOutputs({ outcome: 'build-failed', clear: false, backendDown: true, summary: 's', detail: 'd' }, 'EOF_X')).toMatch(/\nbackend_down=true\nrate_limited=false\n$/)
    expect(formatOutputs(crashResult(new Error('x')), 'EOF_X')).toMatch(/\nbackend_down=false\nrate_limited=false\n$/)
    const w = withDown(0)
    expect(await goDown(w.gh)).toMatchObject({ outcome: 'backend-down', backendDown: true })
    const f = fakeGh({ deps: [{ id: 1, sha: SHA_A, host: 'one.vercel.app', minAgo: 30, states: [{ id: 10, state: 'failure' }] }] })
    expect(await goDown(f.gh)).toMatchObject({ outcome: 'build-failed', backendDown: true })
    expect(await run({ gh: withDown(0).gh, live: 'one.vercel.app' })).toMatchObject({ backendDown: false })
  })

  it('the label and the output name', () => {
    expect(BACKEND_DOWN_LABEL).toBe('prod-smoke-backend-down')
    expect(formatOutputs({ outcome: 'passed', clear: true, backendDownOpen: true, summary: 's', detail: 'd' }, 'EOF_X')).toContain('blind_open=false\nbackend_down_open=true\nprobe_misconfigured=false\n')
    expect(formatOutputs({ outcome: 'passed', clear: true, summary: 's', detail: 'd' }, 'EOF_X')).toContain('backend_down_open=false')
  })

  it('is looked up when production WAS checked and was not backend-down: false with no issue open, true with one', async () => {
    const none = withDown(0)
    expect(await run({ gh: none.gh, live: 'one.vercel.app' })).toMatchObject({ backendDownOpen: false })
    expect(none.openLabelCount).toHaveBeenCalledWith('prod-smoke-backend-down')
    expect(await run({ gh: withDown(2).gh, live: 'one.vercel.app' })).toMatchObject({ backendDownOpen: true })
  })

  it('also when the check came back red (production was reached and did not report Supabase down)', async () => {
    const w = withDown(1)
    expect(await run({ gh: w.gh, live: 'one.vercel.app', health: unhealthy })).toMatchObject({ clear: false, backendDownOpen: true })
  })

  it('fails toward clearing: true when the lookup throws or the client cannot ask', async () => {
    const err = vi.spyOn(console, 'error').mockImplementation(() => {})
    try {
      expect(await run({ gh: withDown(new Error('403')).gh, live: 'one.vercel.app' })).toMatchObject({ backendDownOpen: true })
      expect(err.mock.calls.map((c) => c[0])).toContain('[prod-smoke] open-backend-down-issue lookup failed')
      expect(await run({ gh: fakeGh({ deps: [{ id: 1, sha: SHA_A, host: 'one.vercel.app', minAgo: 30 }] }).gh, live: 'one.vercel.app' })).toMatchObject({ backendDownOpen: true })
    } finally {
      err.mockRestore()
    }
  })

  it('is false, with no lookup, on a backend-down run: the outage going on must never close its own issue', async () => {
    const w = withDown(1)
    const r = await goDown(w.gh)
    expect(r).toMatchObject({ outcome: 'backend-down', backendDownOpen: false })
    expect(w.openLabelCount).not.toHaveBeenCalledWith('prod-smoke-backend-down')
  })

  it('R1-B1: is false, with no lookup, when Supabase is confirmed down but a failed build wins the outcome (a red outcome never closes the outage issue)', async () => {
    const f = fakeGh({ deps: [{ id: 1, sha: SHA_A, host: 'one.vercel.app', minAgo: 30, states: [{ id: 10, state: 'failure' }] }] })
    const openLabelCount = vi.fn(async (_label: string) => 1)
    const r = await goDown({ ...f.gh, openLabelCount } as unknown as ReturnType<typeof fakeGh>['gh'])
    expect(r.outcome).toBe('build-failed')
    expect(isRed(r.outcome)).toBe(true)
    expect(r.backendDownOpen).toBe(false)
    expect(openLabelCount).not.toHaveBeenCalledWith('prod-smoke-backend-down')
  })

  describe('issue 2207: a red run whose sample carries a backendNote (the health check claims Supabase down, the direct probe did not confirm all of it) never closes the outage issue', () => {
    const bothDown = async () => ({ status: 503, json: { ok: false, checks: { db: 'fail', auth: 'fail' } } })
    const noted = async (over: Record<string, unknown>) => {
      const w = withDown(1)
      const r = await goDown(w.gh, over)
      return { r, w }
    }
    it("kind 'unconfigured' (a probe secret re-saved with a bad value): outcome failed, no lookup, nothing to clear", async () => {
      const { r, w } = await noted({ supabaseProbe: async () => ({ configured: false }) })
      expect(r).toMatchObject({ outcome: 'failed', clear: false, backendDownOpen: false })
      expect(w.openLabelCount).not.toHaveBeenCalledWith('prod-smoke-backend-down')
    })
    it("kind 'supabase-up' with confirmed (db and auth claimed down, the probe confirms only auth): still no lookup", async () => {
      const { r, w } = await noted({ healthBody: bothDown, supabaseProbe: async (names: string[]) => ({ configured: true, down: names.filter((n) => n === 'auth') }) })
      expect(r).toMatchObject({ outcome: 'failed', clear: false, backendDownOpen: false })
      expect(w.openLabelCount).not.toHaveBeenCalledWith('prod-smoke-backend-down')
    })
    it("kind 'supabase-up' with nothing confirmed (the probe answers up): still no lookup", async () => {
      const { r, w } = await noted({ supabaseProbe: async () => ({ configured: true, down: [] }) })
      expect(r).toMatchObject({ outcome: 'failed', clear: false, backendDownOpen: false })
      expect(w.openLabelCount).not.toHaveBeenCalledWith('prod-smoke-backend-down')
    })
    it('a clean recovery (production checked, healthy, no backendDown, no note) still looks the issue up and clears it', async () => {
      const w = withDown(1)
      const r = await run({ gh: w.gh, live: 'one.vercel.app' })
      expect(r).toMatchObject({ outcome: 'passed', clear: true, backendDownOpen: true })
      expect(w.openLabelCount).toHaveBeenCalledWith('prod-smoke-backend-down')
    })
  })

  it('is false, with no lookup, when production could not be checked (a 429 never closes it)', async () => {
    const w = withDown(1)
    expect(await run({ gh: w.gh, live: null, identity: rateLimitedId, health: rateLimitedHealth })).toMatchObject({ inconclusive: true, backendDownOpen: false })
    expect(w.openLabelCount).not.toHaveBeenCalled()
  })

  it('crashResult never closes it, and main() writes backend_down_open to GITHUB_OUTPUT', async () => {
    const crash = crashResult(new Error('x'))
    expect(crash).toMatchObject({ backendDownOpen: false })
    expect(formatOutputs(crash, 'EOF_X')).toContain('backend_down_open=false')
    const dir = mkdtempSync(join(tmpdir(), 'prod-smoke-'))
    const out = join(dir, 'out')
    writeFileSync(out, '')
    const stdout = vi.spyOn(process.stdout, 'write').mockImplementation(() => true)
    try {
      const { gh } = withDown(1)
      const code = await main({
        env: { GITHUB_OUTPUT: out, GITHUB_REPOSITORY: 'o/r', GH_TOKEN: 't', EVENT_NAME: 'schedule' } as unknown as NodeJS.ProcessEnv,
        deps: { gh: gh as never, identity: async () => ({ sha: SHA_A, host: 'one.vercel.app' }), health: async () => healthy, sleep: async () => {}, now: () => NOW },
      })
      expect(code).toBe(0)
      expect(readFileSync(out, 'utf8')).toContain('blind_open=true\nbackend_down_open=true\n')
    } finally {
      stdout.mockRestore()
    }
  })
})
