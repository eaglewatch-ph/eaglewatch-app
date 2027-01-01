import { describe, it, expect, vi, beforeAll, beforeEach } from 'vitest'
import { readdirSync, existsSync, readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { join } from 'node:path'

// WHICH auth each cron route reaches — asserted per route, and asserted to be
// exhaustive over the routes that exist on disk.
//
// The gap this closes. A cron route is an UNAUTHENTICATED public URL until
// something checks the bearer token: `assertCronAuth` (lib/cron/auth.ts,
// timing-safe compare against CRON_SECRET). Today all 54 reach it — 49 through
// the `withCronHealth` wrapper, 5 by calling it directly — but nothing asserted
// that, and nothing would notice the 55th landing without it. The failure is
// silent and total: the route answers 200 to anyone on the internet and fires
// whatever it fires (mass emails, sweeps that mutate rows, a purge).
//
// This is the `app/api/export/__tests__/route-gate-matrix.test.ts` pattern
// copied to the other tree with the same decay. That file's readdirSync
// assertion immediately found FOUR export routes a hand-counted inventory had
// never included — the point of the ratchet is that the list stops being
// something anybody has to remember.
//
// Mocking `assertCronAuth` rather than each route's own gate is what makes one
// mock cover both families: `withCronHealth` calls it on line 42 before it does
// anything else, so a refusal short-circuits before the handler body — no
// per-route stubbing of supabase, resend or the PDF renderer is needed.

const { assertCronAuth } = vi.hoisted(() => ({ assertCronAuth: vi.fn() }))
vi.mock('@/lib/cron/auth', () => ({ assertCronAuth }))
// `withCronHealth` returns 503 before running the handler when no service-role
// client is configured. That is what keeps the POSITIVE control cheap: an
// admitted caller gets past the gate and stops immediately, instead of 49
// handler bodies trying to reach Postgres.
vi.mock('@/lib/supabase/admin', () => ({ hasAdminClient: () => false, createAdminClient: () => { throw new Error('not configured') } }))

type Family = 'wrapped' | 'direct'
interface RouteSpec { family: Family; load: () => Promise<{ GET: (r: Request) => Promise<Response> }> }

/**
 * Static importers rather than a computed `import(`../${dir}/route`)`: these
 * resolve at build time, so a RENAMED route fails loudly here. The
 * exhaustiveness test at the bottom is what keeps the list honest when a route
 * is ADDED.
 *
 *   wrapped — the route is built with withCronHealth / defineHeartbeatCron /
 *             definePgCron, which calls assertCronAuth for it.
 *   direct  — the route calls assertCronAuth itself as its first statement.
 *
 * The family is pinned, not merely counted: a route quietly moving from the
 * wrapper to a hand-rolled check is exactly how the check gets dropped.
 */
const ROUTES: Record<string, RouteSpec> = {
  'accessibility-nudge':             { family: 'wrapped', load: () => import('../accessibility-nudge/route') },
  'ao-training-gap-digest':          { family: 'wrapped', load: () => import('../ao-training-gap-digest/route') },
  'arrival-soundoff-sweep':          { family: 'wrapped', load: () => import('../arrival-soundoff-sweep/route') },
  'augmentation-autocomplete':       { family: 'wrapped', load: () => import('../augmentation-autocomplete/route') },
  'awol-batch-reminder':             { family: 'wrapped', load: () => import('../awol-batch-reminder/route') },
  'awol-detection-sweep':            { family: 'wrapped', load: () => import('../awol-detection-sweep/route') },
  'awol-unverified-sweep':           { family: 'wrapped', load: () => import('../awol-unverified-sweep/route') },
  'ai-grammar-batch-collect':        { family: 'wrapped', load: () => import('../ai-grammar-batch-collect/route') },
  'ai-grammar-batch-submit':         { family: 'wrapped', load: () => import('../ai-grammar-batch-submit/route') },
  'ci-ops-digest':                   { family: 'wrapped', load: () => import('../ci-ops-digest/route') },
  'cleanup-orphan-storage':          { family: 'wrapped', load: () => import('../cleanup-orphan-storage/route') },
  'convert-media-links':             { family: 'wrapped', load: () => import('../convert-media-links/route') },
  'coverage-health-refresh':         { family: 'wrapped', load: () => import('../coverage-health-refresh/route') },
  'cron-health':                     { family: 'direct',  load: () => import('../cron-health/route') },
  'cron-health-digest':              { family: 'wrapped', load: () => import('../cron-health-digest/route') },
  'deployment-stats-weekly-digest': { family: 'wrapped', load: () => import('../deployment-stats-weekly-digest/route') },
  'data-completeness-digest':        { family: 'wrapped', load: () => import('../data-completeness-digest/route') },
  'ddo-automation':                  { family: 'direct',  load: () => import('../ddo-automation/route') },
  'deployment-stats-daily':          { family: 'wrapped', load: () => import('../deployment-stats-daily/route') },
  'discipline-stalled-nudge':        { family: 'wrapped', load: () => import('../discipline-stalled-nudge/route') },
  'discipline-notice-sweep':         { family: 'wrapped', load: () => import('../discipline-notice-sweep/route') },
  'dmc-signed-overdue':              { family: 'wrapped', load: () => import('../dmc-signed-overdue/route') },
  'seven-day-deliver':               { family: 'wrapped', load: () => import('../seven-day-deliver/route') },
  'dmc-drift-sweep':                 { family: 'wrapped', load: () => import('../dmc-drift-sweep/route') },
  'dar-not-filed-digest':            { family: 'wrapped', load: () => import('../dar-not-filed-digest/route') },
  'supervisor-daily-summary':            { family: 'wrapped', load: () => import('../supervisor-daily-summary/route') },
  'detachment-auto-close':           { family: 'wrapped', load: () => import('../detachment-auto-close/route') },
  'payroll-period-auto-close':       { family: 'wrapped', load: () => import('../payroll-period-auto-close/route') },
  'db-rollback-ratio':               { family: 'wrapped', load: () => import('../db-rollback-ratio/route') },
  'doc201-backlog-digest':           { family: 'wrapped', load: () => import('../doc201-backlog-digest/route') },
  'beyond-12-initial-overdue':       { family: 'wrapped', load: () => import('../beyond-12-initial-overdue/route') },
  'doc201-import-reminder':          { family: 'wrapped', load: () => import('../doc201-import-reminder/route') },
  'doc201-promise-sweep':            { family: 'wrapped', load: () => import('../doc201-promise-sweep/route') },
  'doc201-unfinished-import':        { family: 'wrapped', load: () => import('../doc201-unfinished-import/route') },
  'email-delivery-purge':            { family: 'wrapped', load: () => import('../email-delivery-purge/route') },
  'email-retry':                     { family: 'wrapped', load: () => import('../email-retry/route') },
  'experience-drain-recalibrate':    { family: 'wrapped', load: () => import('../experience-drain-recalibrate/route') },
  'experience-drain-watch':          { family: 'wrapped', load: () => import('../experience-drain-watch/route') },
  'experience-milestone-nudge':      { family: 'wrapped', load: () => import('../experience-milestone-nudge/route') },
  'expiring-documents-sweep':        { family: 'wrapped', load: () => import('../expiring-documents-sweep/route') },
  'guard-fatigue-alert':             { family: 'wrapped', load: () => import('../guard-fatigue-alert/route') },
  'guard-fatigue-digest':            { family: 'wrapped', load: () => import('../guard-fatigue-digest/route') },
  'guard-requests-materialize':      { family: 'wrapped', load: () => import('../guard-requests-materialize/route') },
  'idof-accounting-waiting':        { family: 'wrapped', load: () => import('../idof-accounting-waiting/route') },
  'idof-paper-trail-nudge':          { family: 'wrapped', load: () => import('../idof-paper-trail-nudge/route') },
  'manhour-drift-digest':            { family: 'wrapped', load: () => import('../manhour-drift-digest/route') },
  'manhour-period-snapshot':         { family: 'wrapped', load: () => import('../manhour-period-snapshot/route') },
  'master-sheet-check':              { family: 'wrapped', load: () => import('../master-sheet-check/route') },
  'mcdo-form-send':                  { family: 'wrapped', load: () => import('../mcdo-form-send/route') },
  'mcdo-import-reminder':            { family: 'direct',  load: () => import('../mcdo-import-reminder/route') },
  'mcdo-shift-snapshot':             { family: 'wrapped', load: () => import('../mcdo-shift-snapshot/route') },
  'medical-docs-digest':             { family: 'wrapped', load: () => import('../medical-docs-digest/route') },
  'onduty-guard-code-digest':        { family: 'wrapped', load: () => import('../onduty-guard-code-digest/route') },
  'post-inspections-automation':     { family: 'wrapped', load: () => import('../post-inspections-automation/route') },
  'process-notification-emails':     { family: 'wrapped', load: () => import('../process-notification-emails/route') },
  'renewal-scan-sweep':              { family: 'wrapped', load: () => import('../renewal-scan-sweep/route') },
  'sa-open-duty-nudge':              { family: 'wrapped', load: () => import('../sa-open-duty-nudge/route') },
  'sa-payroll-period-digest':        { family: 'wrapped', load: () => import('../sa-payroll-period-digest/route') },
  'sa-payroll-unsubmitted-digest':   { family: 'wrapped', load: () => import('../sa-payroll-unsubmitted-digest/route') },
  'selfie-retention':                { family: 'wrapped', load: () => import('../selfie-retention/route') },
  'share-token-purge':               { family: 'wrapped', load: () => import('../share-token-purge/route') },
  'slot-link-rematch-digest':        { family: 'wrapped', load: () => import('../slot-link-rematch-digest/route') },
  'soundoff-dtr-divergence':         { family: 'direct',  load: () => import('../soundoff-dtr-divergence/route') },
  'stale-geocode-retry':             { family: 'wrapped', load: () => import('../stale-geocode-retry/route') },
  'training-recert-snapshot':        { family: 'direct',  load: () => import('../training-recert-snapshot/route') },
  'training-recert-sweep':           { family: 'wrapped', load: () => import('../training-recert-sweep/route') },
  'training-retro-sweep':            { family: 'wrapped', load: () => import('../training-retro-sweep/route') },
  'training-stuck-sweep':            { family: 'wrapped', load: () => import('../training-stuck-sweep/route') },
  'travel-flagged-digest':           { family: 'wrapped', load: () => import('../travel-flagged-digest/route') },
  'travel-grades-daily':             { family: 'wrapped', load: () => import('../travel-grades-daily/route') },
  'unmanned-materialize':            { family: 'wrapped', load: () => import('../unmanned-materialize/route') },
  'website-leads-digest':            { family: 'wrapped', load: () => import('../website-leads-digest/route') },
  'website-leads-dispatch':          { family: 'wrapped', load: () => import('../website-leads-dispatch/route') },
  'website-survey-reminders':        { family: 'wrapped', load: () => import('../website-survey-reminders/route') },}

const UNAUTHORIZED = () => new Response('Unauthorized', { status: 401 })
const req = (dir: string) => new Request(`http://localhost/api/cron/${dir}`)

// Import every route ONCE, up front, outside any test's 5s budget. Each route
// pulls a different module graph (PDF renderers, mailers, the supabase layer),
// and the first `await spec.load()` in a test paid that transform inside the
// test: measured 2026-10-07, 6.4s of the file's 8.4s is transform, spread
// over the 54 first-loads (up to ~1s for a single case in a full-suite run,
// and >5s under a loaded machine). A timed-out test did worse than fail — its
// body kept running into the NEXT test's `vi.clearAllMocks()`, so the
// call-count assertion of an innocent neighbour failed too. The module cache
// makes every `spec.load()` below an instant lookup; the hook timeout is
// generous for the same reason SCAN_TIMEOUT_MS is in rate-limit-enforcement.
beforeAll(async () => {
  await Promise.all(Object.values(ROUTES).map((spec) => spec.load()))
}, 120_000)

beforeEach(() => vi.clearAllMocks())

describe('every cron route refuses a caller without the cron secret', () => {
  for (const [dir, spec] of Object.entries(ROUTES)) {
    it(`${dir} (${spec.family}) answers 401 when assertCronAuth refuses`, async () => {
      assertCronAuth.mockReturnValue(UNAUTHORIZED())

      const { GET } = await spec.load()
      const res = await GET(req(dir))

      expect(assertCronAuth).toHaveBeenCalledTimes(1)
      expect(res.status).toBe(401)
    })

    it(`${dir} consults the gate BEFORE doing any work`, async () => {
      // Positive control. Without it the assertion above is equally satisfied
      // by a route that answers 401 to everybody, or by one that never calls
      // the gate at all and 401s for an unrelated reason.
      assertCronAuth.mockReturnValue(null)

      const { GET } = await spec.load()
      // A `direct` route runs its whole body once admitted and may throw on the
      // stubbed-out client — what must not happen is the refusal.
      const res = await GET(req(dir)).catch((e: unknown) => e)

      expect(assertCronAuth).toHaveBeenCalledTimes(1)
      expect(res instanceof Response && res.status === 401).toBe(false)
    })
  }

  it('the pinned family matches how each route actually reaches the gate', () => {
    // Without this the family label is decorative — it names the test and
    // nothing more, so a route moving off withCronHealth onto a hand-rolled
    // check (the way the check gets dropped) would keep a green, and wrongly
    // reassuring, row. A 'direct' route calls assertCronAuth in its own source;
    // a 'wrapped' one must NOT, because the wrapper calls it for them.
    const cronDir = fileURLToPath(new URL('..', import.meta.url))
    const actual: Record<string, Family> = {}
    for (const [dir] of Object.entries(ROUTES)) {
      const src = readFileSync(join(cronDir, dir, 'route.ts'), 'utf8')
      // Comments blanked first, and a CALL required: cleanup-orphan-storage
      // only NAMES assertCronAuth in a comment explaining that withCronHealth
      // calls it, and a bare /assertCronAuth/ read that as a direct check.
      const code = src.replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '')
      actual[dir] = /assertCronAuth\s*\(/.test(code) ? 'direct' : 'wrapped'
    }
    const pinned = Object.fromEntries(Object.entries(ROUTES).map(([d, s]) => [d, s.family]))
    expect(actual).toEqual(pinned)
  })

  it('covers every route under app/api/cron — a new one fails until it is listed', () => {
    // The ratchet. Without it the map above only describes the crons somebody
    // remembered, and the fifty-fourth ships with whatever auth it was
    // copy-pasted with, unasserted.
    const cronDir = fileURLToPath(new URL('..', import.meta.url))
    const onDisk = readdirSync(cronDir, { withFileTypes: true })
      .filter((d) => d.isDirectory() && d.name !== '__tests__')
      .filter((d) => existsSync(join(cronDir, d.name, 'route.ts')))
      .map((d) => d.name)
      .sort()

    expect(onDisk).toEqual(Object.keys(ROUTES).sort())
  })
})
