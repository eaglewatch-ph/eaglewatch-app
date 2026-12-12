// scripts/lib/prod-walk.mjs — pure decisions + target data for scripts/smoke-prod-walk.mjs.
//
// The walk opens ~50 admin pages / detail panels on PRODUCTION in a phone-shaped browser and checks every
// <time datetime> the page renders. What it opens, what it flags and what fails the run live here, where they
// are unit-tested (scripts/__tests__/prod-walk.test.ts). The script itself is I/O only.
//
// Zero imports from the app on purpose: `scanTimes` is passed to page.evaluate, so it is serialised with
// toString() and must not close over anything in this module.

import { HYDRATION_RE, strayTokens, validateFlags } from './smoke-hydration.mjs'

// ── the <time> scanner (runs IN THE PAGE) ────────────────────────────────────
/**
 * Scan every `time[datetime]` of the document. SELF-CONTAINED: no reference to module scope (Playwright
 * serialises the function source), so helpers and constants are declared inside it.
 *
 * Flags, per element: a datetime attribute that is neither YYYY-MM-DD nor a parseable instant; empty text;
 * "Invalid Date" / "NaN" text; and a " at " join that is NOT the intended joiner of the `long` / `weekdayLong`
 * presets (lib/datetime/pht-datetime.ts PHT_DATETIME_PRESETS). Those two print
 * `<toLocaleDateString('en-PH', {year, month:'long', day[, weekday:'short']}, timeZone)> at <time half>`, so a
 * text containing " at " is allowed only when it splits into EXACTLY two halves on " at " and the left half
 * equals (narrow/no-break spaces turned into plain spaces) one of those date halves computed here from the
 * datetime attribute, for Asia/Manila or UTC. Safari's "Oct 4, 2026 at 8:05 PM" from one raw toLocaleString
 * call (medium-style date half) is still flagged — that is the hydration-418 bug class.
 *
 * @param {string} [sel]  selector whose match count is reported as `hits` (default: every time[datetime])
 * @returns {{ url: string, all: number, hits: number, titled: number, sample: string[], bad: string[] }}
 */
export function scanTimes(sel) {
  const ODD = /[  ]/g
  const plain = (s) => s.replace(ODD, ' ')
  const intendedDateHalves = (iso) => {
    const d = new Date(iso)
    if (Number.isNaN(d.getTime())) return []
    const halves = []
    for (const timeZone of ['Asia/Manila', 'UTC']) {
      for (const weekday of [undefined, 'short']) {
        const opts = { year: 'numeric', month: 'long', day: 'numeric', timeZone }
        if (weekday) opts.weekday = weekday
        halves.push(plain(d.toLocaleDateString('en-PH', opts)))
      }
    }
    return halves
  }
  const atJoinIsIntended = (text, iso) => {
    const parts = plain(text).split(' at ')
    return parts.length === 2 && parts[1].trim() !== '' && intendedDateHalves(iso).includes(parts[0].trim())
  }

  const all = [...document.querySelectorAll('time[datetime]')]
  const bad = []
  for (const t of all) {
    const iso = t.getAttribute('datetime')
    const text = t.textContent ?? ''
    if (!/^\d{4}-\d{2}-\d{2}$/.test(iso) && Number.isNaN(new Date(iso).getTime())) bad.push(`invalid datetime ${iso}`)
    if (/ at /.test(plain(text)) && !atJoinIsIntended(text, iso)) bad.push(`" at " join: ${text}`)
    if (!text.trim()) bad.push(`empty text for ${iso}`)
    if (/Invalid Date|NaN/.test(text)) bad.push(`bad text: ${text}`)
  }
  const hits = sel ? [...document.querySelectorAll(sel)] : all
  return {
    url: location.pathname + location.search.slice(0, 60),
    all: all.length,
    hits: hits.length,
    titled: all.filter((t) => t.hasAttribute('title')).length,
    sample: hits.slice(0, 2).map((t) => `${t.textContent} | ${t.getAttribute('datetime')}${t.title ? ` | ${t.title}` : ''}`),
    bad,
  }
}

