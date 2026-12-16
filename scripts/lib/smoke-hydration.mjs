// scripts/lib/smoke-hydration.mjs — pure decisions for scripts/smoke-hydration-skew.mjs.
//
// The smoke runs against PRODUCTION as a real guard / SA / supervisor, so the
// decisions that could turn a broken page into a pass, or a write into an
// allowed request, live here where they are unit-tested
// (scripts/__tests__/smoke-hydration.test.ts). The script itself is I/O only.

/** @typedef {{ path: string, marker: string, role: 'heading' | 'text', allowedFinal?: string[], renderWrites?: true }} PageSpec */
/** @typedef {'guard' | 'sa' | 'supervisor'} PortalRole */

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/

/**
 * No built-in default: a smoke runs against production as a real login, so the target is always named.
 * Order: --target, else --guard-code, else env SMOKE_GUARD_CODE. The env is read ONLY when neither flag is
 * present: a flag that is present but empty throws (fail closed), it never falls back to the env.
 * @param {Record<string, string | undefined>} args
 * @param {Record<string, string | undefined>} [env]
 * @returns {{ kind: 'guard', code: string } | { kind: 'employee', id: string }}
 */
export function parseTarget(args, env = {}) {
  const hasT = 'target' in args
  const hasG = 'guard-code' in args
  const t = args.target
  if (hasT && hasG) throw new Error('bad --target: pass --target OR --guard-code, not both')
  if (hasG) {
    if (!args['guard-code']) throw new Error('bad --guard-code: empty')
    return { kind: 'guard', code: args['guard-code'] }
  }
  if (!hasT) {
    const code = env.SMOKE_GUARD_CODE
    if (!code) throw new Error('no target: pass --target guard:<guard_code> | employee:<employees.id>, --guard-code <code>, or set SMOKE_GUARD_CODE')
    return { kind: 'guard', code }
  }
  if (!t) throw new Error('bad --target: empty')
  const m = /^(guard|employee):(.+)$/.exec(t)
  if (!m) throw new Error(`bad --target ${t}: want guard:<guard_code> or employee:<employees.id>`)
  if (m[1] === 'employee' && !UUID_RE.test(m[2])) throw new Error(`bad --target ${t}: employee id must be a uuid`)
  return m[1] === 'guard' ? { kind: 'guard', code: m[2] } : { kind: 'employee', id: m[2] }
}

/** @param {string} t @returns {PortalRole} */
export function roleFromEmployeeType(t) {
  if (t === 'guard' || t === 'sa' || t === 'supervisor') return t
  throw new Error(`employee_type "${t}" is not a portal role (guard | sa | supervisor)`)
}

const SA = '/dashboard/reports/securityassistant'
const SP = '/dashboard/supervisors-portal'
const DMC = String.raw`DMC \(Detachment Manhour Chart\)`

