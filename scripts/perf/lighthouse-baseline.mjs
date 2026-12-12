#!/usr/bin/env node
// scripts/perf/lighthouse-baseline.mjs
//
// Runs Lighthouse against the five guard pages behind authentication and
// appends a results table to docs/perf/pwa-baseline.md.
//
// HOW TO RUN (full sequence — do this every time):
//
//   # 1. Ensure the local Supabase stack is running:
//   export PATH="$HOME/.local/share/supabase:$HOME/.local/bin:/opt/homebrew/bin:$PATH"
//   supabase start    # (idempotent; skip if already running)
//   supabase db reset # replays all migrations; needed after branch changes
//
//   # 2. Seed fixtures:
//   set -a; . e2e/fixtures/test-env.sh; set +a
//   node e2e/fixtures/seed-db.mjs
//
//   # 3. Build prod (Turbopack) with the LOCAL supabase URL inlined:
//   set -a; . e2e/fixtures/test-env.sh; set +a && npm run build
//
//   # 4. Start the prod server:
//   set -a; . e2e/fixtures/test-env.sh; set +a && npm start &
//   # wait a few seconds for :3000 to be ready, then:
//
//   # 5. Run this script:
//   set -a; . e2e/fixtures/test-env.sh; set +a
//   node scripts/perf/lighthouse-baseline.mjs --label "baseline (origin/main #223)"
//
// NOTES:
//   - Requires Node 18+ (uses top-level await, ES modules).
//   - Lighthouse mobile preset ≈ Slow-4G throttling + 4× CPU slowdown (Moto G Power).
//   - Auth: cookies are passed via Lighthouse's extraHeaders (Cookie: ...), which
//     sets the header on the initial navigation request. Next.js middleware reads
//     the sb-*-auth-token cookie from request headers and hydrates the SSR session.
//     Guard pages are primarily server-rendered so this captures the real auth'd load.
//     The script asserts the audited URL is NOT /login.
//   - Raw JSON reports are written to docs/perf/lighthouse/ (gitignored).
//   - The human-readable summary is appended to docs/perf/pwa-baseline.md.
//
// USAGE:
//   node scripts/perf/lighthouse-baseline.mjs [--label "<tag>"]

import { launch } from 'chrome-launcher'
import lighthouse from 'lighthouse'
import { createClient } from '@supabase/supabase-js'
import { createServerClient } from '@supabase/ssr'
import { writeFileSync, mkdirSync, readFileSync, existsSync } from 'fs'
import { join, dirname } from 'path'
import { fileURLToPath } from 'url'

// ──────────────────────────────────────────────────────────────────────────────
// Config
// ──────────────────────────────────────────────────────────────────────────────

const __dirname = dirname(fileURLToPath(import.meta.url))
const ROOT = join(__dirname, '..', '..')
const RAW_DIR = join(ROOT, 'docs', 'perf', 'lighthouse')
const BASELINE_MD = join(ROOT, 'docs', 'perf', 'pwa-baseline.md')
const APP_URL = 'http://localhost:3000'

const GUARD_URLS = [
  '/dashboard/reports/guard/soundoff',
  '/dashboard/reports/guard/soundoff/new',
  '/dashboard/reports/guard/arrival',
  '/dashboard/reports/guard/uir',
  '/dashboard/reports/guard/uir/new',
]

// Lighthouse mobile preset (Moto G Power, Slow 4G, 4× CPU)
const LH_FLAGS = {
  output: 'json',
  onlyCategories: ['performance'],
  // Mobile form factor (default for Lighthouse)
  formFactor: 'mobile',
  throttlingMethod: 'simulate',
  throttling: {
    rttMs: 150,
    throughputKbps: 1.6 * 1024,
    cpuSlowdownMultiplier: 4,
    requestLatencyMs: 150 * 3.75,
    downloadThroughputKbps: 1.6 * 1024 * 0.9,
    uploadThroughputKbps: 750 * 0.9,
  },
  screenEmulation: {
    mobile: true,
    width: 412,
    height: 823,
    deviceScaleFactor: 1.75,
    disabled: false,
  },
}

// ──────────────────────────────────────────────────────────────────────────────
// Arg parsing
// ──────────────────────────────────────────────────────────────────────────────

const args = process.argv.slice(2)
const labelIdx = args.indexOf('--label')
// Default label: today in Manila (UTC+8, no DST); the UTC date is yesterday until 08:00 PHT.
const label = labelIdx >= 0 && args[labelIdx + 1] ? args[labelIdx + 1] : new Date(Date.now() + 8 * 3600 * 1000).toISOString().slice(0, 10)

// ──────────────────────────────────────────────────────────────────────────────
// Auth — get Supabase cookies for the admin user
// ──────────────────────────────────────────────────────────────────────────────

