// Unit test for the SECURITY DEFINER grant guard's matchers
// (`scripts/lib/definer-grant-matchers.mjs`, used by `npm run lint:definer-grants`).
//
// **Why this file exists: this guard's bugs are silent by construction.** A
// matcher that fails to see a `CREATE FUNCTION` at all, or that never manages
// to spot a REVOKE, prints the exact same "check-definer-function-grants: OK"
// as a guard that inspected every statement — the failure shape
// `view-invoker-matchers.test.ts` and `tap-target-matchers.test.ts` were both
// written to pin. So the assertions below are dominated by NEGATIVES: what must
// NOT be seen, and what must NOT be treated as locked.
//
// The whole-history positive control lives outside this file and is the other
// half of the evidence: run the matchers over supabase/migrations with no
// BASELINE filter and they flag all four functions in
// 20260717170100_augmentation_rpcs.sql — the migration that actually shipped
// the vulnerability PR #1043 closed — while recognising 34 already-locked
// functions as clean. A matcher stuck at "never locked" would report zero of
// those 34; one stuck at "always locked" would report zero findings at all.

import { describe, it, expect } from 'vitest'
import {
  splitStatements,
  findDefinerFunctions,
  hasExplicitRevoke,
  analyzeMigrationSql,
} from '../lib/definer-grant-matchers.mjs'
import { stripSqlComments } from '../lib/view-invoker-matchers.mjs'

const DEFINER_FN = `
CREATE OR REPLACE FUNCTION public.f_x(p_id uuid)
RETURNS void LANGUAGE plpgsql SECURITY DEFINER SET search_path TO 'public'
AS $$ BEGIN UPDATE t SET a = 1 WHERE id = p_id; END $$;
`

describe('analyzeMigrationSql — the happy paths', () => {
  it('fails a SECURITY DEFINER function with no REVOKE in the file', () => {
    const [r] = analyzeMigrationSql(DEFINER_FN)
    expect(r.fnName).toBe('f_x')
    expect(r.ok).toBe(false)
    expect(r.reason).toContain('SECURITY DEFINER')
    expect(r.reason).toContain('REVOKE EXECUTE ON FUNCTION public.f_x')
  })

  it('passes once the same file revokes EXECUTE', () => {
    const sql = `${DEFINER_FN}
      REVOKE EXECUTE ON FUNCTION public.f_x(uuid) FROM PUBLIC, anon, authenticated;
      GRANT  EXECUTE ON FUNCTION public.f_x(uuid) TO service_role;`
    const [r] = analyzeMigrationSql(sql)
    expect(r).toMatchObject({ fnName: 'f_x', ok: true, reason: '' })
  })

  it('accepts an anon-only revoke (the admin-page shape, authenticated kept)', () => {
    const sql = `${DEFINER_FN}
      REVOKE EXECUTE ON FUNCTION public.f_x(uuid) FROM PUBLIC, anon;
      GRANT  EXECUTE ON FUNCTION public.f_x(uuid) TO authenticated, service_role;`
    expect(analyzeMigrationSql(sql)[0].ok).toBe(true)
  })

  it('accepts a revoke FROM PUBLIC alone', () => {
    // Since 20260907130000 the pg_default_acl row no longer names anon or
    // authenticated, so PUBLIC is the whole of a new function's exposure and
    // revoking it is a complete lock. Measured on prod: a fresh function is born
    // {=X, postgres=X, service_role=X}, and one REVOKE ... FROM PUBLIC leaves
    // {postgres=X, service_role=X} with an impersonated guard getting 42501.
    const sql = `${DEFINER_FN}
      REVOKE EXECUTE ON FUNCTION public.f_x(uuid) FROM PUBLIC;
      GRANT  EXECUTE ON FUNCTION public.f_x(uuid) TO service_role;`
    expect(analyzeMigrationSql(sql)[0].ok).toBe(true)
  })

  it('REJECTS a revoke that names anon and authenticated but not PUBLIC', () => {
    // The shape that reads as a lock and is not one. Postgres hardwires
    // PUBLIC=EXECUTE onto every new function -- acldefault('f', owner) is
    // {owner=X, =X} and get_user_default_acl() merges the default-privileges
    // rows onto it ADD-only -- so anon and authenticated both still reach the
    // function through PUBLIC. No ALTER DEFAULT PRIVILEGES can change that,
    // which is why the guard demands PUBLIC by name.
    const sql = `${DEFINER_FN}
      REVOKE EXECUTE ON FUNCTION public.f_x(uuid) FROM anon, authenticated;
      GRANT  EXECUTE ON FUNCTION public.f_x(uuid) TO service_role;`
    const [r] = analyzeMigrationSql(sql)
    expect(r).toMatchObject({ fnName: 'f_x', ok: false })
    expect(r.reason).toContain('PUBLIC')
  })

  it('matches the revoke across a differing argument list', () => {
    // The CREATE names parameters, the REVOKE names types. Reproducing
    // Postgres's overload resolution in a regex would be its own bug factory,
    // so matching is on the bare name — this must keep working.
    const sql = `${DEFINER_FN}
      REVOKE EXECUTE ON FUNCTION public.f_x(uuid) FROM PUBLIC;`
    expect(analyzeMigrationSql(sql)[0].ok).toBe(true)
  })
})