// Markers are read from page source (see the PR 7 addendum's page-spec tables).
// Case-insensitive regex sources: several headings are CSS-uppercased.
/** @type {Record<PortalRole, PageSpec[]>} */
const PAGES = {
  guard: [
    // May redirect to /dashboard/training (a guard with pending training), which provisions enrollments on GET →
    // render writer (a redirect cannot be refused after the fact). 2026-10-07 batch 2: 6 ✗ from exactly this redirect.
    { path: '/dashboard', marker: String.raw`·\s*Guard\b|Overall progress`, role: 'text', allowedFinal: ['/dashboard/reports/guard', '/dashboard/training'], renderWrites: true },
    { path: '/dashboard/reports/guard', marker: String.raw`·\s*Guard\b`, role: 'text' },
    { path: '/dashboard/reports/guard/soundoff', marker: 'Sound-off History', role: 'heading' },
    { path: '/dashboard/reports/guard/soundoff/new', marker: 'Guard Sound-off', role: 'heading' },
    { path: '/dashboard/reports/guard/arrival', marker: 'Confirm Arrival', role: 'heading' },
    { path: '/dashboard/reports/guard/uir', marker: 'My UIR Reports', role: 'heading' },
    { path: '/dashboard/reports/guard/uir/new', marker: 'New Unusual Incident Report', role: 'heading' },
    { path: '/dashboard/training?as={selfEmployeeId}', marker: 'Overall progress', role: 'heading' },
    { path: '/dashboard/training', marker: 'Overall progress', role: 'heading', renderWrites: true },
    { path: '/dashboard/notifications', marker: '^Inbox$', role: 'heading' },
    // Sentry EWIAPP-2M (hydration mismatch). Inserts a page view on render (lib/page-views.ts) → render writer.
    { path: '/dashboard/documents', marker: 'My Documents', role: 'heading', renderWrites: true },
  ],
  sa: [
    { path: '/dashboard', marker: String.raw`Supervisors Portal|·\s*Security Assistant`, role: 'text', allowedFinal: [SP, SA] },
    { path: SA, marker: String.raw`·\s*Security Assistant`, role: 'text' },
    // The h2 only the real page renders — the shared header's h1 "Sound-off &
    // Inspection" is also in every loading skeleton, so it would pass on one.
    { path: `${SA}/soundoff`, marker: '^Sound-off$', role: 'heading' },
    { path: `${SA}/mcdonalds/dtr`, marker: DMC, role: 'heading' },
    { path: `${SA}/planet-sports/dtr`, marker: DMC, role: 'heading' },
    { path: `${SA}/mcdonalds/soundoff`, marker: 'McDo Sound-off', role: 'heading' },
    { path: `${SA}/payroll`, marker: 'SA Payroll — Weekly Accomplishment', role: 'heading' },
    { path: `${SA}/inspection/det`, marker: 'Inspection — Other Detachments', role: 'heading' },
    { path: `${SA}/inspection/other`, marker: 'Other Activities', role: 'heading' },
    { path: `${SA}/soundoff/inspection/mcdonalds`, marker: 'Inspection — Single Post', role: 'heading' },
    { path: `${SA}/soundoff/inspection/planet-sports`, marker: 'Inspection — Single Post', role: 'heading' },
    { path: `${SA}/soundoff/inspection/planet-sports/detachments`, marker: 'Inspection — Detachment', role: 'heading' },
    { path: `${SA}/uir`, marker: 'UIR Approval Queue', role: 'heading' },
    { path: `${SA}/critical-incident`, marker: 'Critical Incident Reports', role: 'heading' },
    // Sentry EWIAPP-2M (hydration mismatch). Inserts a page view on render (lib/page-views.ts) → render writer.
    { path: '/dashboard/documents', marker: 'My Documents', role: 'heading', renderWrites: true },
  ],
  supervisor: [
    { path: '/dashboard', marker: 'At a glance', role: 'heading', allowedFinal: [SP] },
    { path: SP, marker: 'At a glance', role: 'heading' },
    { path: `${SP}/daily-reports?det={det}`, marker: '^Daily Reports$', role: 'heading' },
    { path: `${SP}/dmc`, marker: DMC, role: 'heading' },
    { path: `${SP}/roster`, marker: 'Manpower Roster', role: 'text' },
    { path: `${SP}/inspections?det={det}`, marker: 'Post Inspections', role: 'heading' },
    { path: `${SP}/manhour-audits`, marker: 'Manhour Audits', role: 'heading' },
    { path: `${SP}/manhour-deviation`, marker: 'Manhour Deviation', role: 'heading' },
    { path: `${SP}/movements-requests`, marker: 'Movements & Requests', role: 'heading' },
    { path: `${SP}/notifications`, marker: '^Notifications$', role: 'heading' },
    { path: `${SP}/training`, marker: 'Onboarding & Training', role: 'heading' },
    { path: `${SP}/ddo`, marker: 'Duty Detail Orders', role: 'heading' },
    { path: `${SP}/expiring-files`, marker: '201 Files', role: 'heading' },
    { path: `${SP}/guide`, marker: 'Supervisors Portal — Guide|Gabay sa Supervisors Portal', role: 'text' },
    // Sentry EWIAPP-2M (hydration mismatch). Inserts a page view on render (lib/page-views.ts) → render writer.
    { path: '/dashboard/documents', marker: 'My Documents', role: 'heading', renderWrites: true },
  ],
}

/** @param {PortalRole} role @returns {PageSpec[]} */
export function pagesFor(role) {
  const list = PAGES[role]
  if (!list) throw new Error(`no page list for role ${role}`)
  return list.map((s) => ({ ...s }))
}

/**
 * The pages scripts/smoke-cold-start.mjs visits: the first two NON-writer specs of the role. That script
 * does not go through selectPages, so the render-writer exclusion happens here, BEFORE the slice.
 * @param {PortalRole} role @returns {PageSpec[]}
 */