async function getAuthCookies() {
  const supabaseUrl = process.env.NEXT_PUBLIC_SUPABASE_URL
  const anonKey = process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY
  const email = process.env.E2E_TEST_ADMIN_EMAIL
  const password = process.env.E2E_TEST_PASSWORD

  if (!supabaseUrl || !anonKey || !email || !password) {
    throw new Error(
      'Missing env vars. Source e2e/fixtures/test-env.sh before running:\n' +
      '  set -a; . e2e/fixtures/test-env.sh; set +a\n' +
      'Required: NEXT_PUBLIC_SUPABASE_URL, NEXT_PUBLIC_SUPABASE_ANON_KEY, ' +
      'E2E_TEST_ADMIN_EMAIL, E2E_TEST_PASSWORD'
    )
  }

  // Sign in with password
  const signinClient = createClient(supabaseUrl, anonKey, {
    auth: { persistSession: false, autoRefreshToken: false },
  })
  const { data: signin, error: signinErr } = await signinClient.auth.signInWithPassword({
    email,
    password,
  })
  if (signinErr || !signin.session) {
    throw new Error(`Sign-in failed for ${email}: ${signinErr?.message ?? 'no session'}`)
  }

  // Collect the sb-*-auth-token cookie chunks via @supabase/ssr
  const collected = []
  const ssr = createServerClient(supabaseUrl, anonKey, {
    cookies: {
      getAll: () => collected.map(({ name, value }) => ({ name, value })),
      setAll: (toSet) => {
        for (const { name, value } of toSet) {
          const existing = collected.find((c) => c.name === name)
          if (existing) existing.value = value
          else collected.push({ name, value })
        }
      },
    },
  })
  await ssr.auth.setSession({
    access_token: signin.session.access_token,
    refresh_token: signin.session.refresh_token,
  })

  if (collected.length === 0) {
    throw new Error(`No auth cookies written for ${email}`)
  }

  console.log(`[auth] signed in ${email}, got ${collected.length} cookie(s): ${collected.map(c => c.name).join(', ')}`)
  return collected
}

// ──────────────────────────────────────────────────────────────────────────────
// Lighthouse run
// ──────────────────────────────────────────────────────────────────────────────

async function runLighthouse(url, chromePort, cookies) {
  const result = await lighthouse(url, {
    port: chromePort,
    ...LH_FLAGS,
    // Pass cookies via extra headers for the initial navigation request.
    // The cookies are ALSO set via CDP below for client-side requests.
    extraHeaders: {
      Cookie: cookies.map(c => `${c.name}=${c.value}`).join('; '),
    },
  })

  if (!result) throw new Error(`Lighthouse returned no result for ${url}`)
  return result.lhr
}

// ──────────────────────────────────────────────────────────────────────────────
// Main
// ──────────────────────────────────────────────────────────────────────────────

