#!/usr/bin/env node
// scripts/perf/ttfb-ab.mjs
//
// Time-to-first-byte harness for AUTHENTICATED pages, with an interleaved A/B
// mode for comparing two builds.
//
// Why this exists: PRs #993 and #1002 cut the authed TTFB floor, but every
// sample was taken as an ADMIN. The guard-role shell had never been measured,
// because the one guard fixture on prod is bounced by the accessibility gate in
// middleware before the dashboard shell renders (see --unblock-accessibility).
//
// ─── HOW TO RUN ──────────────────────────────────────────────────────────────
//
//   # 1. Build + serve the BASELINE (e.g. main) from one worktree:
//   cd .worktrees/foundation && npm run build
//   TRAINING_GATE_COOKIE_SECRET=ttfb-local npx next start -p 4021 &
//
//   # 2. Build + serve the BRANCH from this worktree:
//   npm run build
//   TRAINING_GATE_COOKIE_SECRET=ttfb-local npx next start -p 4022 &
//
//   # 3. Run:
//   node scripts/perf/ttfb-ab.mjs \
//     --a http://localhost:4021 --a-label main \
//     --b http://localhost:4022 --b-label branch \
//     --user guard-fixture@example.com \
//     --preset guard --unblock-accessibility \
//     --attach-detachment f1f09e94-d8ce-4ca3-838b-998e0d444899
//
// ⚠️ WITHOUT --attach-detachment the /dashboard/training number is OPTIMISTIC
//    and not comparable to the baseline in docs/perf/guard-shell-ttfb.md — the
//    fixture has no detachment at rest, so the curriculum-assignment queries
//    short-circuit. See attachDetachment() below. Every other page in the guard
//    preset is unaffected.
//
// Single-build mode (just capture numbers): pass only --a.
//
// ⚠️ TRAINING_GATE_COOKIE_SECRET must be set on BOTH servers. `next start` runs
//    with NODE_ENV=production, and lib/training/gate-cookie.ts disables the
//    signed-verdict cache outright when no secret is configured in production.
//    Without it, every sample re-runs training_gate_inputs() and you are
//    measuring a cookie-cold path that real prod traffic does not pay.
//
// ─── WHY A REAL GOTRUE SESSION, NOT AN IMPERSONATION TOKEN ───────────────────
//
// lib/impersonation/jwt.ts mints an HS256 token, but lib/supabase/middleware.ts
// verifies ES256 in-process against a static JWKS. An HS256 token fails local
// verification and falls back to a network call to the auth service, adding a
// round trip to EVERY sample. So we mint a genuine session the way
// e2e/fixtures/global-setup.ts and scripts/perf/lighthouse-baseline.mjs do, via
// magic-link + verifyOtp (the fixture has no password on file).
//
// ⚠️ Token material never leaves this process. Nothing here prints an access
//    token, a refresh token, or a cookie VALUE — only cookie NAMES, URLs, status
//    codes and timings.
//
// USAGE
//   --a <url>                  base URL of build A            (required)
//   --b <url>                  base URL of build B            (optional)
//   --a-label / --b-label      names for the report           (default A / B)
//   --user <email>             account to sign in as          (required)
//   --preset guard|admin       page set to measure
//   --pages <p1,p2,...>        explicit page list (overrides --preset)
//   --rounds <n>               kept samples per page per side (default 15)
//   --warmup <n>               discarded warm-up rounds       (default 8)
//   --attach-detachment <id>   borrow a detachment for the fixture's employee
//                              row for the duration of the run, then set it
//                              back to NULL in a finally block. REQUIRED for a
//                              trustworthy /dashboard/training number.
//   --unblock-accessibility    stamp profiles.last_accessibility_at fresh for
//                              the duration of the run, then RESTORE the exact
//                              prior value in a finally block
//   --keep-cookies             carry Set-Cookie between samples (steady state,
//                              training-gate verdict warm). Default is to reset
//                              to auth-only every sample = first-load worst case
//   --out <path>               also write a markdown report here
//   --bootstrap <n>            bootstrap resamples for P(faster) (default 10000)

import { createClient } from '@supabase/supabase-js'
import { createServerClient } from '@supabase/ssr'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { readFileSync, writeFileSync, existsSync, mkdtempSync, rmSync } from 'node:fs'
import { join, dirname } from 'node:path'
import { tmpdir } from 'node:os'
import { fileURLToPath } from 'node:url'