// ── scenarios ────────────────────────────────────────────────────────────────
/** @typedef {{ name: string, browser: 'chromium' | 'webkit', device: string, tz: string, locale: string }} WalkScenario */
/** @type {WalkScenario[]} */
export const WALK_SCENARIOS = [
  { name: 'iphone13-webkit', browser: 'webkit', device: 'iPhone 13', tz: 'Asia/Manila', locale: 'en-PH' },
  { name: 'pixel7-chromium', browser: 'chromium', device: 'Pixel 7', tz: 'Asia/Manila', locale: 'en-PH' },
]

// ── safety data ──────────────────────────────────────────────────────────────
/**
 * Pages whose server render WRITES (documents / training bootstrap rows). The walk aborts any navigation or
 * request to them and reports it. `/dashboard/admin/training/compliance` is a different, read-only page.
 */
export const RENDER_WRITER_RE = /\/dashboard\/(documents|training)(\/|\?|$)/

/** Table-view preseeds: a phone defaults these lists to cards (no <time>); the converted dates are in the table view. */
export const DEEP_LOCAL_STORAGE = {
  ewApprovedUirView: 'table',
  'gm:view:out-guards': 'table',
  'queue-view:accessibility-address-fix': 'table',
}

// ── target data ──────────────────────────────────────────────────────────────
// `{key}` in a path is filled from the resolved ids. A target whose `needs` key has no id is NOT run: it is
// listed as unreached with the reason below, so the report says explicitly which sites were not exercised.
/** @type {Record<string, string>} */
export const ID_REASONS = {
  det: 'no prod data: no detachments row',
  requestDet: 'no prod data: no guard_requests row to take a detachment from',
  ciEmailed: 'no prod data: no live critical incident with a detachment',
  ciWithUirs: 'no prod data: no critical incident with a UIR filed in the 7 days before it',
  darBanner: 'no prod data: no critical incident whose detachment has an active post running on that weekday (the DAR day page writes an "empty pool" notification otherwise)',
  postDet: 'no prod data: no active permanent post',
  guardOnDuty: 'no prod data: no guard is on duty today (sound-off start, not yet ended)',
  saOnDuty: 'no prod data: no Security Assistant is on duty today (sound-off start, not yet ended)',
}

/**
 * A declarative act, run by runActs() after the page loads. Kinds:
 *  { click: { role, name, exact? } } | { click: { nameRe, role } } | { click: { css } }  — click the first match (false if none)
 *  { wait: ms }
 *  { fillDate: { css, value } }  — fill + blur a date input (`{plus7}` = today + 7d)
 *  { followHref: { css } }       — navigate to the first match's href
 * @typedef {Record<string, any>} Act
 */

/**
 * @typedef {{
 *   site: string, set: 'pages' | 'deep', path: string, pr: string,
 *   needs?: string[], click?: string, acts?: Act[], sel?: string,
 * }} WalkTarget
 */
const D = '/dashboard'
const SA = `${D}/reports/securityassistant`
const btn = (name, extra = {}) => ({ click: { role: 'button', name, ...extra } })
const btnRe = (nameRe) => ({ click: { role: 'button', nameRe } })
const css = (sel) => ({ click: { css: sel } })