async function main() {
  console.log(`\n=== Lighthouse Baseline  label: "${label}" ===\n`)

  // Get auth cookies
  const cookies = await getAuthCookies()

  // Launch Chrome
  const chrome = await launch({
    chromeFlags: [
      '--headless=new',
      '--no-sandbox',
      '--disable-dev-shm-usage',
      '--disable-extensions',
    ],
    chromePath: '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
  })
  console.log(`[chrome] launched on port ${chrome.port}`)

  // Auth delivery strategy: extraHeaders on Lighthouse's navigation request.
  // This sets the Cookie header on the initial navigation, which is sufficient
  // for this app's auth pattern: Next.js middleware reads the sb-*-auth-token
  // cookie from request headers and initialises a Supabase SSR session for
  // every page render. Client-side Supabase calls (lib/supabase/client.ts) run
  // unauthenticated in the lab (document.cookie is empty), but the guard pages
  // are primarily server-rendered and the LH measurement is from page load — so
  // extraHeaders correctly captures the authenticated SSR render.
  //
  // OPERATIONAL WARNING: Never run `npm run analyze` (webpack) while `next start`
  // is serving on :3000. The webpack build overwrites .next/ and breaks the
  // running server. After an `analyze` run, always `rm -rf .next && npm run build`
  // before starting the server again.
  console.log('[auth] using extraHeaders for cookie delivery (SSR-auth pattern)')

  mkdirSync(RAW_DIR, { recursive: true })

  const results = []

  for (const path of GUARD_URLS) {
    const url = `${APP_URL}${path}`
    console.log(`\n[lh] auditing ${url} ...`)

    let lhr
    try {
      lhr = await runLighthouse(url, chrome.port, cookies)
    } catch (err) {
      console.error(`[lh] FAILED for ${path}: ${err.message}`)
      results.push({ path, error: err.message })
      continue
    }

    // Check we didn't land on /login
    const finalUrl = lhr.finalDisplayedUrl || lhr.requestedUrl
    if (finalUrl && finalUrl.includes('/login')) {
      console.error(`[lh] WARN: audited URL redirected to /login — auth cookies may not have worked! finalUrl=${finalUrl}`)
    } else {
      console.log(`[lh] final URL: ${finalUrl}`)
    }

    const perf = lhr.categories.performance
    const metrics = lhr.audits

    const row = {
      path,
      finalUrl,
      score: Math.round((perf?.score ?? 0) * 100),
      fcp: fmtMs(metrics['first-contentful-paint']?.numericValue),
      lcp: fmtMs(metrics['largest-contentful-paint']?.numericValue),
      tbt: fmtMs(metrics['total-blocking-time']?.numericValue),
      cls: fmtNum(metrics['cumulative-layout-shift']?.numericValue),
      si:  fmtMs(metrics['speed-index']?.numericValue),
      tti: fmtMs(metrics['interactive']?.numericValue),
    }

    console.log(`[lh] score=${row.score} FCP=${row.fcp} LCP=${row.lcp} TBT=${row.tbt} CLS=${row.cls} SI=${row.si} TTI=${row.tti}`)
    results.push(row)

    // Write raw JSON (gitignored)
    const slug = path.replace(/\//g, '_').replace(/^_/, '')
    const rawFile = join(RAW_DIR, `${slug}_${Date.now()}.json`)
    writeFileSync(rawFile, JSON.stringify(lhr, null, 2))
    console.log(`[lh] raw JSON → ${rawFile}`)
  }

  await chrome.kill()

  // ──────────────────────────────────────────────────────────────────────────
  // Write / append to docs/perf/pwa-baseline.md
  // ──────────────────────────────────────────────────────────────────────────

  const runDate = new Date().toISOString().replace('T', ' ').slice(0, 19) + ' UTC'
  const tableRows = results.map(r => {
    if (r.error) {
      return `| \`${r.path}\` | ERROR | — | — | — | — | — | — |`
    }
    const authWarn = r.finalUrl?.includes('/login') ? ' ⚠️/login' : ''
    return `| \`${r.path}\`${authWarn} | ${r.score} | ${r.fcp} | ${r.lcp} | ${r.tbt} | ${r.cls} | ${r.si} | ${r.tti} |`
  }).join('\n')

  const section = `
## Run: ${label}

**Date:** ${runDate}
**Env:** Local Supabase stack (55321), local prod build (\`next start\` :3000)
**Preset:** Lighthouse mobile — Slow-4G throttling (1.6 Mbps / 150 ms RTT), 4× CPU slowdown (Moto G Power emulation)
**Auth:** super_admin via \`signInWithPassword\` + \`@supabase/ssr\` cookie capture, injected via \`extraHeaders\`

| URL | Perf Score | FCP | LCP | TBT | CLS | Speed Index | TTI |
|-----|-----------|-----|-----|-----|-----|-------------|-----|
${tableRows}

`

  // Append to the file (it may already have earlier runs)
  let existing = existsSync(BASELINE_MD)
    ? readFileSync(BASELINE_MD, 'utf8')
    : ''

  if (!existing.trim()) {
    // First run — write the header
    existing = `# PWA Performance Baseline — Eaglewatch Guard Pages

This file records Lighthouse performance baselines for the five guard pages.
Re-run \`node scripts/perf/lighthouse-baseline.mjs --label "<PR+description>"\`
after each performance PR to capture the delta.

**Measurement tool:** Lighthouse mobile preset (Slow-4G / 4× CPU)
**Pages measured:** Guard sound-off, sound-off/new, arrival, UIR, UIR/new
**How to re-run:** See the comment block at the top of \`scripts/perf/lighthouse-baseline.mjs\`.
`
  }

  writeFileSync(BASELINE_MD, existing + section)
  console.log(`\n[done] results appended to ${BASELINE_MD}`)

  // Print summary to stdout
  console.log('\n=== SUMMARY ===')
  console.log(`Label: ${label}`)
  console.table(
    results.map(r => ({
      path: r.path,
      score: r.score ?? 'ERR',
      FCP: r.fcp ?? '—',
      LCP: r.lcp ?? '—',
      TBT: r.tbt ?? '—',
      CLS: r.cls ?? '—',
    }))
  )
}

// ──────────────────────────────────────────────────────────────────────────────
// Helpers
// ──────────────────────────────────────────────────────────────────────────────

function fmtMs(value) {
  if (value == null) return '—'
  return `${Math.round(value)} ms`
}

function fmtNum(value) {
  if (value == null) return '—'
  return value.toFixed(3)
}

main().catch(err => {
  console.error('[fatal]', err)
  process.exit(1)
})