const execFileAsync = promisify(execFile)
const __dirname = dirname(fileURLToPath(import.meta.url))
const ROOT = join(__dirname, '..', '..')

// ── env ──────────────────────────────────────────────────────────────────────
// Plain node does not load .env.local the way `next` does.
function loadEnvLocal() {
  const path = join(ROOT, '.env.local')
  if (!existsSync(path)) return
  for (const raw of readFileSync(path, 'utf8').split('\n')) {
    const line = raw.trim()
    if (!line || line.startsWith('#')) continue
    const eq = line.indexOf('=')
    if (eq <= 0) continue
    const key = line.slice(0, eq).trim()
    if (process.env[key] !== undefined) continue
    let value = line.slice(eq + 1).trim()
    if (
      (value.startsWith('"') && value.endsWith('"')) ||
      (value.startsWith("'") && value.endsWith("'"))
    ) {
      value = value.slice(1, -1)
    }
    process.env[key] = value
  }
}
loadEnvLocal()

// ── args ─────────────────────────────────────────────────────────────────────
const argv = process.argv.slice(2)
const flag = (name, fallback = null) => {
  const i = argv.indexOf(`--${name}`)
  return i >= 0 && argv[i + 1] && !argv[i + 1].startsWith('--') ? argv[i + 1] : fallback
}
const has = (name) => argv.includes(`--${name}`)

const BASE_A = flag('a')
const BASE_B = flag('b')
const LABEL_A = flag('a-label', 'A')
const LABEL_B = flag('b-label', 'B')
const EMAIL = flag('user')
const ROUNDS = Number(flag('rounds', '15'))
const WARMUP = Number(flag('warmup', '8'))
const BOOTSTRAP = Number(flag('bootstrap', '10000'))
const KEEP_COOKIES = has('keep-cookies')
const UNBLOCK = has('unblock-accessibility')
const ATTACH_DETACHMENT = flag('attach-detachment')
const OUT = flag('out')

const PRESETS = {
  guard: [
    '/login',                       // unauthed control — should not move
    '/dashboard/reports/guard',
    '/dashboard/documents',
    '/dashboard/training',
    '/dashboard/notifications',
    '/dashboard/settings',
  ],
  admin: [
    '/login',
    '/dashboard/admin',
    '/dashboard/admin/human-resources/employees',
    '/dashboard/admin/clients/detachments',
  ],
}
const PAGES = flag('pages')
  ? flag('pages').split(',').map((p) => p.trim()).filter(Boolean)
  : PRESETS[flag('preset', 'guard')] ?? PRESETS.guard

if (!BASE_A || !EMAIL) {
  console.error('Usage: node scripts/perf/ttfb-ab.mjs --a <url> [--b <url>] --user <email> [--preset guard|admin]')
  process.exit(1)
}

const SUPABASE_URL = process.env.NEXT_PUBLIC_SUPABASE_URL
const ANON_KEY = process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY
const SERVICE_KEY = process.env.SUPABASE_SERVICE_ROLE_KEY
if (!SUPABASE_URL || !ANON_KEY || !SERVICE_KEY) {
  console.error('Missing NEXT_PUBLIC_SUPABASE_URL / NEXT_PUBLIC_SUPABASE_ANON_KEY / SUPABASE_SERVICE_ROLE_KEY (.env.local).')
  process.exit(1)
}

const admin = createClient(SUPABASE_URL, SERVICE_KEY, {
  auth: { persistSession: false, autoRefreshToken: false },
})