/** Pages set (was .walk-prod-de.mjs): `site` is the path template. `click` opens the first table row. */
/** @type {WalkTarget[]} */
const PAGE_TARGETS = [
  // PR D
  { path: `${SA}/uir`, pr: 'D', click: 'tbody tr' },
  { path: `${SA}/uir/approved`, pr: 'D' },
  { path: `${D}/admin/deployment/guard-request`, pr: 'D', click: 'tbody tr' },
  { path: `${D}/supervisors-portal/movements-requests`, pr: 'D' },
  { path: `${SA}/critical-incident`, pr: 'D+E', click: 'tbody tr' },
  { path: `${D}/admin/notifications`, pr: 'D' },
  { path: `${D}/admin/deployment/guard-movement/tracker`, pr: 'D' },
  { path: `${D}/admin/clients/idof/post-proposals`, pr: 'D+E', click: 'tbody tr' },
  { path: `${D}/supervisors-portal/manhour-audits`, pr: 'D' },
  // PR E
  { path: D, pr: 'E' },
  { path: `${D}/admin`, pr: 'E' },
  { path: `${D}/admin/audit-log/dtr-confirmations/pending`, pr: 'E' },
  { path: `${D}/admin/clients/detachments/{det}/posts`, pr: 'E', click: 'tbody tr', needs: ['det'] },
  { path: `${D}/admin/clients/detachments/{det}/idofs/new`, pr: 'E', needs: ['det'] },
  { path: `${D}/admin/clients/detachments/maintenance/data-completeness`, pr: 'E', click: 'tbody tr' },
  { path: `${D}/admin/deployment/accessibility?tab=overdue`, pr: 'E', click: 'tbody tr' },
  { path: `${D}/admin/deployment/accessibility?tab=submissions`, pr: 'E', click: 'tbody tr' },
  { path: `${D}/admin/deployment/accessibility?tab=travel`, pr: 'E' },
  { path: `${D}/admin/deployment/expiring-files?tab=renewals`, pr: 'E' },
  { path: `${D}/admin/discipline-cases`, pr: 'E' },
  { path: `${D}/admin/materials/duty-detail-order`, pr: 'E' },
  { path: `${D}/admin/training/compliance`, pr: 'E' },
  { path: `${SA}/mcdonalds/stores`, pr: 'E' },
  { path: `${SA}/mcdonalds/stores/import`, pr: 'E' },
  { path: `${SA}/payroll/stats`, pr: 'E', click: 'tbody tr' },
  { path: `${D}/reports/guard`, pr: 'E' },
  { path: `${D}/supervisors-portal`, pr: 'E' },
].map((t) => ({ set: 'pages', site: t.path, ...t }))