describe('a SECURITY INVOKER function is not our business', () => {
  it('produces no finding for a function with no SECURITY DEFINER clause', () => {
    const sql = `CREATE FUNCTION public.f_y() RETURNS int LANGUAGE sql AS $$ SELECT 1 $$;`
    expect(analyzeMigrationSql(sql)).toEqual([])
  })
})

describe('trigger functions are exempt — verified, not assumed', () => {
  // Postgres refuses a direct call regardless of privilege:
  //   SELECT public.handle_new_user();
  //   -- 0A000: trigger functions can only be called as triggers
  // raised even for the owner. An EXECUTE grant on one exposes nothing, and
  // flagging them would fire on nearly every migration that adds a trigger.
  it('ignores RETURNS trigger', () => {
    const sql = `CREATE FUNCTION public.trg_x() RETURNS trigger
      LANGUAGE plpgsql SECURITY DEFINER AS $$ BEGIN RETURN NEW; END $$;`
    expect(analyzeMigrationSql(sql)).toEqual([])
  })

  it('ignores RETURNS event_trigger', () => {
    const sql = `CREATE FUNCTION public.ev_x() RETURNS event_trigger
      LANGUAGE plpgsql SECURITY DEFINER AS $$ BEGIN END $$;`
    expect(analyzeMigrationSql(sql)).toEqual([])
  })

  it('still flags a real function declared alongside a trigger function', () => {
    const sql = `
      CREATE FUNCTION public.trg_x() RETURNS trigger
        LANGUAGE plpgsql SECURITY DEFINER AS $$ BEGIN RETURN NEW; END $$;
      ${DEFINER_FN}`
    const results = analyzeMigrationSql(sql)
    expect(results).toHaveLength(1)
    expect(results[0]).toMatchObject({ fnName: 'f_x', ok: false })
  })
})

describe('statement splitting must survive a plpgsql body', () => {
  // A plpgsql body is one big $$…$$ literal full of semicolons. A naive split
  // chops the function into fragments and loses the SECURITY DEFINER clause
  // that sits after the closing $$ — and the finding vanishes silently.
  it('keeps a body full of semicolons in one statement', () => {
    const stmts = splitStatements(
      `CREATE FUNCTION f() RETURNS void LANGUAGE plpgsql SECURITY DEFINER
       AS $$ BEGIN a; b; c; END $$;`,
    )
    expect(stmts.filter((s) => /create\s+function/i.test(s))).toHaveLength(1)
    expect(findDefinerFunctions(stmts[0])).toEqual(['f'])
  })

  it('does not leak one function SECURITY DEFINER onto a later invoker function', () => {
    const sql = `${DEFINER_FN}
      REVOKE EXECUTE ON FUNCTION public.f_x(uuid) FROM PUBLIC;
      CREATE FUNCTION public.f_plain() RETURNS int LANGUAGE sql AS $$ SELECT 1 $$;`
    const results = analyzeMigrationSql(sql)
    expect(results.map((r) => r.fnName)).toEqual(['f_x'])
  })

  it('is not fooled by a semicolon inside a string literal', () => {
    const sql = `CREATE FUNCTION public.f_s() RETURNS text LANGUAGE sql
      SECURITY DEFINER AS $$ SELECT 'a;b' $$;`
    expect(analyzeMigrationSql(sql)[0]).toMatchObject({ fnName: 'f_s', ok: false })
  })
})

describe('a commented-out REVOKE must not count as a lock', () => {
  it('rejects a line-commented revoke', () => {
    const sql = `${DEFINER_FN}
      -- REVOKE EXECUTE ON FUNCTION public.f_x(uuid) FROM PUBLIC, anon, authenticated;`
    expect(analyzeMigrationSql(sql)[0].ok).toBe(false)
  })

  it('rejects a block-commented revoke', () => {
    const sql = `${DEFINER_FN}
      /* REVOKE EXECUTE ON FUNCTION public.f_x(uuid) FROM PUBLIC, anon, authenticated; */`
    expect(analyzeMigrationSql(sql)[0].ok).toBe(false)
  })

  it('does not see a CREATE FUNCTION that is entirely commented out', () => {
    expect(analyzeMigrationSql(`/* ${DEFINER_FN} */`)).toEqual([])
  })
})