// ── the accessibility gate ───────────────────────────────────────────────────
//
// middleware.ts bounces any non-admin whose profiles.last_accessibility_at is
// missing or older than 15 days off every /dashboard URL, so a stale fixture
// can never reach the shell. e2e/fixtures/seed-db.mjs stamps its supervisor
// fixture fresh for exactly this reason; prod fixtures were never maintained.
//
// Stamp it fresh for the run and put the ORIGINAL value back in a finally
// block — while it is bumped, the admin Accessibility queue is short by one.
async function unblockAccessibility(userId) {
  const { data, error } = await admin
    .from('profiles').select('last_accessibility_at').eq('id', userId).single()
  if (error) throw new Error(`could not read last_accessibility_at: ${error.message}`)
  const original = data.last_accessibility_at
  const { error: upErr } = await admin
    .from('profiles')
    .update({ last_accessibility_at: new Date().toISOString() })
    .eq('id', userId)
  if (upErr) throw new Error(`could not stamp last_accessibility_at: ${upErr.message}`)
  console.log(`[gate] last_accessibility_at ${original} -> now (WILL BE RESTORED)`)
  return async () => {
    const { error: reErr } = await admin
      .from('profiles').update({ last_accessibility_at: original }).eq('id', userId)
    if (reErr) {
      console.error(`\n!!! RESTORE FAILED — set profiles.last_accessibility_at back to ${original} for ${userId} by hand: ${reErr.message}`)
      process.exitCode = 1
      return
    }
    console.log(`[gate] restored last_accessibility_at = ${original}`)
  }
}

// ── the detachment gate on /dashboard/training ───────────────────────────────
//
// The prod guard fixture is a training-only office record with a NULL
// detachment_id (employee_type='office' + status='office_staff' — the one pair
// lib/employee-statuses.ts excludes from every operational status set, so the
// fixture cannot leak into a roster, a headcount, or an AWOL sweep).
//
// The cost: lib/training/assignment.ts:fetchAssignmentContext SHORT-CIRCUITS
// when there is no detachment, no client and no position —
//
//     if (!detachmentId && !clientId && positions.length === 0) return …
//
// — skipping both training_curriculum_assignments queries, and
// app/dashboard/training/loader.ts skips its detachment-name lookup too. So a
// detachment-less fixture measures /dashboard/training on a path NO REAL GUARD
// TAKES, and reports it faster than it is. The -54% in
// docs/perf/guard-shell-ttfb.md was measured WITH a detachment.
//
// Borrow one for the duration of the run and put NULL back in a finally block,
// exactly as unblockAccessibility() does. While it is attached the fixture is
// visible on that detachment's panel (panel-data.ts filters a site's roster by
// NOT IN(EMPLOYEE_INACTIVE_STATUSES) only, which does not exclude office_staff)
// — which is precisely why this is opt-in per run and never the resting state.
async function attachDetachment(userId, detachmentId) {
  const { data: emp, error } = await admin
    .from('employees').select('id, detachment_id').eq('user_id', userId).single()
  if (error) throw new Error(`could not read the fixture's employee row: ${error.message}`)
  if (emp.detachment_id) {
    throw new Error(
      `fixture employee ${emp.id} already has detachment_id=${emp.detachment_id}; ` +
      `refusing to overwrite it (drop --attach-detachment, or clear it by hand first)`,
    )
  }
  const { error: upErr } = await admin
    .from('employees').update({ detachment_id: detachmentId }).eq('id', emp.id)
  if (upErr) throw new Error(`could not attach detachment: ${upErr.message}`)
  console.log(`[gate] employees.detachment_id NULL -> ${detachmentId} (WILL BE RESTORED)`)
  return async () => {
    const { error: reErr } = await admin
      .from('employees').update({ detachment_id: null }).eq('id', emp.id)
    if (reErr) {
      console.error(`\n!!! RESTORE FAILED — set employees.detachment_id back to NULL for ${emp.id} by hand: ${reErr.message}`)
      process.exitCode = 1
      return
    }
    console.log('[gate] restored employees.detachment_id = NULL')
  }
}

// ── session ──────────────────────────────────────────────────────────────────
//
// generateLink (service role) -> verifyOtp (anon) -> setSession through
// @supabase/ssr so the chunked sb-<ref>-auth-token cookies are produced by the
// same code the app reads them with. `type: 'email'` is correct here;
// 'magiclink' errors.
async function mintSessionCookies(email) {
  const { data: link, error: linkErr } = await admin.auth.admin.generateLink({
    type: 'magiclink', email,
  })
  if (linkErr || !link?.properties?.hashed_token) {
    throw new Error(`generateLink failed for ${email}: ${linkErr?.message ?? 'no hashed_token'}`)
  }
  const anon = createClient(SUPABASE_URL, ANON_KEY, {
    auth: { persistSession: false, autoRefreshToken: false },
  })
  const { data: verified, error: otpErr } = await anon.auth.verifyOtp({
    token_hash: link.properties.hashed_token, type: 'email',
  })
  if (otpErr || !verified?.session) {
    throw new Error(`verifyOtp failed for ${email}: ${otpErr?.message ?? 'no session'}`)
  }

  const collected = []
  const ssr = createServerClient(SUPABASE_URL, ANON_KEY, {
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
    access_token: verified.session.access_token,
    refresh_token: verified.session.refresh_token,
  })
  if (collected.length === 0) throw new Error(`no auth cookies produced for ${email}`)

  // Names only — never values.
  console.log(`[auth] session for ${email}: ${collected.length} cookie(s) [${collected.map((c) => c.name).join(', ')}]`)
  return { cookies: collected, userId: verified.session.user.id }
}