/** Deep set (was .walk-prod-deep.mjs): detail panels / tabs reached by clicks; `sel` is the converted <time> site. */
/** @type {WalkTarget[]} */
const DEEP_TARGETS = [
  { site: 'UirViewSheet (D)', path: `${SA}/uir`, acts: [btn('View', { exact: true })], sel: '[role=dialog] time[datetime]' },
  { site: 'ApprovedUirDashboard table (D)', path: `${SA}/uir/approved`, sel: 'tbody time[datetime]' },
  { site: 'RequestsRecordsTable (D)', path: `${D}/supervisors-portal/movements-requests?det={requestDet}`, needs: ['requestDet'], sel: '[id^="req-card-"] time[datetime]' },
  { site: 'IncidentViewSheet (D)', path: `${SA}/critical-incident?view={ciEmailed}`, needs: ['ciEmailed'], sel: '[role=dialog] time[datetime]' },
  { site: 'CriticalIncidentBanner (D)', path: `${D}/admin/manhour/dar/{darBanner}`, needs: ['darBanner'], sel: 'time.ml-2[datetime]' },
  { site: 'AdminNotificationBell (D)', path: `${D}/admin/notifications`, acts: [btn('Notifications')], sel: '[role=dialog][aria-label="Notifications panel"] time[datetime]' },
  { site: 'TrackerSection table (D)', path: `${D}/admin/deployment/guard-movement/tracker`, sel: 'tr time[datetime]' },
  { site: 'proposal-queue cards (D)', path: `${D}/admin/clients/idof/post-proposals`, acts: [btnRe('^Approved')], sel: '[data-card-id] time[datetime]' },
  {
    site: 'ReviewPanel via card (E)', path: `${D}/admin/clients/idof/post-proposals`,
    acts: [btnRe('^Approved'), { wait: 1500 }, css('[data-card-id] [role="button"][aria-expanded]')], sel: '[role=region] time[datetime]',
  },
  { site: 'AuditsClient (D)', path: `${D}/supervisors-portal/manhour-audits`, sel: 'button[aria-expanded] time[datetime]' },
  {
    site: 'IdofMatchPreview (E)', path: `${D}/admin/clients/detachments/{postDet}/idofs/new`, needs: ['postDet'],
    acts: [{ fillDate: { css: 'input[name="start_date"]', value: '{plus7}' } }], sel: '[role=status] time[datetime]',
  },
  { site: 'address-fix table (E)', path: `${D}/admin/deployment/accessibility?tab=travel&view=addresses`, sel: 'td time[datetime]' },
  { site: 'DDO recent runs (E)', path: `${D}/admin/materials/duty-detail-order`, acts: [btnRe('^Recent runs')], sel: 'table time[datetime]' },
  { site: 'RetroLockPreviewPanel (E)', path: `${D}/admin/training/compliance`, acts: [btnRe('Preview who locks')], sel: 'li time[datetime]' },
  { site: 'McdoStoresClient (E)', path: `${SA}/mcdonalds/stores`, sel: 'a[href$="/stores/import"] time[datetime]' },
  { site: 'IdleGapsDialog (E)', path: `${SA}/payroll/stats`, acts: [css('button[title="Show idle gaps"]')], sel: '[role=dialog] time[datetime]' },
  { site: 'SaDetailView (E)', path: `${SA}/payroll/stats`, acts: [{ followHref: { css: 'a[href*="sa="]' } }], sel: 'section li time[datetime]' },
  { site: 'ActionInboxCard (E)', path: `${D}/admin`, acts: [css('button[aria-controls^="inbox-group-"][aria-expanded="false"]')], sel: 'ul[id^="inbox-group-"] li time[datetime]' },
  { site: 'UirsBeforeCard (E)', path: `${SA}/critical-incident/{ciWithUirs}`, needs: ['ciWithUirs'], sel: 'li a time[datetime]' },
  { site: 'SoundoffHero (E)', path: `${D}/reports/guard?as={guardOnDuty}`, needs: ['guardOnDuty'], sel: 'time[datetime]' },
  { site: 'DutyTodayCard (E)', path: `${SA}/mcdonalds/dashboard?as={saOnDuty}`, needs: ['saOnDuty'], sel: 'time[datetime]' },
].map((t) => ({ set: 'deep', pr: /\((\w\+?\w?)\)$/.exec(t.site)?.[1] ?? '', ...t }))

/** @type {WalkTarget[]} */
export const WALK_TARGETS = [...PAGE_TARGETS, ...DEEP_TARGETS]

// ── target selection ─────────────────────────────────────────────────────────
/** @param {string} template @param {Record<string, string | null | undefined>} vars @returns {string} */
export function fillPath(template, vars) {
  return template.replace(/\{(\w+)\}/g, (_, k) => {
    const v = vars[k]
    if (!v) throw new Error(`fillPath: no value for {${k}} in ${template}`)
    return v
  })
}

/** The id keys the chosen targets need (so only those are looked up). @param {WalkTarget[]} targets */
export function idsNeeded(targets) {
  return [...new Set(targets.flatMap((t) => t.needs ?? []))].sort()
}

/**
 * Split the chosen targets into those that can run and those that cannot (an id they need was not found).
 * A path that would hit a render-writer page is refused here too, whatever the data says.
 * @param {{ set?: 'pages' | 'deep' | 'all', only?: string[] | null, ids: Record<string, string | null | undefined> }} o
 * @returns {{ run: (WalkTarget & { url: string })[], unreached: { site: string, set: string, reason: string }[] }}
 */