describe('hasExplicitRevoke must not be satisfied by the wrong thing', () => {
  it('rejects a revoke naming a DIFFERENT function', () => {
    const sql = `${DEFINER_FN}
      REVOKE EXECUTE ON FUNCTION public.f_other(uuid) FROM PUBLIC, anon, authenticated;`
    expect(analyzeMigrationSql(sql)[0].ok).toBe(false)
  })

  it('rejects a revoke of a different privilege', () => {
    expect(hasExplicitRevoke(`REVOKE SELECT ON TABLE f_x FROM PUBLIC;`, 'f_x')).toBe(false)
  })

  it('rejects a revoke FROM some other role only', () => {
    expect(
      hasExplicitRevoke(`REVOKE EXECUTE ON FUNCTION f_x(uuid) FROM some_other_role;`, 'f_x'),
    ).toBe(false)
  })

  it('is not satisfied by a bare GRANT to service_role', () => {
    // This is precisely the shape 20260717170100_augmentation_rpcs.sql shipped:
    // it added the service_role grant and never revoked the default.
    const sql = `${DEFINER_FN}
      GRANT EXECUTE ON FUNCTION public.f_x(uuid) TO service_role;`
    expect(analyzeMigrationSql(sql)[0].ok).toBe(false)
  })

  it('does not let a prefix name satisfy a longer one', () => {
    const sql = `
      CREATE FUNCTION public.f_x_extended(p uuid) RETURNS void
        LANGUAGE plpgsql SECURITY DEFINER AS $$ BEGIN END $$;
      REVOKE EXECUTE ON FUNCTION public.f_x(uuid) FROM PUBLIC;`
    expect(analyzeMigrationSql(sql)[0]).toMatchObject({ fnName: 'f_x_extended', ok: false })
  })
})

describe('name handling', () => {
  it('treats schema-qualified and quoted names as the same bare name', () => {
    const sql = `
      CREATE FUNCTION "f_q"(p uuid) RETURNS void
        LANGUAGE plpgsql SECURITY DEFINER AS $$ BEGIN END $$;
      REVOKE EXECUTE ON FUNCTION public.f_q(uuid) FROM PUBLIC;`
    expect(analyzeMigrationSql(sql)[0]).toMatchObject({ fnName: 'f_q', ok: true })
  })

  it('reports each function once even if replaced twice in one file', () => {
    const sql = `${DEFINER_FN}${DEFINER_FN}`
    expect(analyzeMigrationSql(sql)).toHaveLength(1)
  })
})

// ---------------------------------------------------------------------------
// Role-aware replay, used by the drift check (scripts/audit-definer-drift.mjs)
// rather than by the static guard.
//
// The bug these pin is a FALSE POSITIVE, which is the failure mode that kills a
// drift report: the lockdown migration deliberately keeps `authenticated` on the
// seven functions admin pages call as the logged-in user, and an earlier
// migration had revoked `authenticated` on one of them. A check that collapses
// (function, role) into one bit reports all seven as permanent drift, every run,
// forever — and a report with standing false positives is one nobody reads.
// ---------------------------------------------------------------------------

import { grantRevokeEvents, repoClaimedState } from '../lib/definer-grant-matchers.mjs'

describe('grantRevokeEvents', () => {
  it('reads roles from FROM on a revoke and TO on a grant', () => {
    const events = grantRevokeEvents(`
      REVOKE EXECUTE ON FUNCTION public.f_x(uuid) FROM PUBLIC, anon;
      GRANT  EXECUTE ON FUNCTION public.f_x(uuid) TO authenticated, service_role;`)
    expect(events).toEqual([
      { action: 'revoke', fnName: 'f_x', role: 'public' },
      { action: 'revoke', fnName: 'f_x', role: 'anon' },
      { action: 'grant', fnName: 'f_x', role: 'authenticated' },
    ])
  })

  it('ignores service_role — it is never the exposure', () => {
    const events = grantRevokeEvents(`GRANT EXECUTE ON FUNCTION public.f_x(uuid) TO service_role;`)
    expect(events).toEqual([])
  })

  it('ignores a table grant', () => {
    expect(grantRevokeEvents(`GRANT SELECT ON TABLE t_x TO anon;`)).toEqual([])
  })

  it('does not treat a commented-out revoke as an event', () => {
    // The drift check strips comments before calling this, mirroring the guard.
    const stripped = stripSqlComments(
      `-- REVOKE EXECUTE ON FUNCTION public.f_x(uuid) FROM anon;`,
    )
    expect(grantRevokeEvents(stripped)).toEqual([])
  })
})

