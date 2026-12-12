# PWA Performance Baseline — Eaglewatch Guard Pages

This file records Lighthouse performance baselines for the five guard pages.
Re-run `node scripts/perf/lighthouse-baseline.mjs --label "<PR+description>"`
after each performance PR to capture the delta.

**Measurement tool:** Lighthouse mobile preset (Slow-4G / 4x CPU)
**Pages measured:** Guard sound-off, sound-off/new, arrival, UIR, UIR/new
**How to re-run:** See "How to re-run" section below.

---

## How to re-run

Run this sequence every time you want a fresh measurement:

```bash
# 1. Ensure the local Supabase stack is running
export PATH="$HOME/.local/share/supabase:$HOME/.local/bin:/opt/homebrew/bin:$PATH"
supabase start            # idempotent
supabase db reset         # replays all migrations; needed after branch changes

# 2. Source env and seed the test DB
set -a; . e2e/fixtures/test-env.sh; set +a
node e2e/fixtures/seed-db.mjs

# 3. Build the prod bundle with the local Supabase URL inlined (NEXT_PUBLIC_* are build-time)
set -a; . e2e/fixtures/test-env.sh; set +a && npm run build

# 4. Start the prod server
set -a; . e2e/fixtures/test-env.sh; set +a && npm start &
# Wait for "Ready in ...ms" on :3000

# 5. Run the baseline script
set -a; . e2e/fixtures/test-env.sh; set +a
node scripts/perf/lighthouse-baseline.mjs --label "after PR #NNN -- <description>"
```

Notes:
- The script authenticates as the seeded `e2e-admin@eaglewatch.test` super_admin using
  `signInWithPassword` + `@supabase/ssr` cookie capture, injected via `extraHeaders`.
  It asserts every final URL is NOT `/login` -- a redirect to /login means auth broke.
- Raw Lighthouse JSON reports are written to `docs/perf/lighthouse/` (gitignored).
- Results are appended to this file.

### To re-run the bundle analyzer

```bash
set -a; . e2e/fixtures/test-env.sh; set +a
NODE_OPTIONS="--max-old-space-size=8192" npm run analyze
# Writes .next/analyze/client.html and edge.html (static HTML treemaps).
```

IMPORTANT: `npm run analyze` uses webpack (not Turbopack) and requires extra heap memory
to avoid OOM on this codebase. Always prefix with `NODE_OPTIONS=--max-old-space-size=8192`.

Even with 8 GB heap, the command exits non-zero because the webpack build differs from
Turbopack in its static prerender step (Server Components that work under Turbopack may
fail with webpack). The analyzer HTML reports (`client.html`, `edge.html`) ARE written
during the compile phase before the prerender failure -- they contain the useful treemap
data. Treat this as a known limitation of the webpack tooling on this codebase.

NEVER run `npm run analyze` while `next start` is running on :3000. The webpack build
overwrites `.next/` and breaks the running server. After any `analyze` run:
  rm -rf .next && npm run build    # rebuild turbopack artifacts
  # then: npm start

---

## Bundle Offenders -- baseline (origin/main #223)

Captured from `npm run build` (Turbopack) output on 2026-06-07.

### Guard page First Load JS (the 5 audited routes)

| Route | Route JS | First Load JS total |
|-------|----------|---------------------|
| `/dashboard/reports/guard/soundoff` | 6.06 kB | **384 kB** |
| `/dashboard/reports/guard/soundoff/new` | 7.76 kB | **385 kB** |
| `/dashboard/reports/guard/arrival` | 5.34 kB | **383 kB** |
| `/dashboard/reports/guard/uir` | 3.80 kB | **381 kB** |
| `/dashboard/reports/guard/uir/new` | 10.0 kB | **388 kB** |

Guard pages are on the low end of the app (381-388 kB). The 292 kB shared baseline
is the main driver -- route-specific JS is only 4-10 kB.

### Shared chunks (loaded on every route, 292 kB total)

| Chunk | Size | Notes |
|-------|------|-------|
| `chunks/380b5bf8fbbeac85.js` | **137 kB** | Largest shared chunk |
| `chunks/5aeeeee8e55b76b6.js` | 26.6 kB | |
| `chunks/bde4f55528158d5f.js` | 17.4 kB | |
| `chunks/8be9c7eecdece388.js` | 12.9 kB | |
| `chunks/e3b4401414cc8953.js` | 12.2 kB | |
| `chunks/45ca9a9f2db0c446.js` | 10.4 kB | |
| `chunks/0660fc690084b5e5.css` | 34.9 kB | Global Tailwind CSS |
| other shared chunks | 40.6 kB | |

### Top npm packages in the client bundle (from `npm run analyze`)

From the webpack bundle analyzer (`NODE_OPTIONS=--max-old-space-size=8192 npm run analyze`).
NOTE: the analyzer printed "No bundles were parsed. Analyzer will show only original module
sizes from stats file" -- meaning these are **pre-minification source sizes from the webpack
stats file**, NOT the final minified/parsed sizes in the shipped bundle. They are NOT
comparable to the 137 kB shared-chunk figure above (which is minified). The relative
ranking (Sentry is the top vendor) is reliable; treat the absolute kB numbers as
upper bounds.