export function selectTargets({ set = 'all', only = null, ids }) {
  const chosen = WALK_TARGETS.filter((t) => (set === 'all' || t.set === set) && (!only || only.includes(t.site)))
  const run = []
  const unreached = []
  for (const t of chosen) {
    const missing = (t.needs ?? []).find((k) => !ids[k])
    if (missing) { unreached.push({ site: t.site, set: t.set, reason: ID_REASONS[missing] ?? `no prod data: ${missing}` }); continue }
    const url = fillPath(t.path, ids)
    if (RENDER_WRITER_RE.test(url)) throw new Error(`target ${t.site} resolves to a render-writer page: ${url}`)
    run.push({ ...t, url })
  }
  return { run, unreached }
}

/**
 * Run a target's declarative acts on a Playwright page. Returns true when the last interaction found its
 * element, false when there was nothing to act on (reported as unreached, not failed).
 * @param {any} page @param {Act[]} acts @param {{ base: string, plus7: string }} ctx
 */
export async function runActs(page, acts, { base, plus7 }) {
  let found = true
  for (const a of acts) {
    if ('wait' in a) { await page.waitForTimeout(a.wait); continue }
    if ('click' in a) {
      const { role, name, nameRe, exact, css: sel } = a.click
      const loc = sel ? page.locator(sel) : page.getByRole(role, nameRe ? { name: new RegExp(nameRe) } : { name, exact })
      const first = loc.first()
      found = (await first.count()) > 0
      if (found) await first.click({ timeout: 6000 })
    } else if ('fillDate' in a) {
      const input = page.locator(a.fillDate.css)
      found = (await input.count()) > 0
      if (found) { await input.fill(a.fillDate.value.replace('{plus7}', plus7)); await input.blur() }
    } else if ('followHref' in a) {
      const href = await page.locator(a.followHref.css).first().getAttribute('href').catch(() => null)
      found = !!href
      if (href) await page.goto(new URL(href, base).href, { waitUntil: 'load', timeout: 90000 })
    } else throw new Error(`runActs: unknown act ${JSON.stringify(a)}`)
  }
  return found
}

// ── flags ────────────────────────────────────────────────────────────────────
export const WALK_USAGE = 'Usage: node scripts/smoke-prod-walk.mjs --base <url> --email <existing user email> [--set pages|deep|all] [--only <site,…>] [--scenarios iphone13-webkit,pixel7-chromium] [--out <dir>] [--headed]'
const BOOLEANS = ['headed']
const VALUED = ['base', 'email', 'set', 'only', 'scenarios', 'out']
export const SETS = ['pages', 'deep', 'all']

/**
 * Validate the parsed options (parseArgs output) + raw argv. Pure: every problem is returned, nothing is read
 * from env or the network. A non-empty `errors` means exit 2 before any env read or mint.
 * @param {Record<string, string>} args @param {string[]} argv
 * @returns {{ errors: string[], opts: null | { base: string, email: string, set: 'pages' | 'deep' | 'all', only: string[] | null, scenarios: WalkScenario[], out: string | null, headed: boolean } }}
 */