describe('repoClaimedState — later migrations win', () => {
  it('lets a later GRANT reopen a role an earlier migration revoked', () => {
    // This is recalc_deviations_for_detachment exactly: 20260601140000 revoked
    // `authenticated`, 20260907100000 grants it back because the Manpower
    // Deviation page calls it as the logged-in user. The repo's claim is the
    // later one, so `authenticated` being open on prod is NOT drift.
    const { state } = repoClaimedState([
      { file: '20260601140000_x.sql', sql: 'REVOKE EXECUTE ON FUNCTION public.f_x(uuid) FROM PUBLIC, anon, authenticated;' },
      { file: '20260907100000_y.sql', sql: 'REVOKE EXECUTE ON FUNCTION public.f_x(uuid) FROM PUBLIC, anon;\nGRANT EXECUTE ON FUNCTION public.f_x(uuid) TO authenticated, service_role;' },
    ])
    expect(state.get('f_x').get('anon')).toBe('closed')
    expect(state.get('f_x').get('authenticated')).toBe('open')
  })

  it('records no claim for a role no migration ever names', () => {
    // The cron-health shape: REVOKE ... FROM PUBLIC only. That leaves the
    // role-specific grant pg_default_acl created, so the function stays
    // anon-callable while the migration reads as though it locked it.
    const { state } = repoClaimedState([
      { file: 'a.sql', sql: 'REVOKE EXECUTE ON FUNCTION public.f_p(text) FROM PUBLIC;\nGRANT EXECUTE ON FUNCTION public.f_p(text) TO authenticated, service_role;' },
    ])
    expect(state.get('f_p').get('public')).toBe('closed')
    expect(state.get('f_p').get('anon')).toBeUndefined()
    expect(state.get('f_p').get('authenticated')).toBe('open')
  })

  it('reports the file each per-role claim came from', () => {
    const { sources } = repoClaimedState([
      { file: 'early.sql', sql: 'REVOKE EXECUTE ON FUNCTION public.f_x(uuid) FROM anon;' },
      { file: 'late.sql', sql: 'GRANT EXECUTE ON FUNCTION public.f_x(uuid) TO authenticated;' },
    ])
    expect(sources.get('f_x').get('anon')).toBe('early.sql')
    expect(sources.get('f_x').get('authenticated')).toBe('late.sql')
  })
})

describe('the in-place opt-out', () => {
  // A CREATE OR REPLACE of an already-locked function needs no REVOKE — a
  // replace PRESERVES privileges, and only a DROP + CREATE resets them. Text
  // alone cannot tell those apart, so rather than leave a false positive people
  // learn to route around, the file opts out per function with a reason.
  const DEFINER = `CREATE OR REPLACE FUNCTION public.f_x(p uuid) RETURNS void
    LANGUAGE plpgsql SECURITY DEFINER AS $$ BEGIN END $$;`

  it('accepts a marker that names the function and gives a reason', () => {
    const sql = `-- definer-grant-ok: f_x — CREATE OR REPLACE only, locked by an earlier migration\n${DEFINER}`
    expect(analyzeMigrationSql(sql)[0].ok).toBe(true)
  })

  it('rejects a marker with no reason after it', () => {
    // The reason is the whole point — a bare marker is an unexplained exemption.
    expect(analyzeMigrationSql(`-- definer-grant-ok: f_x\n${DEFINER}`)[0].ok).toBe(false)
  })

  it('rejects a marker naming a DIFFERENT function', () => {
    expect(analyzeMigrationSql(`-- definer-grant-ok: f_other — reason\n${DEFINER}`)[0].ok).toBe(false)
  })

  it('still flags a second, unmarked function in the same file', () => {
    const sql = `-- definer-grant-ok: f_x — reason\n${DEFINER}
      CREATE FUNCTION public.f_new(p uuid) RETURNS void
        LANGUAGE plpgsql SECURITY DEFINER AS $$ BEGIN END $$;`
    const results = analyzeMigrationSql(sql)
    expect(results).toEqual([
      expect.objectContaining({ fnName: 'f_x', ok: true }),
      expect.objectContaining({ fnName: 'f_new', ok: false }),
    ])
  })
})