| Package | ~Stat size | Notes |
|---------|-----------|-------|
| `@sentry` (core + nextjs + replay + browser-utils) | **~205 kB** | Largest single vendor; Replay integration is the main driver |
| `@radix-ui` (all primitives combined) | **~99 kB** | UI component library |
| `next` (dist/client) | runtime | React + Next.js runtime (not reducible) |
| `recharts` | present | Verify tree-shaking; admin-only charts |
| `leaflet` + `@react-leaflet` | present | Map -- verify lazy-loading on non-map pages |
| `exceljs` | present | Should be server-side only; verify no client import |
| `@supabase/auth-js` | present | Auth client (necessary) |
| `lucide-react` (icons) | present | Verify per-icon imports not barrel imports |
| `cmdk` | present | Command palette |
| `heic2any` | present | HEIC image conversion; should be lazy-loaded |

**Top optimization opportunities:**
1. `@sentry` ~205 kB -- lazy-load `replayIntegration` after hydration, or restrict to prod
2. `lucide-react` -- use per-icon imports to improve tree-shaking
3. `heic2any` -- lazy-load (only needed for iOS HEIC photo uploads)
4. `exceljs` -- audit for any accidental client-side import

### Heaviest admin routes (for context -- not the mobile critical path)

| Route | First Load JS |
|-------|---------------|
| `/dashboard/admin/manhour/crosscheck-trends` | **528 kB** |
| `/dashboard/admin/deployment/guard-movement/deployment-report` | **523 kB** |
| `/dashboard/admin/manhour` | **514 kB** |
| `/dashboard/admin/human-resources/employees/[id]` | **499 kB** |
| `/dashboard/admin/deployment/guard-request` | **497 kB** |

These are admin/desktop routes and are not on the mobile critical path. The guard pages
(381-388 kB) are notably lighter.

---

## Sentry Web Vitals

`browserTracingIntegration()` was added to the `integrations` array in
`instrumentation-client.ts` (PR 2, this branch). This is the load-bearing change:
Sentry creates a `pageload` transaction for each navigation and attaches LCP, CLS,
INP, FCP, and TTFB as span attributes/measurements. `tracesSampleRate` is already
configured (0.2 in prod / 1.0 in dev) so field data will start collecting immediately
on the next deploy.

Additionally, `components/WebVitalsReporter.tsx` (`useReportWebVitals` from
`next/web-vitals`) enriches the active pageload span with explicit `web_vital.*`
attributes and falls back to `Sentry.addBreadcrumb` if the span is already closed
(LCP/CLS finalize late, after user interaction).

**Where to view field data:** Sentry > Performance > Web Vitals dashboard, filtered
to the `eaglewatch` project. Field data accrues from real users over time; the numbers
below are lab measurements (simulated device/network) and will differ from field data
collected on real guard phones (actual Slow-4G in the field vs. simulated throttling).

---

## Run: baseline (origin/main #223)

**Date:** 2026-06-07 UTC
**Env:** Local Supabase stack (55321), local prod build (`next start` :3000)
**Preset:** Lighthouse mobile -- Slow-4G throttling (1.6 Mbps / 150 ms RTT), 4x CPU slowdown (Moto G Power emulation)
**Auth:** super_admin via `signInWithPassword` + `@supabase/ssr` cookie capture, injected via `extraHeaders`
**Verified:** all final URLs are the real guard pages, not `/login`

| URL | Perf Score | FCP | LCP | TBT | CLS | Speed Index | TTI |
|-----|-----------|-----|-----|-----|-----|-------------|-----|
| `/dashboard/reports/guard/soundoff` | 82 | 1214 ms | 4825 ms | 27 ms | 0.000 | 2306 ms | 4880 ms |
| `/dashboard/reports/guard/soundoff/new` | 80 | 1209 ms | 5519 ms | 48 ms | 0.001 | 1209 ms | 5519 ms |
| `/dashboard/reports/guard/arrival` | 85 | 1205 ms | 4304 ms | 23 ms | 0.015 | 1205 ms | 5219 ms |
| `/dashboard/reports/guard/uir` | 85 | 1204 ms | 4306 ms | 25 ms | 0.000 | 1204 ms | 5153 ms |
| `/dashboard/reports/guard/uir/new` | 80 | 1206 ms | 5490 ms | 25 ms | 0.000 | 1206 ms | 5490 ms |

**Key observations:**
- FCP is consistently ~1.2 s -- fast (server-rendered HTML arrives quickly).
- LCP 4.3-5.5 s -- the main bottleneck on Slow-4G; largest shared chunk (137 kB) is the prime suspect.
- TBT is low (23-48 ms) -- main thread is mostly idle after paint; not a JS execution bottleneck.
- CLS is near-zero -- layout stability is good.
- `soundoff/new` and `uir/new` have the highest LCP (5.5 s) -- form pages load more resources.

## Run: after PR5 -- offline hub + precache

**Date:** 2026-06-11 15:44:12 UTC
**Env:** Local Supabase stack (55321), local prod build (`next start` :3000)
**Preset:** Lighthouse mobile — Slow-4G throttling (1.6 Mbps / 150 ms RTT), 4× CPU slowdown (Moto G Power emulation)
**Auth:** super_admin via `signInWithPassword` + `@supabase/ssr` cookie capture, injected via `extraHeaders`