export function parseWalkArgs(args, argv) {
  const errors = []
  for (const k of Object.keys(args)) if (![...BOOLEANS, ...VALUED].includes(k)) errors.push(`unknown option --${k}`)
  errors.push(...validateFlags(args, { booleans: BOOLEANS, valued: VALUED, argv }))
  if (args.base === undefined) errors.push('--base <url> is required (there is no default)')
  else if (args.base !== 'true') {
    let u = null
    try { u = new URL(args.base) } catch { /* reported below */ }
    if (!u || !['http:', 'https:'].includes(u.protocol)) errors.push(`--base must be an http(s) URL (got "${args.base}")`)
  }
  if (args.email === undefined) errors.push('--email <existing user> is required')
  else if (args.email !== 'true' && !/^[^@\s]+@[^@\s]+$/.test(args.email)) errors.push(`--email is not an email address ("${args.email}")`)
  const set = args.set ?? 'all'
  if (args.set !== undefined && args.set !== 'true' && !SETS.includes(args.set)) errors.push(`--set must be one of ${SETS.join('|')} (got "${args.set}")`)

  let only = null
  if (args.only !== undefined && args.only !== 'true') {
    only = args.only.split(',').map((s) => s.trim()).filter(Boolean)
    const valid = WALK_TARGETS.filter((t) => set === 'all' || !SETS.includes(set) || t.set === set).map((t) => t.site)
    const unknown = only.filter((s) => !valid.includes(s))
    if (unknown.length) errors.push(`unknown --only site(s) for --set ${set}: ${unknown.map((s) => `"${s}"`).join(', ')} — site names are exact; see WALK_TARGETS in scripts/lib/prod-walk.mjs`)
    else if (!only.length) errors.push('--only selected no sites')
  }

  let scenarios = WALK_SCENARIOS.slice()
  if (args.scenarios !== undefined && args.scenarios !== 'true') {
    const names = args.scenarios.split(',').map((s) => s.trim()).filter(Boolean)
    const unknown = names.filter((n) => !WALK_SCENARIOS.some((s) => s.name === n))
    if (unknown.length) errors.push(`unknown --scenarios: ${unknown.join(', ')} (valid: ${WALK_SCENARIOS.map((s) => s.name).join(', ')})`)
    else if (!names.length) errors.push('--scenarios selected nothing')
    scenarios = WALK_SCENARIOS.filter((s) => names.includes(s.name))
  }
  if (errors.length) return { errors, opts: null }
  return {
    errors,
    opts: { base: args.base.replace(/\/+$/, ''), email: args.email, set: /** @type {any} */ (set), only, scenarios, out: args.out && args.out !== 'true' ? args.out : null, headed: args.headed === 'true' },
  }
}
export { strayTokens }

// ── judging ──────────────────────────────────────────────────────────────────
/** 2xx and 304 are fine; anything else (incl. no response) is a failure. @param {number | null | undefined} status */
export const statusOk = (status) => typeof status === 'number' && ((status >= 200 && status < 300) || status === 304)

/** A final path that is the sign-in page: the session was not accepted. @param {string | null | undefined} pathname */
export const isSignInPath = (pathname) => /^\/(login|auth|pending)(\/|$)/.test(pathname ?? '')

/**
 * One visit -> failures (fail the run) and an unreached note (reported, never fails).
 * `visit`: { set, status, navError, finalPath, hydration[], bad[], openedBad[], hits, acted, errors[] }
 * @returns {{ fails: string[], unreached: string | null }}
 */
export function judgeVisit(visit) {
  const fails = []
  if (visit.navError) fails.push(`navigation: ${visit.navError}`)
  else if (!statusOk(visit.status)) fails.push(`status ${visit.status}`)
  if (isSignInPath(visit.finalPath)) fails.push(`landed on ${visit.finalPath} (session not accepted)`)
  for (const h of visit.hydration ?? []) if (HYDRATION_RE.test(h)) fails.push(`hydration: ${h}`)
  for (const b of visit.bad ?? []) fails.push(`<time> ${b}`)
  for (const b of visit.openedBad ?? []) fails.push(`<time> (opened) ${b}`)
  let unreached = null
  if (!fails.length && visit.set === 'deep') {
    if (visit.acted === false) unreached = 'nothing to act on (no matching element)'
    else if (typeof visit.acted === 'string') unreached = visit.acted
    else if (!visit.hits) unreached = 'selector never appeared'
  }
  return { fails, unreached }
}

/**
 * Exit code of the whole run: 1 on any failed visit, failed sign-in, unrevoked session, or fatal error; else 0.
 * Unreached targets never fail it.
 * @param {{ signIn: string | null, fatal?: string | null, sessions: { failed: string[] }, results: { fails: string[] }[], renderWriterBlocked?: number }} report
 */
