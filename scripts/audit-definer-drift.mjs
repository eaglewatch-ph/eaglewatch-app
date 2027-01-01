#!/usr/bin/env node
// Drift check: compare PRODUCTION's real function privileges against what this
// repository's migrations claim they should be.
//
// WHY THIS EXISTS, AND WHY THE STATIC GUARD IS NOT ENOUGH.
// scripts/check-definer-function-grants.mjs reads migration text, so it can only
// prove the repository is right. The September 2026 audit's worst finding is
// precisely the gap that leaves: 20260601140000_advisor_function_hardening.sql
// revokes EXECUTE on 40 functions, is entirely correct in this repo, and never
// took effect on production — 37 of the 40 were still open to the anon key three
// months later, and the migration does not appear in prod's applied ledger under
// any recognisable name. A static guard would have passed that migration every
// single time. Only reading the live catalog can see it.
//
// So this script asks two questions of every SECURITY DEFINER function on prod:
//
//   1. DRIFT — the repo revokes it, production still exposes it. This is the
//      June failure mode, and it is the serious one: someone did the work, the
//      review passed, and the database never got the message.
//   2. REVOKED FROM PUBLIC ONLY — a migration revoked PUBLIC and stopped there,
//      so it reads like a lock and is not one. REVOKE ... FROM PUBLIC drops only
//      the implicit PUBLIC grant; the grant pg_default_acl hands to anon and
//      authenticated is a ROLE grant and survives. Two cron-health migrations
//      did exactly this and their functions are still anon-callable today.
//   3. UNLOCKED — production exposes it and no migration ever revoked it. The
//      known backlog. Reported separately because it is a different problem
//      (nobody has written the fix yet) with a different fix (write it).
//
// ─────────────────────────────────────────────────────────────────────────────
// WHAT THIS CHECK CANNOT SEE (measured 2026-09-07, re-verified 2026-09-08).
//
// A green run here is a narrow claim, and the name does not advertise how
// narrow. Recorded because the failure mode of the whole definer programme has
// been believing a clean report covered more than it did — write the arm or
// don't, but do not read "no drift" as "prod matches the repo".
//
// The scope is fixed by ONE query, the `security_definer_grant_audit()` function in
// 20260907102000, whose WHERE clause is
// `n.nspname='public' AND p.prokind='f' AND p.prosecdef`. Everything below
// follows from that line and from this script's own `exposedRoles` loop.
//
//   1. FUNCTION grants only. The only privilege read is EXECUTE, from
//      has_function_privilege. There is no arm over information_schema
//      .role_table_grants and none over pg_policy — so a TABLE grant that
//      drifts on prod, and an RLS POLICY that drifts on prod, are both
//      invisible here. That matters more since 20260907140000 revoked the
//      default ACLs: table access is now a thing migrations must state, which
//      makes it a thing that can silently fail to apply, which is the exact
//      shape this script was written to catch for functions.
//   2. SECURITY DEFINER only (`p.prosecdef`). An INVOKER function is not in the
//      result set at all. The two INVOKER RPCs broken by the lockdown
//      (`non_compliance_load`, `bulk_apply_guard_movement` — 42501 for every
//      signed-in user) are structurally invisible to this check, and would be
//      even if it read INVOKER functions, because of (3).
//   3. ONE DIRECTION: exposure. `if (exposedRoles.length === 0) continue` runs
//      BEFORE any repo claim is consulted, so a function prod exposes to
//      neither role is skipped unread. The question "the repo GRANTS this and
//      prod has it CLOSED" — an over-revoke, the shape that takes a working
//      page down rather than leaving one open — cannot be asked in this file's
//      current form. A reverse arm is the change that would catch that class;
//      it is not built, and building it is an open decision, not an oversight.
//   4. `prokind='f'` excludes PROCEDUREs, aggregates and window functions, and
//      `nspname='public'` excludes every other schema — notably `cron`, whose
//      functions the REVOKED-FROM-PUBLIC-ONLY note above is about.
//
// Trigger and event-trigger functions are excluded, matching the static guard:
// Postgres refuses a direct call to one regardless of privilege ("0A000: trigger
// functions can only be called as triggers"), so an EXECUTE grant on one is not
// an exposure. The RPC returns them flagged and this script filters them, so the
// exclusion is visible rather than baked into the SQL.
//
// EXIT CODES
//   0  no drift (an unlocked backlog alone does not fail — it is pre-existing
//      and reported for tracking; --strict makes it fail too)
//   1  drift found, or the run could not complete — INCLUDING a read that came
//      back empty or without the audit function itself in it. That is a failed
//      read, not a clean production, and it used to exit 0; see
//      scripts/lib/definer-read.mjs for the floor and why it is loud.
//   0  with --skip-without-url and no connection — SKIPS with a notice (local runs;
//      the scheduled workflow fails before this script when its secret is empty)
//   2  no connection and no --skip-without-url
//
// USAGE
//   DATABASE_URL=... npm run audit:definer-drift        # the weekly prod arm
//   node scripts/audit-definer-drift.mjs --docker[=name] # a local replay
//   npm run audit:definer-drift -- --strict              # also fail on the backlog
//   npm run audit:definer-drift -- --json                # machine-readable
//
// The connection is a login that may execute the audit function (20260907102000): the weekly
// checks use one that can only read the catalog (20270415100200). Read through
// scripts/lib/catalog-query.mjs, inside BEGIN READ ONLY.