export function coldStartPages(role) {
  return pagesFor(role).filter((s) => !s.renderWrites).slice(0, 2)
}

/** @param {string} path @param {{ det?: string, selfEmployeeId?: string }} vars @returns {string} */
export function expandPath(path, vars) {
  return path.replace(/\{(\w+)\}/g, (_, k) => {
    if (!vars[k]) throw new Error(`cannot expand {${k}} in ${path}: no value (pass --${k} or fix the lookup)`)
    return encodeURIComponent(vars[k])
  })
}

/**
 * @param {{ role: PortalRole, only?: string, allowRenderWrites?: boolean }} opts
 * @returns {{ pages: PageSpec[], refused: { path: string, reason: string }[] }}
 */
export function selectPages({ role, only, allowRenderWrites = false }) {
  const specs = pagesFor(role)
  const refused = []
  if (!only) return { pages: specs.filter((s) => !s.renderWrites || allowRenderWrites), refused }
  const pages = []
  for (const path of only.split(',').map((p) => p.trim()).filter(Boolean)) {
    const spec = specs.find((s) => s.path === path)
    if (!spec) { refused.push({ path, reason: `no page spec for ${role} (no marker = cannot judge it)` }); continue }
    if (spec.renderWrites && !allowRenderWrites) {
      refused.push({ path, reason: 'writes during server render — needs --allow-render-writes (and the owner\'s OK)' })
      continue
    }
    pages.push(spec)
  }
  return { pages, refused }
}