// ── sampling ─────────────────────────────────────────────────────────────────
const tmp = mkdtempSync(join(tmpdir(), 'ttfb-'))
const HEADER_DUMP = join(tmp, 'headers.txt')

function cookieHeader(map) {
  return [...map.entries()].map(([n, v]) => `${n}=${v}`).join('; ')
}

/** One request. Returns { ttfbMs, status, location } and merges Set-Cookie into `map`. */
async function sample(base, path, map) {
  let stdout
  try {
    ;({ stdout } = await execFileAsync('curl', [
      '-s', '-o', '/dev/null',
      '-D', HEADER_DUMP,
      '--max-time', '60',
      '-H', 'Accept: text/html',
      '-b', cookieHeader(map),
      '-w', '%{time_starttransfer} %{http_code}',
      `${base}${path}`,
    ], { maxBuffer: 1024 * 1024 }))
  } catch (e) {
    // execFile puts the ENTIRE argv on the thrown error (.message AND .cmd),
    // and argv carries `-b <the session cookie>`. Letting that propagate dumps
    // a live access token + refresh token into the terminal — which is exactly
    // what the "token material never leaves this process" note at the top of
    // this file promises does not happen. Re-throw without the argv.
    const err = new Error(`curl failed for ${base}${path} (exit ${e.code ?? '?'})`)
    err.code = e.code
    throw err
  }

  const [t, code] = stdout.trim().split(/\s+/)
  const headers = readFileSync(HEADER_DUMP, 'utf8')

  let location = null
  for (const line of headers.split('\n')) {
    const m = /^location:\s*(.+)$/i.exec(line.trim())
    if (m) location = m[1].trim()
    const sc = /^set-cookie:\s*([^=]+)=([^;]*)/i.exec(line.trim())
    if (sc) map.set(sc[1].trim(), sc[2])
  }
  return { ttfbMs: Number(t) * 1000, status: Number(code), location }
}

/** A redirect means we never rendered the page — the numbers would be a lie. */
function assertRendered(label, path, r) {
  if (r.status >= 300 && r.status < 400) {
    throw new Error(
      `[${label}] ${path} -> ${r.status} ${r.location ?? ''}\n` +
      `  The page did not render. If this is /accessibility/new the guard fixture is\n` +
      `  still gate-blocked — re-run with --unblock-accessibility.`
    )
  }
  if (r.status !== 200) throw new Error(`[${label}] ${path} -> HTTP ${r.status}`)
}

// ── stats ────────────────────────────────────────────────────────────────────
const median = (xs) => {
  const s = [...xs].sort((a, b) => a - b)
  const m = s.length >> 1
  return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2
}

/** Bootstrap P(median(b) < median(a)). A single-pass median comparison lies —
 *  #1002's first run read employees-list as "flat" purely from warm-up drift. */
function pFaster(a, b, iters) {
  if (!a.length || !b.length) return null
  let wins = 0
  const draw = (xs) => {
    const out = new Array(xs.length)
    for (let i = 0; i < xs.length; i++) out[i] = xs[(Math.random() * xs.length) | 0]
    return out
  }
  for (let i = 0; i < iters; i++) if (median(draw(b)) < median(draw(a))) wins++
  return wins / iters
}