import { readFileSync, readdirSync } from 'node:fs'
import path from 'node:path'
import { stripSqlComments } from './lib/view-invoker-matchers.mjs'
import { repoClaimedState } from './lib/definer-grant-matchers.mjs'
import { classifyDefinerRead, AUDIT_FUNCTION_NAME } from './lib/definer-read.mjs'
import { connectionFromArgv, queryJson } from './lib/catalog-query.mjs'

const STRICT = process.argv.includes('--strict')
const AS_JSON = process.argv.includes('--json')

const conn = connectionFromArgv(process.argv.slice(2))
if (conn.kind === 'none') {
  if (process.argv.includes('--skip-without-url')) {
    console.log(
      'audit-definer-drift: SKIPPED (no DATABASE_URL)\n' +
        '  This check reads production\'s live catalog. NOTE: this run verified nothing about production.',
    )
    process.exit(0)
  }
  console.error('audit-definer-drift: pass --docker[=name], --prod with DATABASE_URL, or --from-json=<file>')
  process.exit(2)
}

/**
 * What the REPOSITORY claims each function's privileges should be, per ROLE.
 *
 * Per-role, not per-function, and replayed in migration order — because "the
 * repo revokes it" is not one bit. The lockdown migration deliberately keeps
 * `authenticated` on the seven functions admin pages call as the logged-in user
 * while closing `anon`, and an earlier migration had revoked `authenticated` on
 * one of them. Collapsing those would report every one as permanent drift, and a
 * drift report with standing false positives is one nobody reads.
 */
function claimedState() {
  const dir = path.join(process.cwd(), 'supabase', 'migrations')
  const files = readdirSync(dir)
    .filter((f) => f.endsWith('.sql'))
    .sort()
    .map((file) => ({ file, sql: stripSqlComments(readFileSync(path.join(dir, file), 'utf8')) }))
  return repoClaimedState(files)
}

/** A failed connection or query is an unreadable read, the same as an empty one. */
function readAudit() {
  try {
    return classifyDefinerRead({ data: queryJson(conn, `SELECT * FROM public.${AUDIT_FUNCTION_NAME}()`, { key: AUDIT_FUNCTION_NAME }) })
  } catch (error) {
    return classifyDefinerRead({ error })
  }
}