| URL | Perf Score | FCP | LCP | TBT | CLS | Speed Index | TTI |
|-----|-----------|-----|-----|-----|-----|-------------|-----|
| `/dashboard/reports/guard/soundoff` | 82 | 1210 ms | 4829 ms | 25 ms | 0.000 | 2625 ms | 4881 ms |
| `/dashboard/reports/guard/soundoff/new` | 83 | 1205 ms | 4780 ms | 25 ms | 0.001 | 1205 ms | 4932 ms |
| `/dashboard/reports/guard/arrival` | 84 | 1204 ms | 4452 ms | 24 ms | 0.015 | 1204 ms | 4767 ms |
| `/dashboard/reports/guard/uir` | 81 | 1204 ms | 5137 ms | 50 ms | 0.000 | 1204 ms | 5145 ms |
| `/dashboard/reports/guard/uir/new` | 84 | 1204 ms | 4452 ms | 23 ms | 0.000 | 1204 ms | 4850 ms |

**Delta vs PR2 baseline (#223): flat — within run-to-run variance, no regression.**

| URL | Perf (PR2 → PR5) | LCP (PR2 → PR5) |
|-----|------------------|------------------|
| `…/guard/soundoff` | 82 → 82 | 4825 → 4829 ms |
| `…/guard/soundoff/new` | 80 → 83 | 5519 → 4780 ms |
| `…/guard/arrival` | 85 → 84 | 4304 → 4452 ms |
| `…/guard/uir` | 85 → 81 | 4306 → 5137 ms |
| `…/guard/uir/new` | 80 → 84 | 5490 → 4452 ms |

- **Expected and confirmed flat.** PR5 changes only the `/offline` route (now the cold-open hub) + its precache; it touches **none** of the five measured guard routes' code or bundles. Score moves (±1–4) and LCP wobbles (both directions) are simulated-throttling run-to-run noise — `soundoff/new` and `uir/new` improved this run while `uir` regressed, averaging to no real change.
- **Bundle confirms it:** shared First-Load baseline 295 kB (PR2: 292 kB) and the 137 kB largest shared chunk are unchanged; the `/offline` route is 273 kB First Load but is off the guard critical path (only reached as the offline navigation fallback).
- **PR5's win is not in these numbers** — it's the cold-open offline hub (a useful screen, not a dead-end, when launching the installed PWA with no signal) + the precached hub route. The guard-page LCP weak point (137 kB shared chunk on Slow-4G) is unchanged and remains the target for a later perf PR.

---

## Run: after PR7 — lazy-load admin charts (recharts) + command palette (cmdk)

**Date:** 2026-06-12
**What changed:** `recharts` deferred via in-place `next/dynamic({ ssr:false })` wrappers on the
admin chart leaves (`CrosscheckTrendChart`, `HealthBar/Donut/LineChart`, the extracted
`DeploymentReportChart`) — recharts now loads as a separate async chunk on first chart render,
with a height-matched skeleton until then. The `cmdk` command palette is deferred to first open
(`CmdKDialogLazy`). Guard pages load neither library, so the Lighthouse guard-page numbers above
are unchanged — this PR targets **admin route First Load JS**, measured below.

**Method:** First Load JS from `npm run build` (Turbopack) on the PR7 branch vs. its parent
commit `57ce6d77` (same base, same node_modules), so this is a true before/after — NOT a
comparison against the stale PR2 #223 baseline (the app has grown ~17 kB of shared JS since).

### Admin route First Load JS — parent `57ce6d77` → after PR7

| Route | Before | After | Δ |
|-------|--------|-------|---|
| `/dashboard/admin/manhour/crosscheck-trends` | 546 kB | 417 kB | **−129 kB** |
| `/dashboard/admin/deployment/guard-movement/deployment-report` | 541 kB | 414 kB | **−127 kB** |
| `/dashboard/admin/manhour` (landing — mini-trend) | 533 kB | 402 kB | **−131 kB** |
| `/dashboard/admin/deployment/guard-request` (cmdk only) | 529 kB | 524 kB | −5 kB |
| `/dashboard/admin/clients/detachments` (cmdk only) | 461 kB | 453 kB | −8 kB |
| `/dashboard/admin/settings` (cmdk only) | 417 kB | 409 kB | −8 kB |

- **recharts is the big win (~127–131 kB)** off each of the three chart routes — it now rides a
  separate async chunk fetched on first chart render. The same `CrosscheckTrendChart` split covers
  both crosscheck-trends and the manhour landing mini-trend.
- **cmdk is a modest ~5–8 kB** off every admin route (it's in the shared admin layout). Smaller than
  the rough ~30 kB pre-estimate: the palette's Radix `Dialog` is already loaded elsewhere, so only
  the incremental cmdk library + `CmdK*` dialog subtree defers. Still a free, no-downside win — the
  palette loads on the first ⌘K / Search tap instead of on every admin page.
- **Shared First-Load baseline unchanged at 295 kB** — cmdk was in the admin layout segment, not the
  shared-by-all chunk, so deferring it didn't move the shared number (it moves per-route layout JS).
- **No CLS:** each lazy chart reserves its container height (fixed-height charts via a matching
  skeleton class; the two height-prop charts via an outer height box) so the skeleton→chart swap
  shifts no layout.
- **SW / never-stale untouched:** `app/sw.ts` + `build-sw.mjs` unchanged; the new hashed chart/cmdk
  chunks ride the wholesale `.next/static` precache glob (288 entries, content-hashed → CacheFirst,
  no data cached). Gates: `tsc` clean · 2478 vitest pass / 5 skip · turbopack build no-OOM + SW emitted.


## Run: after PR8 (Sentry Replay removed) + PR9 (Tooltip→admin + lazy bell)

**Date:** 2026-06-12 15:00:47 UTC
**Env:** Local Supabase stack (55321), local prod build (`next start` :3000)
**Preset:** Lighthouse mobile — Slow-4G throttling (1.6 Mbps / 150 ms RTT), 4× CPU slowdown (Moto G Power emulation)
**Auth:** super_admin via `signInWithPassword` + `@supabase/ssr` cookie capture, injected via `extraHeaders`

| URL | Perf Score | FCP | LCP | TBT | CLS | Speed Index | TTI |
|-----|-----------|-----|-----|-----|-----|-------------|-----|
| `/dashboard/reports/guard/soundoff` | 82 | 1209 ms | 4826 ms | 50 ms | 0.000 | 2205 ms | 4826 ms |
| `/dashboard/reports/guard/soundoff/new` | 88 | 1205 ms | 3910 ms | 16 ms | 0.031 | 1205 ms | 4457 ms |
| `/dashboard/reports/guard/arrival` | 88 | 1204 ms | 3908 ms | 8 ms | 0.015 | 1204 ms | 4272 ms |
| `/dashboard/reports/guard/uir` | 88 | 1204 ms | 3909 ms | 17 ms | 0.015 | 1204 ms | 4456 ms |
| `/dashboard/reports/guard/uir/new` | 81 | 1205 ms | 5035 ms | 17 ms | 0.035 | 1205 ms | 5035 ms |


## Run: after PR8+PR9 — confirmatory run 2

**Date:** 2026-06-12 15:02:04 UTC
**Env:** Local Supabase stack (55321), local prod build (`next start` :3000)
**Preset:** Lighthouse mobile — Slow-4G throttling (1.6 Mbps / 150 ms RTT), 4× CPU slowdown (Moto G Power emulation)
**Auth:** super_admin via `signInWithPassword` + `@supabase/ssr` cookie capture, injected via `extraHeaders`

| URL | Perf Score | FCP | LCP | TBT | CLS | Speed Index | TTI |
|-----|-----------|-----|-----|-----|-----|-------------|-----|
| `/dashboard/reports/guard/soundoff` | 88 | 1209 ms | 3919 ms | 17 ms | 0.040 | 1209 ms | 4552 ms |
| `/dashboard/reports/guard/soundoff/new` | 88 | 1203 ms | 3907 ms | 15 ms | 0.034 | 1203 ms | 4452 ms |
| `/dashboard/reports/guard/arrival` | 88 | 1204 ms | 3908 ms | 17 ms | 0.015 | 1204 ms | 4456 ms |
| `/dashboard/reports/guard/uir` | 88 | 1204 ms | 3908 ms | 17 ms | 0.015 | 1204 ms | 4389 ms |
| `/dashboard/reports/guard/uir/new` | 88 | 1204 ms | 3908 ms | 17 ms | 0.040 | 1204 ms | 4456 ms |

### PR8 + PR9 analysis — the first PRs to move the guard critical path

PR8 (remove Sentry Session Replay) + PR9 (move TooltipProviderShell to the admin
layout + lazy-load the AdminNotificationBell) are the first perf PRs in this
program that trim the **shared guard bundle** rather than admin-only routes
(PR7 deferred recharts/cmdk, which guards never load). This is why the guard
Lighthouse numbers move here for the first time.

**Before/after First-Load JS** — measured with `next build --turbopack` on this
branch, same node_modules, applying each change in turn (true before/after, NOT
vs the stale #223 baseline — the app's shared baseline had grown to 296 kB by
PR7):

| Route | Baseline (85e2e619) | +PR8 (Replay off) | +Tooltip→admin | +lazy bell (final) | Total Δ |
|-------|--------------------:|------------------:|---------------:|-------------------:|--------:|
| `…/guard/arrival` | 397 kB | 357 kB | 354 kB | **326 kB** | **−71 kB** |
| `…/guard/soundoff` | 395 kB | 356 kB | 352 kB | **325 kB** | **−70 kB** |
| `…/guard/soundoff/new` | 400 kB | 361 kB | 357 kB | **329 kB** | **−71 kB** |
| `…/guard/uir` | 393 kB | 354 kB | 350 kB | **323 kB** | **−70 kB** |
| `…/guard/uir/new` | 403 kB | 363 kB | 360 kB | **333 kB** | **−70 kB** |
| **First Load JS shared by all** | 296 kB | 256 kB | 256 kB | 256 kB | **−40 kB** |

- **PR8 = −40 kB on every route** (incl. the shared-by-all baseline 296 → 256 kB):
  the `@sentry-internal/replay` rrweb recorder shipped to every page regardless
  of sample rate. Removed at source (`instrumentation-client.ts`) because
  turbopack-prod ignores Sentry's webpack `treeshake`/`bundleSizeOptimizations`
  flags. `browserTracingIntegration` (Web Vitals) + all crash reporting stay.
- **Tooltip→admin = −3 to −4 kB per guard route** (not in shared-by-all; it was in
  the dashboard-layout *segment* that every guard route loads). All `<Tooltip>`
  sites are under `/dashboard/admin/*` (grep-verified), so the radix tooltip
  provider was dead weight on guard phones.
- **Lazy bell = −27 to −28 kB per guard route** — the biggest surprise. The
  `AdminNotificationBell` (radix `Popover` + the notification-row subtree) is a
  `'use client'` widget the server Loader only ever renders for admins (returns
  null for guards), yet its chunk was being pulled into the guard dashboard-layout
  bundle by the static import. Routing it through `next/dynamic({ssr:false})` via
  a thin `AdminNotificationBellClient` wrapper moves it to an admin-only async
  chunk. (The PR9 scope had estimated ~2–3 kB; the real cost was ~10× that once
  Popover + subtree are counted.)

**Net: ~70 kB off every guard page's First-Load JS.**

**Lighthouse (mobile Slow-4G / 4× CPU, local prod build) — PR2 baseline → PR8+PR9:**

| URL | Perf (PR2 → now) | LCP (PR2 → now) |
|-----|------------------|------------------|
| `…/guard/soundoff` | 82 → **88** | 4825 → **~3920 ms** |
| `…/guard/soundoff/new` | 80 → **88** | 5519 → **~3910 ms** |
| `…/guard/arrival` | 85 → **88** | 4304 → **~3908 ms** |
| `…/guard/uir` | 85 → **88** | 4306 → **~3908 ms** |
| `…/guard/uir/new` | 80 → **88** | 5490 → **~3908 ms** |

- **All five guard routes converge to score 88 / LCP ~3.9 s**, down from the PR2
  band of 80–85 / 4.3–5.5 s. The biggest wins are the two `/new` form pages, which
  were the worst LCP offenders (~5.5 s) and now match the rest at ~3.9 s.
  (Run 1 caught two noisy single samples — soundoff 4826 ms, uir/new 5035 ms; the
  confirmatory run 2 shows the true, consistent ~3.9 s floor across all five.)
- The ~70 kB First-Load reduction is the driver: less JS to download/parse on
  Slow-4G pulls LCP in by ~0.4 s on the lighter pages and ~1.6 s on the form pages.
- **CLS** sits at ~0.015–0.040 (all comfortably within Lighthouse's "good" <0.1
  band). It is **not** introduced by PR8/PR9 — neither change renders anything on
  guard pages (the bell + tooltip are admin-only; Sentry init is invisible). The
  mild uptick vs the PR5 run (0.000–0.015) is a pre-existing accumulation across
  the program (most likely PR6c's eager photo-upload tiles on the form pages) —
  flagged here as a candidate for a later look if it climbs, out of scope for PR8/9.
- **SW / never-stale untouched:** `app/sw.ts` + `build-sw.mjs` unchanged; the new
  `AdminNotificationBellClient` + reshuffled hashed chunks ride the wholesale
  `.next/static` precache glob (291 entries, content-hashed → CacheFirst, no data
  cached). Gates: `tsc` clean · 2493 vitest pass / 5 skip · turbopack build no-OOM
  + SW emitted.

**Residual / next:** the 137 kB largest shared chunk (React/Next/Supabase runtime
+ shared app code) remains the LCP prime suspect and is unchanged here — a later
decomposition PR (or the lucide-react per-icon audit, baseline opp #2) is the next
lever for the guard critical path.


## Run: after PR11 — lazy-load the Sentry browser SDK (shared-chunk decomposition)

**Date:** 2026-06-12
**What changed:** the Sentry browser SDK is no longer imported eagerly. `Sentry.init()`
moved behind a dynamic `import('@sentry/nextjs')` boundary (`lib/monitoring/sentry-lazy.ts`)
fired on the first `requestIdleCallback`; `instrumentation-client.ts` buffers any
uncaught error/rejection thrown before that load resolves and replays it once
Sentry is ready; `app/global-error.tsx` loads Sentry on demand. The redundant
Sentry Web-Vitals path (`components/WebVitalsReporter.tsx` + its layout mount) was
removed — `@vercel/speed-insights` + `@vercel/analytics` already collect LCP/CLS/
INP/FCP/TTFB.

### Why this was the only lever — source-map decomposition of the shared chunks

The "137 kB largest shared chunk" from the #223 baseline was already **97.9 kB** by
PR10. Attributing every byte of the shared chunks back to source (turbopack prod
build + `productionBrowserSourceMaps` + the `source-map` library, resolving each
chunk's `sourceMappingURL`) showed the 256 kB shared-by-all bundle is essentially
just two things:

| Source | ~Raw across shared chunks | Reducible? |
|--------|--------------------------:|------------|
| `next` (React + React-DOM + Next client runtime) | ~380 kB | No — framework floor (~200 kB gz) |
| **Sentry** (`@sentry/core` + `browser-utils` + `browser` + `nextjs`) | **~180 kB / 50 kB gz** | **Yes — defer only** |
| "shared app code" (InstallPrompt, nprogress, vercel beacons…) | <15 kB | Negligible |

There is **no large "shared app code" to decompose** — the dashboard-layout client
code (Sidebar / sonner / supabase-client / offline queue) lives in the per-segment
chunk (the 256 → 325 kB delta), not shared-by-all. Two confirming experiments:
removing only `browserTracingIntegration()` saved **0 kB** (turbopack-prod ships the
whole `@sentry/browser` graph regardless of which integrations you instantiate —
matches the PR8 tree-shake lesson); removing `Sentry.init()` entirely dropped the
shared bundle to 206 kB. Sentry cannot be made *smaller* while eager — only deferred.

### Shared First-Load JS — PR8+9 → PR11 (measured via `next build --turbopack`)

| Route | After PR8+9 | After PR11 | Δ |
|-------|-----------:|-----------:|---:|
| `…/guard/arrival` | 326 kB | **264 kB** | **−62 kB** |
| `…/guard/soundoff` | 325 kB | **263 kB** | **−62 kB** |
| `…/guard/uir` | 323 kB | **262 kB** | **−61 kB** |
| `…/guard/soundoff/new` | 330 kB | **268 kB** | **−62 kB** |
| `…/guard/uir/new` | 333 kB | **271 kB** | **−62 kB** |
| **First Load JS shared by all** | 256 kB | **194 kB** | **−62 kB** |

- **−62 kB on every guard page** — larger than PR8's entire Session-Replay removal
  (−40 kB) and the single biggest First-Load cut in the program. ~50 kB is the Sentry
  SDK now in a deferred async chunk; the extra ~12 kB is the removed `WebVitalsReporter`
  + `next/web-vitals`. The shared-by-all baseline (194 kB) is now almost entirely the
  irreducible Next/React framework + the 35.7 kB global Tailwind CSS — there is no
  further safe JS lever on the shared guard bundle.
- **Crash coverage preserved:** the synchronous error buffer replays anything thrown
  in the deferral window; Sentry's default `globalHandlers` integration takes over once
  loaded; `ignoreErrors` filters carried over unchanged. Sentry **performance traces**
  are dropped (redundant with Vercel Speed Insights).
- **SW / never-stale untouched:** `app/sw.ts` + `build-sw.mjs` unchanged; the new
  Sentry async chunk rides the wholesale `.next/static` precache glob (content-hashed
  → CacheFirst, no data cached). Gates: `tsc` clean · 2493 vitest pass / 5 skip ·
  turbopack build no-OOM + SW emitted (293 precache entries) · isolated-headless smoke
  green (login renders, no app/Sentry chunk errors; the only failed requests are the
  two `/_vercel/*/script.js` beacons, which 307 on a local `next start` and resolve on
  Vercel).

**Acceptance still pending (preview deploy, real DSN):** confirm a thrown error still
reaches Sentry (locally `NEXT_PUBLIC_SENTRY_DSN` is unset, so the SDK inits but doesn't
send) and run a Lighthouse pass to capture the LCP delta (expected ~0.3–0.5 s pull-in
on Slow-4G, extrapolating PR8's −40 kB ≈ −0.4 s).


## Run: after PR11+PR11b -- lazy Sentry (hardened)

**Date:** 2026-06-12 17:43:49 UTC
**Env:** Local Supabase stack (55321), local prod build (`next start` :3000)
**Preset:** Lighthouse mobile — Slow-4G throttling (1.6 Mbps / 150 ms RTT), 4× CPU slowdown (Moto G Power emulation)
**Auth:** super_admin via `signInWithPassword` + `@supabase/ssr` cookie capture, injected via `extraHeaders`

| URL | Perf Score | FCP | LCP | TBT | CLS | Speed Index | TTI |
|-----|-----------|-----|-----|-----|-----|-------------|-----|
| `/dashboard/reports/guard/soundoff` | 78 | 2294 ms | 4284 ms | 117 ms | 0.000 | 5162 ms | 4295 ms |
| `/dashboard/reports/guard/soundoff/new` | 91 | 1212 ms | 3468 ms | 15 ms | 0.035 | 1212 ms | 5285 ms |
| `/dashboard/reports/guard/arrival` | 91 | 1206 ms | 3538 ms | 9 ms | 0.015 | 1206 ms | 5235 ms |
| `/dashboard/reports/guard/uir` | 86 | 1208 ms | 4140 ms | 18 ms | 0.016 | 1208 ms | 5397 ms |
| `/dashboard/reports/guard/uir/new` | 80 | 1206 ms | 5467 ms | 9 ms | 0.035 | 1206 ms | 5474 ms |

**Deferral failure modes (PR11b semantics):** errors thrown before the SDK is up
are buffered (cap 25) and replayed at init; the first uncaught error triggers an
immediate load (no idle wait); a failed SDK fetch retries on the next trigger;
events thrown while offline queue in IndexedDB and flush on reconnect
(makeBrowserOfflineTransport). Replayed events carry mechanism `generic`/
handled:true and lack pre-init breadcrumbs — expected, not a bug.


## Run: after PR12 — dashboard segment-chunk audit

**Date:** 2026-06-13 · **Branch:** `perf/dashboard-segment-audit` (off `main` incl. PR11b)
**Method:** `productionBrowserSourceMaps: true` (temporary) → `next build --turbopack`
→ `scripts/perf/attribute-chunk.mjs` (new, reusable) over each chunk unique to a
guard page (`…/guard/soundoff`) vs. the public `/login` + `/` pages.

First-Load JS is **unchanged from PR11** (no regression introduced): guard pages
263–272 kB, **shared 195 kB**.

**Tooling note (turbopack + Sentry):** maps are content-hashed *independently* of
their chunk (`9c13c45….js` → `259d848….js.map`), so attribution must read the
chunk's trailing `//# sourceMappingURL=` comment, not a sibling `<chunk>.js.map`.
The repo also resolves `source-map@0.6.1` transitively (synchronous API, no
`.with`). `attribute-chunk.mjs` handles both — see its header.

### Segment-only chunks (in the guard page, not in `/login` or `/`)

Four chunks distinguish a guard dashboard page from a public page. Top attributed
sources per chunk (raw mapped bytes, pre-gzip):

**`9c13c45….js` — 70 kB — the dashboard segment shared chunk**

| Bytes | %    | Source |
|------:|-----:|--------|
| 20546 | 29.7 | `next` (framework client runtime) |
|  5175 |  7.5 | `@supabase/ssr` (cookies) |
|  3926 |  5.7 | `cookie` |
|  2709 |  3.9 | `lucide-react` |
|  2363 |  3.4 | `@supabase/auth-js` (base64url) |
|  2276 |  3.3 | `lib/offline/idb.ts` |
|  1925 |  2.8 | `lib/offline/run-queue.ts` |
|  1805 |  2.6 | `components/nav/SidebarShell.tsx` |
|  1609 |  2.3 | `lib/offline/queue.ts` |
|  1567 |  2.3 | `lib/storage/upload-photo-xhr.ts` |
|  1531 |  2.2 | `lib/offline/seed-readers.ts` |
|  1505 |  2.2 | `lib/offline/register-handlers.ts` |
|  1087 |  1.6 | `components/nav/NavGroup.tsx` |
|  1040 |  1.5 | `components/offline/QueuePendingBadge.tsx` |
|   898 |  1.3 | `lib/employee-statuses.ts` |

→ framework + Supabase browser client + offline queue + nav. **All guard-core.**

**`c21738be….js` — 36 kB:** `sonner` 96.6% (+ `lib/forms/draft-storage.ts`).
**`81ebb32….js` — 27 kB:** `tailwind-merge` 98.1% + `clsx` (the `cn()` util).
**`e4f751a….js` — 26 kB:** the guard soundoff **page's own** code — `SessionRow`
40.6%, `SearchableSelect`, `GuardSoundoffFilters`, `FlashToast`, `TamperRiskBadge`.

### Lucide verdict (closes the program's open question)

`lucide-react` lands as a **single consolidated 2.7 kB entry** in the segment
chunk — not a per-icon explosion. Next's built-in `optimizePackageImports`
(default for `lucide-react`) is already doing its job. **No-op — no action.**

### Relocation result — DisplayPrefsProvider STAYS (no-op)

The one pre-identified relocation candidate was `DisplayPrefsProvider` (move from
`app/dashboard/layout.tsx` to `app/dashboard/admin/layout.tsx` if every consumer
were admin-only). It fails **both** gate conditions:

- **Rule (a) — admin-only consumers: FAILS.** `useDisplayPrefs` is called by
  `components/reports/ManhoursDeviationView.tsx`, which renders on
  `app/dashboard/supervisors-portal/manhour-deviation/` and
  `app/dashboard/reports/securityassistant/{mcdonalds,planet-sports}/manhour-deviation/`
  — all **outside** `/dashboard/admin/*`. Moving the provider would silently
  regress those non-admin pages' density to the context default (`'comfortable'`;
  the context has a sane default so it wouldn't crash — it would quietly misbehave).
- **Rule (b) — ≥3 kB attributed: FAILS.** `DisplayPrefsProvider` doesn't even
  appear in the 70 kB segment chunk's top-40 — it's a tiny client context provider
  (well under 3 kB), and `getDisplayPrefs()` is `server-only` (zero client bytes).

So no module moved. The durable deliverable of this PR is the attribution script.

### Decomposition track close-out

After PR8–PR12 the shared bundle is the Next/React framework floor (~195 kB) and
the dashboard segment chunk is irreducibly guard-needed code (framework, Supabase
browser client, offline queue, nav, the `sonner` toast, the `tailwind-merge`
`cn()` util). No further relocation candidates remain; future guard First-Load
wins must come from feature work (e.g. §11 cold-open forms), not bundle surgery.

---

## Run: after PR1 (§11 cold-open mechanism + UIR proving slice) — guard routes flat

**What this PR adds:** one allowlisted `NetworkFirst` SW rule (`offline-form-shells`),
a pure `choosePickerPool` helper (`lib/offline/offline-hydration.ts`), an IndexedDB
identity record + reader (`lib/offline/identity.ts`) seeded online by the existing
picker seeder, and role-filtered hard-nav cold-open links on the `/offline` hub.
Nothing new is imported into the guard form bundles — the cold-open machinery is
service-worker-side + client IndexedDB.

**No-regression signal (from `npm run build --turbopack`, this branch vs the PR12
shared-floor baseline above):**

| Route | First Load JS | Δ vs PR12 baseline |
|---|---|---|
| Shared by all (framework floor) | 195 kB | **0** (flat) |
| `/dashboard/reports/guard/uir/new` | 272 kB | flat (within build noise) |
| `/dashboard/reports/guard/uir` | 263 kB | flat |
| `/dashboard/reports/guard/arrival` | 265 kB | flat |
| `/offline` | 172 kB First Load · **5.45 kB** route (was 5.08 kB) | **+0.37 kB route** (adds `cold-open-forms` zero-import data + `visibleColdOpenForms` + the `getCachedIdentity` IDB reader) |

The guard online critical path is **byte-flat**: the shared 195 kB framework floor
is unchanged and no guard route pulled new code. The only First-Load delta is the
`/offline` hub (+0.37 kB), which is off the guard critical path (precached fallback,
not a navigated guard route). The SW worker gained one rule; `public/sw.js` carries
`offline-form-shells` + the allowlisted `/dashboard/reports/guard/uir/new` literal,
and `/offline` is still precached (304 entries).

**Lighthouse mobile harness (Slow-4G / 4× CPU):** NOT re-run here. The full
`scripts/perf/lighthouse-baseline.mjs` harness requires the live local Supabase
stack + a prod server + an authenticated guard session (see "How to re-run"), and
the cold-open behavior itself can only be exercised on a Vercel preview / installed
PWA (the SW is disabled in `next dev`). It is therefore the owner's authed-preview
step, paired with the PR smoke checklist. Since §11 adds zero bytes to the guard
online path (table above), guard Perf/LCP are expected within run-to-run variance
of the PR12 baseline; if the owner's preview run shows any guard route regressing
beyond variance, STOP and investigate before merge.

---

## Run: after PR2 (§11 cold-open — guard soundoff + 10 static SA/supervisor forms) — guard routes flat

**What this PR adds:** the cold-open allowlist grows from 1 → 12 forms (zero-import
data only); `prescribedHours` is seeded into the IDB identity from IDOF; per-form
offline hardening reuses the existing `useOnlineStatus` / `choosePickerPool` /
`getCachedIdentity` / `idbGetAll` primitives already in the shared bundle (no new
deps). `DetachmentPicker` gains a `clientScoped` flag + `onSelectedChange`;
`GuardPicker` prefers the IDB employee cache offline; the `/offline` hub groups
links by portal. No submit/queue code (handlers already registered).

**No-regression signal (from `npm run build --turbopack`, this branch):**

| Route | First Load JS | Δ vs PR1 |
|---|---|---|
| Shared by all (framework floor) | 196 kB | +1 kB (build noise — no new shared dep) |
| `/dashboard/reports/guard/uir/new` | 273 kB | +1 kB (selectedDet/onSelectedChange — within noise) |
| `/dashboard/reports/guard/soundoff/new` | 269 kB | flat |
| `/dashboard/reports/securityassistant/mcdonalds/inspection/new` | 274 kB | n/a (SA route, off guard path) |
| `/dashboard/reports/securityassistant/soundoff/new` | 268 kB | n/a (SA route) |
| `/offline` | 173 kB First Load · **5.89 kB** route (was 5.45 kB) | **+0.44 kB route** (portal grouping + the 12-entry allowlist data) |

The guard online critical path stays **byte-flat**: the only meaningful First-Load
delta is the `/offline` hub (+0.44 kB), which is off the guard critical path
(precached fallback). The new per-form offline logic reuses primitives already
present in the bundle, so the form routes don't pull new code. `public/sw.js`
(gitignored) carries `offline-form-shells` + `ExpirationPlugin(maxEntries:16)` +
**all 12** allowlisted path literals, and `/offline` is still precached (304 entries).

**Lighthouse mobile harness (Slow-4G / 4× CPU):** NOT re-run here — same rationale
as PR1 (needs the live local stack + prod server + an authed guard session; cold-open
itself only exercises on a Vercel preview / installed PWA since the SW is off in
`next dev`). It is the owner's authed-preview step, paired with the PR2 smoke
checklist. §11 PR2 adds zero bytes to the guard online path (table above), so guard
Perf/LCP are expected within run-to-run variance; if the owner's preview run shows a
guard route regressing beyond variance, STOP and investigate before merge.

---

## Run: after PR3 (§11 cold-open — 2 parameterized supervisor forms) — guard routes flat

**What this PR adds:** the cold-open allowlist grows 12 → 14 (augmentation + guard-mounting,
zero-import data only); `CachedIdentity` gains `assignedDetachments` (the supervisor's
assigned detachments, seeded online from `detachment_supervisors`, mirroring the
`requireSupervisorOrAdmin` membership gate); a new precached-hub-only component
`OfflineSupervisorReports` renders a detachment picker → hard-nav to `…/<form>/new?det=<id>`;
a pure helper `cachedDetIds` badges which detachments have a cached shell. The SW
`offline-form-shells` cache cap rises 16 → 64 (parameterized forms cache one entry per
`?det=` variant — NetworkFirst keys on the full URL). **No form-client changes** — both
forms already use the offline-aware `EmployeePicker` (IDB roster fallback) and
`submitWithOfflineFallback`, so roster + offline submit were already handled by PR2 infra.

**No-regression signal (from `npm run build`, this branch):**

| Route | First Load JS | Δ vs PR2 |
|---|---|---|
| Shared by all (framework floor) | 196 kB | flat |
| `/dashboard/reports/guard/uir/new` | 273 kB | flat |
| `/dashboard/reports/guard/soundoff/new` | 269 kB | flat |
| `/dashboard/supervisors-portal/daily-reports/augmentation/new` | (server-rendered) | flat (no client change) |
| `/dashboard/supervisors-portal/daily-reports/guard-mounting/new` | (server-rendered) | flat (no client change) |
| `/offline` | 175 kB First Load · **8.13 kB** route (was 5.89 kB) | **+2.24 kB route** (the picker component + `cachedDetIds`) |

The guard online critical path stays **byte-flat**: the only First-Load delta is the
`/offline` hub (+2.24 kB route / 173→175 kB), which is off the guard critical path
(precached fallback) and only loads the supervisor picker for users whose cached role
has a parameterized form. No new shared deps. `public/sw.js` (gitignored) now carries
`offline-form-shells` + `ExpirationPlugin({ maxEntries: 64 })` + **all 14** allowlisted
path literals (incl. the 2 supervisor daily-report paths), and `/offline` is still
precached (305 entries).

**Lighthouse mobile harness:** NOT re-run here — same rationale as PR1/PR2 (needs the
live local stack + prod server + an authed session; cold-open only exercises on a Vercel
preview / installed PWA since the SW is off in `next dev`). §11 PR3 adds zero bytes to the
guard online path (table above), so guard Perf/LCP are expected within run-to-run variance.
The owner's authed-preview smoke (PR body checklist) covers the offline cold-open behavior
for a supervisor (+ confirming an operational page cold-opened offline still bounces to the
hub — never-stale intact).