// ── run ──────────────────────────────────────────────────────────────────────
async function main() {
  const { cookies, userId } = await mintSessionCookies(EMAIL)
  const authPairs = cookies.map((c) => [c.name, c.value])

  // Collected as we go, unwound in reverse in the finally. Pushing each one
  // BEFORE the next setup runs is what makes a failure in the second borrow
  // still put the first one back.
  const restores = []

  try {
    if (UNBLOCK) restores.push(await unblockAccessibility(userId))
    if (ATTACH_DETACHMENT) restores.push(await attachDetachment(userId, ATTACH_DETACHMENT))

    const sides = [{ label: LABEL_A, base: BASE_A }]
    if (BASE_B) sides.push({ label: LABEL_B, base: BASE_B })

    // Persistent cookie jars, one per side, when measuring the steady state.
    const jars = new Map(sides.map((s) => [s.label, new Map(authPairs)]))
    const jarFor = (label) => (KEEP_COOKIES ? jars.get(label) : new Map(authPairs))

    // results[page][label] = number[]
    const results = {}
    for (const p of PAGES) results[p] = Object.fromEntries(sides.map((s) => [s.label, []]))

    // One preflight per side per page: fail loudly on a redirect BEFORE
    // spending minutes collecting numbers for a page that never rendered.
    for (const side of sides) {
      for (const path of PAGES) {
        const r = await sample(side.base, path, jarFor(side.label))
        if (path === '/login') continue   // unauthed control redirects for a signed-in user by design
        assertRendered(side.label, path, r)
      }
    }
    console.log(`[check] every page rendered 200 on ${sides.map((s) => s.label).join(' + ')}`)

    const total = WARMUP + ROUNDS
    for (let round = 0; round < total; round++) {
      // Alternate which side goes first so neither systematically owns the
      // "first request of the round" slot as ambient network drifts.
      const order = round % 2 === 0 ? sides : [...sides].reverse()
      for (const path of PAGES) {
        for (const side of order) {
          const r = await sample(side.base, path, jarFor(side.label))
          if (round >= WARMUP && (path === '/login' || r.status === 200)) {
            results[path][side.label].push(r.ttfbMs)
          }
        }
      }
      if (round === WARMUP - 1) console.log(`[warmup] ${WARMUP} rounds discarded`)
      else if (round >= WARMUP && (round - WARMUP + 1) % 5 === 0) {
        console.log(`[round] ${round - WARMUP + 1}/${ROUNDS}`)
      }
    }

    // ── report ──
    const lines = []
    const push = (s) => { lines.push(s); console.log(s) }
    push('')
    push(`### TTFB — ${EMAIL}`)
    push(`_${ROUNDS} samples/page after ${WARMUP} discarded warm-up rounds, rounds interleaved; ` +
         `cookies ${KEEP_COOKIES ? 'carried (steady state)' : 'reset each sample (first-load)'}._`)
    push('')
    if (sides.length === 2) {
      push(`| page | ${LABEL_A} | ${LABEL_B} | change | P(faster) |`)
      push('|---|---|---|---|---|')
      for (const path of PAGES) {
        const a = results[path][LABEL_A]
        const b = results[path][LABEL_B]
        if (!a.length || !b.length) { push(`| \`${path}\` | — | — | no samples | — |`); continue }
        const ma = median(a), mb = median(b)
        const pct = ((mb - ma) / ma) * 100
        const p = pFaster(a, b, BOOTSTRAP)
        const change = Math.abs(pct) < 2 ? 'no change' : `${pct > 0 ? '+' : ''}${pct.toFixed(0)}%`
        push(`| \`${path}\` | ${ma.toFixed(0)}ms | ${mb.toFixed(0)}ms | **${change}** | ${(p * 100).toFixed(0)}% |`)
      }
    } else {
      push(`| page | ${LABEL_A} median | min | max | n |`)
      push('|---|---|---|---|---|')
      for (const path of PAGES) {
        const a = results[path][LABEL_A]
        if (!a.length) { push(`| \`${path}\` | — | — | — | 0 |`); continue }
        push(`| \`${path}\` | ${median(a).toFixed(0)}ms | ${Math.min(...a).toFixed(0)}ms | ${Math.max(...a).toFixed(0)}ms | ${a.length} |`)
      }
    }
    push('')

    if (OUT) {
      writeFileSync(OUT, lines.join('\n') + '\n')
      console.log(`[out] ${OUT}`)
    }
  } finally {
    // Reverse order, and each in its own try — one failed restore must not
    // strand the others (they are separate prod rows).
    for (const undo of restores.reverse()) {
      try { await undo() } catch (e) { console.error(`!!! RESTORE THREW: ${e.message}`); process.exitCode = 1 }
    }
    rmSync(tmp, { recursive: true, force: true })
  }
}

await main()