// ── server actions ───────────────────────────────────────────────────────────
// A server action POST carries only an opaque id in its `Next-Action` header.
// The client chunk that defines the action stub carries id AND export name:
//   (0,s.createServerReference)("<id>",s.callServer,void 0,s.findSourceMapURL,"<exportName>")
// The script intercepts every chunk BEFORE it executes and feeds it here, so
// the map is complete before any action can fire.
const SERVER_REF_RE = /createServerReference\)\(\s*"([0-9a-f]{40,})"\s*,[^"]*?"([A-Za-z_$][\w$]*)"\s*\)/g

/** @param {string} chunkText @returns {Map<string, string>} action id -> export name */
export function mapActionIds(chunkText) {
  const out = new Map()
  for (const m of chunkText.matchAll(SERVER_REF_RE)) out.set(m[1], m[2])
  return out
}

// Read-only actions the portals fire on their own (on mount / on a poll).
// (The layout's offline seeder no longer uses actions: it GETs /api/offline/*,
// which isBlockedRequest lets through as a safe method.)
// Keyed by EXPORT NAME (all a chunk tells us). The unit test proves each name
// is unique across 'use server' files, that the action never reaches a write
// or a revalidate, that every module its file imports (one level) has no
// exported function reaching a write (importAllow = evidenced exception), that
// the rpc() literals across the file and those imports are all in rpcAllow, and
// that every rpcAllow name is STABLE. A write two imports deep is not seen by the
// test (the one-level audit by hand is recorded in each `reason`).
/** @type {Map<string, { file: string, rpcAllow?: string[], importAllow?: { file: string, reason: string }[], reason: string }>} */
export const READ_ONLY_ACTIONS = new Map([
  ['pollSaUirCount', {
    file: 'lib/dashboard/role-home/fetchers/sa/poll-actions.ts',
    reason: 'SA home UirQueueCard new-rows pill. Helpers read: getAuthUser, getSaUirQueueCount (guard_uirs selects via selectInChunks) — reads only.',
  }],
  ['pollSaSoundoffCount', {
    file: 'lib/dashboard/role-home/fetchers/sa/poll-actions.ts',
    reason: 'SA home StoresBoardCard new-rows pill. Helpers read: getAuthUser, getSaSoundoffTodayCount (guard_soundoffs head count — a HEAD request) — reads only.',
  }],
])

const SAFE_METHODS = new Set(['GET', 'HEAD', 'OPTIONS'])

/**
 * @param {{ method: string, headers: Record<string, string>, url: string }} req  header names lower-cased
 * @param {Map<string, string>} actionNames  id -> export name, from mapActionIds
 * @returns {{ blocked: boolean, reason: string, action?: string }}
 */
export function isBlockedRequest({ method, headers, url }, actionNames) {
  const id = headers['next-action']
  if (id) {
    const action = actionNames.get(id)
    if (!action) return { blocked: true, reason: `unknown action ${id.slice(0, 10)}…` }
    if (READ_ONLY_ACTIONS.has(action)) return { blocked: false, reason: 'read-only action', action }
    return { blocked: true, reason: 'server action (not allow-listed)', action }
  }
  if (!SAFE_METHODS.has(method)) {
    let where
    try { where = new URL(url).pathname } catch { return { blocked: true, reason: 'malformed url' } }
    return { blocked: true, reason: `${method} ${where}` }
  }
  return { blocked: false, reason: 'safe method' }
}

export const CARD_ERROR_RE = /^\[CardErrorBoundary\]/

// ── judging ──────────────────────────────────────────────────────────────────
export const HYDRATION_RE = /hydrat|did not match|server rendered (html|text)|Minified React error #(418|423|425)|\$RS|parentNode/i

// Ordered longest-first; matched against the pathname only.
/** @type {[prefix: string, reason: string][]} */
export const NAMED_REDIRECTS = [
  ['/accessibility/new', 'accessibility report gate'],
  ['/dashboard/training', 'training gate'],
  ['/profile-setup', 'profile setup required'],
  ['/pending', 'profile not active'],
  ['/login', 'session not accepted'],
]

/** @param {string} p */
const pathOnly = (p) => p.split('?')[0]

/**
 * @typedef {{
 *   navError?: string, status: number | null, finalPath: string | null,
 *   markerVisible: boolean, hydrationErrors: string[], cardErrors: string[],
 *   swControlled?: boolean | null,
 * }} PageResult
 */

/** @param {PageResult} result @param {PageSpec} spec @returns {{ pass: boolean, reasons: string[] }} */
export function judgePage(result, spec) {
  /** @type {string[]} */
  const reasons = []
  if (result.navError) reasons.push(`navigation: ${result.navError}`)
  else if (result.finalPath == null) reasons.push('no final URL recorded')
  if (result.status !== 200 && result.status !== 304) reasons.push(`status ${result.status}`)
  const want = pathOnly(spec.path)
  const got = result.finalPath == null ? null : pathOnly(result.finalPath)
  if (got !== null && got !== want && !(spec.allowedFinal ?? []).includes(got)) {
    const named = NAMED_REDIRECTS.find(([p]) => got === p || got.startsWith(p + '/'))
    const why = named ? named[1] : got === '/dashboard' ? 'role-denied (sent home)' : 'not in allowedFinal'
    reasons.push(`redirected to ${got} — ${why}`)
  }
  // The contexts block service workers; one controlling the page would mean requests the
  // blocker never sees. null = the state could not be read (fail closed unless navigation already failed).
  if (result.swControlled === true) reasons.push('service worker controls the page — its requests bypass the write blocker')
  else if (result.swControlled === null && !result.navError) reasons.push('service worker state could not be read')
  if (!result.markerVisible) reasons.push(`marker not visible: /${spec.marker}/i`)
  for (const e of result.hydrationErrors) reasons.push(`hydration: ${e}`)
  for (const e of result.cardErrors) reasons.push(`card error: ${e}`)
  return { pass: reasons.length === 0, reasons }
}

// ── sessions ─────────────────────────────────────────────────────────────────
// Every minted session (target in direct mode, bootstrap admin in impersonate
// mode) is revoked ONCE, after the last scenario and after Stop, from a
// top-level finally. One failure never stops the rest.
/**
 * @param {{ label: string, accessToken: string }[]} minted
 * @param {(token: string) => Promise<{ error: unknown }>} signOut
 * @returns {Promise<{ minted: number, revoked: number, failed: string[] }>}
 */
export async function revokeAll(minted, signOut) {
  /** @type {string[]} */
  const failed = []
  let revoked = 0
  for (const m of minted) {
    try {
      const { error } = await signOut(m.accessToken)
      if (error) failed.push(m.label)
      else revoked++
    } catch {
      failed.push(m.label)
    }
  }
  return { minted: minted.length, revoked, failed }
}

// ── scenarios: the server renders in UTC (Vercel); the device disagrees ─────
// Every field hydration mismatch (Sentry EWIAPP-2B, 2026-10-01..05) is a phone:
// 30/37 iOS (Mobile Safari + Facebook in-app), 7/37 Android Chrome.
/** @typedef {{ name: string, browser: 'chromium' | 'webkit', device?: string, tz: string, locale: string, skewMs: number }} Scenario */
const DAY = 86_400_000
/** @type {Scenario[]} */
export const SCENARIOS = [
  { name: 'desktop-manila', browser: 'chromium', tz: 'Asia/Manila', locale: 'en-US', skewMs: 0 },
  { name: 'desktop-3d-fast-us', browser: 'chromium', tz: 'America/Los_Angeles', locale: 'en-US', skewMs: 3 * DAY },
  { name: 'desktop-2d7h-slow-manila', browser: 'chromium', tz: 'Asia/Manila', locale: 'en-US', skewMs: -(2 * DAY + 7 * 3_600_000) },
  { name: 'iphone-manila', browser: 'webkit', device: 'iPhone 13', tz: 'Asia/Manila', locale: 'en-PH', skewMs: 0 },
  { name: 'iphone-3d-fast-manila', browser: 'webkit', device: 'iPhone 13', tz: 'Asia/Manila', locale: 'en-PH', skewMs: 3 * DAY },
  { name: 'android-manila', browser: 'chromium', device: 'Pixel 7', tz: 'Asia/Manila', locale: 'en-PH', skewMs: 0 },
]

/**
 * `--scenarios a,b` -> the table rows, in table order. Unknown names are returned,
 * never dropped: the script exits 2 on them so a typo cannot quietly run fewer scenarios.
 * @param {string | undefined} csv
 * @returns {{ scenarios: Scenario[], unknown: string[] }}
 */
export function selectScenarios(csv) {
  if (csv === undefined) return { scenarios: SCENARIOS.slice(), unknown: [] }
  const names = csv.split(',').map((n) => n.trim()).filter(Boolean)
  const known = new Set(SCENARIOS.map((s) => s.name))
  return {
    scenarios: SCENARIOS.filter((s) => names.includes(s.name)),
    unknown: names.filter((n) => !known.has(n)),
  }
}

// ── self-test: negative controls ─────────────────────────────────────────────
// A smoke that cannot fail proves nothing. Each control is a page visit that MUST
// fail judgePage, for the stated reason; the self-test passes only if all five do.
/** @typedef {{ control: string, spec: PageSpec, expectReason: string, noCookies?: true, hang?: true, gotoTimeoutMs?: number }} SelfTestControl */

/**
 * `pages` is an injectable seam for the test; production callers omit it. The two pages a control may
 * target are the first two NON-writer specs (as coldStartPages does): a render-writer (renderWrites) must
 * never be visited without the owner's explicit opt-in, wherever it sits in the list.
 * @param {PortalRole} role @param {PageSpec[]} [pages] @returns {SelfTestControl[]}
 */
export function selfTestControls(role, pages = pagesFor(role)) {
  const safe = pages.filter((s) => !s.renderWrites).slice(0, 2)
  if (safe.length < 2) throw new Error(`selfTestControls: role ${role} has ${safe.length} non-renderWrites page(s); need 2`)
  // The second non-writer page: the role home for sa / supervisor (index 1 of the full list); for guard it is the
  // Sound-off page (the guard list opens with a writer, so index 0 of the safe list is the guard home).
  const home = safe[1]
  // Guard pages have no role gate, so a guard is denied a supervisor page (layout redirect);
  // an SA / supervisor is denied an admin-only page.
  const wrongRole = role === 'guard'
    ? { path: '/dashboard/supervisors-portal', marker: 'At a glance', role: /** @type {const} */ ('heading') }
    : { path: '/dashboard/admin/users', marker: 'Manage Users', role: /** @type {const} */ ('heading') }
  return [
    { control: '404', spec: { path: '/dashboard/__smoke_404__', marker: 'x', role: 'heading' }, expectReason: 'status 404' },
    { control: 'login bounce', spec: { path: '/dashboard/reports/guard/soundoff', marker: 'Sound-off History', role: 'heading' }, expectReason: 'session not accepted', noCookies: true },
    { control: 'wrong role', spec: wrongRole, expectReason: 'redirected' },
    { control: 'missing marker', spec: { path: home.path, marker: '__no_such_marker__', role: home.role }, expectReason: 'marker not visible' },
    { control: 'nav timeout', spec: { path: '/dashboard/reports/guard/uir', marker: 'My UIR Reports', role: 'heading' }, expectReason: 'navigation', hang: true, gotoTimeoutMs: 5_000 },
  ]
}

/**
 * Run `fn` at most once; every caller (the finally, a signal handler, a crash handler)
 * gets the same memoised promise, so a session is never revoked twice or half-way.
 * @template T
 * @param {() => Promise<T>} fn
 * @returns {() => Promise<T>}
 */
export function onceAsync(fn) {
  /** @type {Promise<T> | undefined} */
  let p
  return () => (p ??= fn())
}

// ── shutdown safety: in-flight mints ─────────────────────────────────────────
// A session is minted in two awaits (generateLink, verifyOtp). A signal that lands
// between them would revoke [] and exit, orphaning the session verifyOtp then
// creates. The tracker lets the shutdown path (1) refuse to start a NEW mint and
// (2) wait for the in-flight one, which registers its session before it settles.
export function createMintTracker() {
  let closing = false
  /** @type {Set<Promise<void>>} */
  const inflight = new Set()
  return {
    get closing() { return closing },
    beginClose() { closing = true },
    /** @template T @param {Promise<T>} p @returns {Promise<T>} */
    track(p) {
      const settled = p.then(() => {}, () => {})
      inflight.add(settled)
      settled.then(() => inflight.delete(settled))
      return p
    },
    /** Wait for every in-flight mint to settle (never rejects); gives up after `capMs`. */
    async drain(capMs = 20_000) {
      let timer
      const cap = new Promise((r) => { timer = setTimeout(r, capMs) })
      try {
        await Promise.race([(async () => { while (inflight.size) await Promise.all([...inflight]) })(), cap])
      } finally { clearTimeout(timer) }
    },
  }
}

/**
 * Run `mintFn` (-> { accessToken, … }) under the tracker and push the session into `minted`
 * in the same step that produced it, so nothing can settle the mint without registering it.
 * @template {{ accessToken: string }} T
 * @param {ReturnType<typeof createMintTracker>} tracker
 * @param {{ label: string, accessToken: string }[]} minted
 * @param {string} label
 * @param {() => Promise<T>} mintFn
 * @returns {Promise<T>}
 */
export function trackedMint(tracker, minted, label, mintFn) {
  if (tracker.closing) return Promise.reject(new Error(`refusing to mint ${label}: the run is shutting down`))
  return tracker.track((async () => {
    const r = await mintFn()
    minted.push({ label, accessToken: r.accessToken })
    return r
  })())
}

// ── browser engines needed up front ──────────────────────────────────────────
/**
 * Every engine the run will use, so they can all be launched BEFORE the first (production-write) mint.
 * @param {{ scenarios: Scenario[], selfTest?: boolean, impersonate?: boolean }} o
 * @returns {('chromium' | 'webkit')[]}
 */
export function enginesNeeded({ scenarios, selfTest = false, impersonate = false }) {
  const set = new Set(selfTest ? ['chromium'] : scenarios.map((s) => s.browser))
  if (impersonate) set.add('chromium') // the swap runs on desktop-manila
  return [...set].sort()
}

// ── strict flags ─────────────────────────────────────────────────────────────
/**
 * Tokens of `argv` that are neither `--option` nor the value parseArgs hands to the option before
 * them (the next token, when it does not start with `--`).
 * @param {string[]} argv @returns {string[]}
 */
export function strayTokens(argv) {
  /** @type {string[]} */
  const out = []
  for (let i = 0; i < argv.length; i++) {
    if (argv[i].startsWith('--')) { if (argv[i + 1] !== undefined && !argv[i + 1].startsWith('--')) i++ } else out.push(argv[i])
  }
  return out
}

/**
 * parseArgs turns a bare `--flag` into 'true' and `--opt` with no value into 'true' as well.
 * Booleans must be exactly the bare flag (`--skip-build foo` is an error, not "false"); valued
 * options must carry a real value; `--json`'s directory must already exist.
 * @param {Record<string, string>} args
 * @param {{ booleans?: string[], valued?: string[], argv?: string[] }} spec  `argv` (the raw tokens) enables the stray-argument check
 * @param {{ dirExists?: (dir: string) => boolean }} [io]
 * @returns {string[]} problems (empty = valid)
 */
export function validateFlags(args, { booleans = [], valued = [], argv }, { dirExists = () => true } = {}) {
  /** @type {string[]} */
  const errs = []
  // A token that is neither `--option` nor the value consumed by the option before it was silently
  // ignored — `employee:<uuid>` with no `--target` ran the DEFAULT guard instead.
  for (const t of argv ? strayTokens(argv) : []) {
    errs.push(`unexpected argument "${t}" — options start with -- (did you forget --target before it?)`)
  }
  for (const k of booleans) {
    if (k in args && args[k] !== 'true') errs.push(`--${k} is a flag and takes no value (got "${args[k]}")`)
  }
  for (const k of valued) {
    if (k in args && args[k] === 'true') errs.push(`--${k} needs a value`)
  }
  if ('json' in args && args.json !== 'true') {
    const i = args.json.lastIndexOf('/')
    const dir = i === -1 ? '.' : i === 0 ? '/' : args.json.slice(0, i)
    if (!dirExists(dir)) errs.push(`--json directory does not exist: ${dir}`)
  }
  return errs
}

// ── impersonate-mode allowances ──────────────────────────────────────────────
// Export name in app/dashboard/admin/settings/impersonation-actions.ts (source-checked by the unit test).
// The swap button lives in a client component, so a chunk maps its id to this name. The Stop button does NOT:
// components/ImpersonationBanner.tsx is a server component whose <form action={stopImpersonation}> carries the
// id in the RSC payload, never in a client chunk — so Stop cannot be identified by name and is allowed as
// "exactly one action, only while armed" (armed after navigating to /dashboard).
export const SWAP_ACTION = 'startImpersonation'

/**
 * The impersonate-mode allowance hook. Phase 'swap': exactly ONE call of the swap action, from the
 * App Settings page. Phase 'stop' (after armStop): exactly ONE action of any id (see SWAP_ACTION). Everything
 * else returns undefined, so the caller's isBlockedRequest decides (a mapped read-only action
 * passes, any other action or write is blocked).
 * @param {Map<string, string>} actionNames  id -> export name (filled from chunks as they load)
 */
export function createGate(actionNames) {
  /** @type {'swap' | 'smoke' | 'stop'} */
  let phase = 'swap'
  let swapAllowed = 1, stopAllowed = 0, swapFired = false
  return {
    /** @param {'swap' | 'smoke' | 'stop'} p */
    setPhase(p) { phase = p },
    armStop() { phase = 'stop'; stopAllowed = 1 },
    get swapFired() { return swapFired },
    /** @param {{ headers: Record<string, string> }} req @returns {'continue' | undefined} */
    gate({ headers }) {
      const id = headers['next-action']
      if (!id) return undefined
      const name = actionNames.get(id)
      if (phase === 'swap' && swapAllowed > 0 && name === SWAP_ACTION && (headers['referer'] ?? '').includes('/dashboard/admin/settings')) {
        swapAllowed--; swapFired = true
        return 'continue'
      }
      if (phase === 'stop' && stopAllowed > 0) { stopAllowed--; return 'continue' }
      return undefined
    },
  }
}

// ── shared by both scripts ───────────────────────────────────────────────────
/**
 * The allow-list is only as good as the action map: no mapped id after pages ran means the blocker was blind.
 * Same failure text and same rule in both scripts. `ranAnyPage`: at least one page (or self-test control) was visited.
 * @param {{ mapped: number, ranAnyPage: boolean }} o @returns {string | null}
 */
export function actionMapProblem({ mapped, ranAnyPage }) {
  return mapped === 0 && ranAnyPage ? 'no action ids mapped — chunk format changed?' : null
}

/** @param {unknown} e */
export const normalizeEmail = (e) => String(e ?? '').trim().toLowerCase()

/** The single row whose email equals `email` (case-insensitive); null when none or ambiguous.
 * @template {{ email?: string | null }} T
 * @param {T[] | null | undefined} rows @param {string} email @returns {T | null} */
export function pickByEmail(rows, email) {
  const want = normalizeEmail(email)
  if (!want) return null
  const hits = (rows ?? []).filter((r) => normalizeEmail(r?.email) === want)
  return hits.length === 1 ? hits[0] : null
}

/**
 * --admin-email must name an EXISTING user: generateLink({ type: 'magiclink' }) CREATES an unknown
 * user (a production write). Resolve profiles.email -> auth user and require the auth email to
 * agree, BEFORE any mint. Throws otherwise.
 * @param {any} admin  service-role client @param {string} email
 * @returns {Promise<{ id: string, email: string }>}
 */
export async function resolveExistingUser(admin, email) {
  const want = normalizeEmail(email)
  if (!want) throw new Error('--admin-email is empty')
  const noUser = new Error(`--admin-email ${email}: no existing user with that email (a magic link would CREATE one) — nothing was minted`)
  const like = want.replace(/[\\%_]/g, (c) => '\\' + c)
  const { data, error } = await admin.from('profiles').select('id, email').ilike('email', like).limit(5)
  if (error) throw new Error(`could not look up --admin-email: ${error.message}`)
  const hit = pickByEmail(data, want)
  if (!hit) throw noUser
  const { data: au } = await admin.auth.admin.getUserById(hit.id)
  if (normalizeEmail(au?.user?.email) !== want) throw noUser
  return { id: hit.id, email: au.user.email }
}

/**
 * The target employee, role, primary-login email and (for a non-guard, when `withDet`) the
 * detachment for `?det=` pages. Reads only; throws a message the caller turns into exit 2.
 * @param {any} admin @param {{ kind: 'guard', code: string } | { kind: 'employee', id: string }} target
 * @param {{ withDet?: boolean, det?: string }} [o]
 */
export async function resolveTarget(admin, target, { withDet = false, det } = {}) {
  const q = admin.from('employees').select('id, full_name, user_id, employee_type')
  const { data: emp, error } = await (target.kind === 'guard' ? q.eq('guard_code', target.code) : q.eq('id', target.id)).maybeSingle()
  if (error || !emp?.user_id) throw new Error(`Target not found / has no login: ${error?.message ?? JSON.stringify(target)}`)
  const role = roleFromEmployeeType(emp.employee_type)
  // A person can have several linked logins — always target the PRIMARY one.
  const { data: targetUser } = await admin.auth.admin.getUserById(emp.user_id)
  const targetEmail = targetUser?.user?.email
  if (!targetEmail) throw new Error(`Target login has no email: ${emp.user_id}`)
  let detachment = det
  if (withDet && !detachment && role !== 'guard') {
    const { data: ds } = await admin.from('detachment_supervisors').select('detachment_id')
      .eq('employee_id', emp.id).order('detachment_id').limit(1)
    detachment = ds?.[0]?.detachment_id
  }
  return { emp, role, targetEmail, det: detachment }
}

/**
 * Revocation happens exactly once, from whichever comes first: the top-level finally or a signal /
 * crash handler. `unrevoked()` lists the labels of registered sessions whose signOut has not
 * succeeded (what the shutdown watchdog tells the operator to revoke by hand).
 * @param {{ mints: ReturnType<typeof createMintTracker>, minted: { label: string, accessToken: string }[], signOut: (token: string) => Promise<{ error: unknown }>, onResult: (r: { minted: number, revoked: number, failed: string[] }) => void }} o
 */
export function makeRevoker({ mints, minted, signOut, onResult }) {
  /** @type {Set<string>} */
  const done = new Set()
  const revoke = onceAsync(async () => {
    mints.beginClose() // no NEW mint from here on …
    await mints.drain() // … and an in-flight one registers its session before we read `minted`
    const r = await revokeAll(minted, async (token) => {
      const res = await signOut(token)
      if (!res.error) done.add(token)
      return res
    })
    onResult(r)
    return r
  })
  return { revoke, unrevoked: () => minted.filter((m) => !done.has(m.accessToken)).map((m) => m.label) }
}

/** @param {string[]} labels */
export function describeUnrevoked(labels) {
  return labels.length
    ? `${labels.length} session(s) NOT confirmed revoked: ${labels.join(', ')} — revoke them by hand (Supabase › Authentication › Users › the user's menu › Sign out, or admin.auth.admin.signOut)`
    : '0 session(s) left unrevoked — all sessions were revoked'
}

// The Stop button in components/ImpersonationBanner.tsx (source-checked by the unit test). Matched by this
// exact accessible name so no other "stop…" button can ever be the one the armed gate lets through.
export const STOP_BUTTON_NAME = 'Stop & return to Super Admin'