export function exitCodeFor(report) {
  if (report.signIn !== 'ok' || report.fatal) return 1
  if (report.sessions.failed.length) return 1
  return report.results.some((r) => r.fails.length) ? 1 : 0
}

/** `reason (action)` -> count, as the originals printed. @param {{ reason: string, action?: string }[]} blocked */
export function tallyBlocked(blocked) {
  /** @type {Record<string, number>} */
  const out = {}
  for (const b of blocked) { const k = `${b.reason}${b.action ? ` (${b.action})` : ''}`; out[k] = (out[k] ?? 0) + 1 }
  return out
}

/** The compact per-target summary line (same fields the two throwaway scripts printed + a verdict). */
export function summaryLine(r) {
  const verdict = r.fails.length ? ` FAIL(${r.fails.length})` : r.unreached ? ` UNREACHED(${r.unreached})` : ' ok'
  const sample = r.sample?.[0] ? ` :: ${r.sample[0]}` : ''
  if (r.set === 'pages') {
    return `${r.scenario} ${r.site} [${r.pr}] ${r.status ?? r.navError} → ${r.url ?? '-'} times ${r.all ?? '-'} titled ${r.titled ?? '-'}${r.opened ? ` | opened times ${r.opened.all} bad ${r.opened.bad.length}` : ''} bad ${r.bad?.length ?? '-'} hyd ${r.hydration.length} err ${r.errors?.length ?? 0}${sample}${verdict}`
  }
  return `${r.scenario} | ${r.site} :: ${r.status ?? r.navError}${r.acted !== null && r.acted !== undefined ? ` acted=${r.acted}` : ''} HITS ${r.hits ?? '-'} all ${r.all ?? '-'} bad ${r.bad?.length ?? '-'} hyd ${r.hydration.length}${sample}${verdict}`
}

// ── id resolution (SELECTs only, before the mint) ───────────────────────────
// supabase-js RESOLVES a failed read with { error } — it never throws — so every read goes through must():
// without it an outage reads as an empty table and every target that needs the id is reported as "no prod data".
const must = (res, what) => {
  if (res.error) throw new Error(`${what}: ${res.error.message}`)
  return res
}
const WEEKDAYS = ['sunday', 'monday', 'tuesday', 'wednesday', 'thursday', 'friday', 'saturday']
const phtDayOf = (iso) => new Date(Date.parse(iso) + 8 * 3600e3).toISOString().slice(0, 10)

/**
 * One resolver per ID_REASONS key; each returns the id (or "det/day" for darBanner), null when prod has no such
 * data, and REJECTS when a read fails. `today` is the PHT calendar day of the run.
 * @param {any} admin service-role client @param {{ today: string }} o
 * @returns {Record<keyof typeof ID_REASONS, () => Promise<string | null>>}
 */