function main() {
  const read = readAudit()

  // An empty or self-missing result is a FAILED READ, not a clean production —
  // see scripts/lib/definer-read.mjs for why this fails loudly instead of
  // skipping. Reported here rather than there so the remediation text stays
  // next to the connection it is about.
  if (read.verdict === 'unreadable') {
    console.error(`audit-definer-drift: FAILED to read production — ${read.detail}`)
    console.error(
      '  If this says the function does not exist, migration 20260907102000 has not been applied.\n' +
        '  If it says permission denied, the login lacks EXECUTE on it (20270415100200).\n' +
        '  If the query succeeded but returned nothing, the connection may be reaching a different\n' +
        '  database, or the function has been replaced by one that no longer selects itself.\n' +
        '  Either way this run verified NOTHING about production — treat it as red, not clean.',
    )
    process.exit(1)
  }
  const data = read.rows

  const { state, sources } = claimedState()
  const drift = []
  const publicOnly = []
  const unlocked = []

  for (const row of data ?? []) {
    if (row.returns_trigger) continue

    const claims = state.get(row.bare_name)
    const exposedRoles = [
      row.anon_execute && 'anon',
      row.authenticated_execute && 'authenticated',
    ].filter(Boolean)
    if (exposedRoles.length === 0) continue

    // Split the exposure by what the repo says about EACH role. A role the repo
    // deliberately grants (the admin-page shape) is neither drift nor backlog.
    const driftRoles = []
    const publicOnlyRoles = []
    const unclaimedRoles = []
    for (const role of exposedRoles) {
      const claim = claims?.get(role)
      if (claim === 'closed') driftRoles.push(role)
      else if (claim === 'open') continue
      // No claim for this ROLE — but if a migration revoked PUBLIC and stopped
      // there, someone believed they had locked it. That is its own bug, not an
      // untouched backlog item: REVOKE ... FROM PUBLIC removes only the implicit
      // PUBLIC grant and leaves the role-specific one pg_default_acl created,
      // so the function stays wide open and the migration reads as if it closed it.
      else if (claims?.get('public') === 'closed') publicOnlyRoles.push(role)
      else unclaimedRoles.push(role)
    }

    if (driftRoles.length) {
      drift.push({
        signature: row.function_signature,
        roles: driftRoles.join(' + '),
        revokedBy: [...new Set(driftRoles.map((r) => sources.get(row.bare_name)?.get(r)))].filter(Boolean),
      })
    }
    if (publicOnlyRoles.length) {
      publicOnly.push({
        signature: row.function_signature,
        roles: publicOnlyRoles.join(' + '),
        revokedBy: sources.get(row.bare_name)?.get('public') ?? null,
      })
    }
    if (unclaimedRoles.length) {
      unlocked.push({ signature: row.function_signature, roles: unclaimedRoles.join(' + ') })
    }
  }

  if (AS_JSON) {
    console.log(JSON.stringify({ drift, publicOnly, unlocked, checked: (data ?? []).length }, null, 2))
  } else {
    const total = (data ?? []).length
    console.log(`audit-definer-drift: read ${total} SECURITY DEFINER function(s) from production\n`)

    if (drift.length) {
      console.error('DRIFT — the repo revokes these, production still exposes them:\n')
      for (const d of drift) {
        console.error(`  • ${d.signature}`)
        console.error(`      reachable by: ${d.roles}`)
        console.error(`      revoked in:   ${d.revokedBy.join(', ')}`)
      }
      console.error(
        '\n  A merged permission migration is not an applied one. Re-apply these against\n' +
          '  production and verify with has_function_privilege before believing the file.\n',
      )
    } else {
      console.log('DRIFT: none — every function the repo revokes is closed on production.\n')
    }

    if (publicOnly.length) {
      console.error(
        'REVOKED FROM PUBLIC ONLY — the migration looks like a lock but is not:\n',
      )
      for (const u of publicOnly) {
        console.error(`  • ${u.signature}`)
        console.error(`      still reachable by: ${u.roles}`)
        console.error(`      revoked PUBLIC in:  ${u.revokedBy}`)
      }
      console.error(
        '\n  REVOKE ... FROM PUBLIC drops only the implicit PUBLIC grant. The grant\n' +
          '  pg_default_acl hands to anon/authenticated on every new function is a\n' +
          '  ROLE grant and survives untouched. Name the roles explicitly:\n' +
          '      REVOKE EXECUTE ON FUNCTION public.f(args) FROM PUBLIC, anon, authenticated;\n',
      )
    }

    if (unlocked.length) {
      const label = STRICT ? 'UNLOCKED (failing: --strict)' : 'UNLOCKED (backlog, not failing)'
      console.log(`${label} — exposed on production, no migration revokes them:\n`)
      for (const u of unlocked) console.log(`  • ${u.signature}  [${u.roles}]`)
      console.log(
        '\n  These are pre-existing. Triage by CALLER: a function reached only through\n' +
          '  the service role can be closed to both roles; one an admin page calls as the\n' +
          '  logged-in user keeps `authenticated` and loses `anon` only. Never add\n' +
          '  auth.uid() to the body — it is NULL under the service role.\n',
      )
    } else {
      console.log('UNLOCKED: none.')
    }
  }

  const failed = drift.length > 0 || publicOnly.length > 0 || (STRICT && unlocked.length > 0)
  process.exit(failed ? 1 : 0)
}

try {
  main()
} catch (e) {
  console.error(`audit-definer-drift: ${e.message}`)
  process.exit(1)
}