export function makeResolvers(admin, { today }) {
  const startUtc = new Date(Date.parse(`${today}T00:00:00Z`) - 8 * 3600e3).toISOString()
  const onDuty = async (table, col) => {
    const { data } = must(await admin.from(table).select(`${col},type,submitted_at`).gte('submitted_at', startUtc).is('deleted_at', null).order('submitted_at').limit(1000), table)
    const last = new Map()
    for (const r of data ?? []) last.set(r[col], r.type)
    return [...last].find(([, t]) => t === 'start')?.[0] ?? null
  }
  // Mirrors lib/dar/build-roster.ts activePosts: is_active AND days_active includes the visited weekday.
  const runsOn = async (det, day) => {
    const dow = WEEKDAYS[new Date(`${day}T12:00:00+08:00`).getUTCDay()]
    const { data } = must(await admin.from('detachment_posts').select('days_active').eq('detachment_id', det).eq('is_active', true), 'detachment_posts')
    return (data ?? []).some((p) => (p.days_active ?? []).includes(dow))
  }
  let incidents // shared by ciEmailed / ciWithUirs / darBanner
  const getIncidents = async () => (incidents ??= must(await admin.from('sa_critical_incidents').select('id,incident_date,detachment_id,last_emailed_at').is('deleted_at', null).not('detachment_id', 'is', null).order('incident_date', { ascending: false }).limit(40), 'sa_critical_incidents').data ?? [])
  return {
    det: async () => must(await admin.from('detachments').select('id').limit(1), 'detachments').data?.[0]?.id ?? null,
    requestDet: async () => must(await admin.from('guard_requests').select('detachment_id').order('filed_at', { ascending: false }).limit(1), 'guard_requests').data?.[0]?.detachment_id ?? null,
    postDet: async () => must(await admin.from('detachment_posts').select('detachment_id').eq('is_active', true).eq('post_type', 'permanent').limit(1), 'detachment_posts').data?.[0]?.detachment_id ?? null,
    guardOnDuty: () => onDuty('guard_soundoffs', 'guard_id'),
    saOnDuty: () => onDuty('sa_soundoffs', 'sa_id'),
    ciEmailed: async () => { const cis = await getIncidents(); return cis.find((r) => r.last_emailed_at)?.id ?? cis[0]?.id ?? null },
    ciWithUirs: async () => {
      for (const r of await getIncidents()) {
        const from = new Date(Date.parse(r.incident_date) - 7 * 864e5).toISOString()
        const { count } = must(await admin.from('guard_uirs').select('id', { count: 'exact', head: true }).eq('detachment_id', r.detachment_id).is('deleted_at', null).gte('incident_date', from).lte('incident_date', r.incident_date), 'guard_uirs')
        if (count > 0) return r.id
      }
      return null
    },
    // The DAR day page WRITES an "empty pool" notification (server-side, at render — the browser blocker cannot stop it)
    // when no active post runs on that weekday -> only a detachment with a post that runs on the visited day.
    darBanner: async () => {
      for (const r of await getIncidents()) {
        const day = phtDayOf(r.incident_date)
        if (await runsOn(r.detachment_id, day)) return `${r.detachment_id}/${day}`
      }
      return null
    },
  }
}

/**
 * The session part of a walk: mint once, visit every scenario x set in its own browser context, and — whatever
 * throws — revoke and close the pool. Only the shape lives here (so it is testable with stubs); the I/O is injected.
 * Records report.signIn ('ok' | 'FAILED: …') and report.fatal (first line of an unexpected error).
 * @param {{ scenarios: { name: string }[], plan: { run: { set: string }[] }, report: Record<string, any>,
 *   mintCookies: () => Promise<any>, openContext: (sc: any, set: string, cookies: any) => Promise<{ close: () => Promise<void> }>,
 *   visit: (ctx: any, sc: any, t: any) => Promise<void>, revoke: () => Promise<unknown>, closePool: () => Promise<unknown> }} d
 */
export async function runWalkSessions({ scenarios, plan, report, mintCookies, openContext, visit, revoke, closePool }) {
  try {
    let cookies = null
    try {
      cookies = await mintCookies()
      report.signIn = 'ok'
    } catch (e) { report.signIn = `FAILED: ${String(e?.message ?? e).split('\n')[0]}` }
    if (report.signIn === 'ok') {
      for (const sc of scenarios) {
        for (const setName of ['pages', 'deep']) {
          const targets = plan.run.filter((t) => t.set === setName)
          if (!targets.length) continue
          const ctx = await openContext(sc, setName, cookies)
          try { for (const t of targets) await visit(ctx, sc, t) } finally { await ctx.close().catch(() => {}) }
        }
      }
    }
  } catch (e) {
    report.fatal = String(e?.message ?? e).split('\n')[0]
    console.error(`walk aborted: ${e?.stack ?? e}`)
  } finally {
    await revoke()
    await Promise.resolve().then(closePool).catch(() => {})
  }
}

/** Hard ceiling on one walk: past it the run bails through the same SIGTERM path (revoke, report, exit). */
export const WALK_DEADLINE_MS = 60 * 60_000
