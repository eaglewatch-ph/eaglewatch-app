// replay-ok: Disposable SQL test fixture with synthetic rows, not a migration generator.
// Arms for the one-live-share-token migration (CI review fixes PR B, Task 2).
// Plan: docs/superpowers/plans/2026-10-05-ci-review-fixes.md
import fs from 'node:fs'

const payload = fs.readFileSync('supabase/migrations/20261006100000_share_token_one_live.sql', 'utf8')
// RACE CONTROL payload: the same migration with the advisory lock removed.
const noLock = payload.replace(/PERFORM pg_advisory_xact_lock\([\s\S]*?\);/, '-- lock removed for the control arm')
if (noLock === payload) throw new Error('noLock: advisory-lock statement not found — the RACE CONTROL would be vacuous')

const R1 = '00000000-0000-0000-0000-0000000000a1'
const R2 = '00000000-0000-0000-0000-0000000000a2'

const fixture = `
CREATE TABLE public.ci_share_tokens (token text PRIMARY KEY, critical_incident_id uuid NOT NULL,
  expires_at timestamptz NOT NULL, revoked_at timestamptz, last_seen_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(), created_by uuid);
CREATE TABLE public.uir_share_tokens (token text PRIMARY KEY, uir_id uuid NOT NULL,
  expires_at timestamptz NOT NULL, revoked_at timestamptz, last_seen_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(), created_by uuid);
CREATE TABLE public.inspection_share_tokens (token text PRIMARY KEY,
  resource_kind text NOT NULL CHECK (resource_kind IN ('sp','ps_sp','det','ps_det')), resource_id uuid NOT NULL,
  expires_at timestamptz NOT NULL, revoked_at timestamptz, last_seen_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(), created_by uuid);
CREATE TABLE public.race_results (session text, token text, minted boolean);
GRANT ALL ON ALL TABLES IN SCHEMA public TO service_role;
`
const live = (t) => `(SELECT count(*) FROM public.${t} WHERE revoked_at IS NULL)`
const liveToken = (t) => `(SELECT token FROM public.${t} WHERE revoked_at IS NULL)`
const asService = `SET ROLE service_role;`
const q = (v) => (v == null ? 'NULL' : `'${v}'`)
// issue(scope, kind, resourceId, newToken, replaceToken) → a set-returning call.
const issue = (scope, kind, rid, tok, replace = null) =>
  `public.issue_share_token('${scope}', ${q(kind)}, '${rid}', '${tok}', now() + interval '7 days', NULL, ${q(replace)})`
const assert = (cond, msg) => `DO $t$ BEGIN IF NOT (${cond}) THEN RAISE EXCEPTION '${msg}'; END IF; END $t$;`

// s1 holds the advisory lock (inside its open transaction) until s2 is seen
// BLOCKED on it; only then commits. If s2 never blocks, the race did not happen.
// The runner prints only the first ERROR, so a failing gate surfaces as s1's "race did not happen: s2 never blocked on s1".
const WAIT_FOR_S2 = `
RESET ROLE;
DO $w$ DECLARE i int; BEGIN
  FOR i IN 1..100 LOOP
    PERFORM pg_stat_clear_snapshot();
    IF EXISTS (SELECT 1 FROM pg_stat_activity a WHERE a.application_name = 'race_s2'
               AND pg_backend_pid() = ANY (pg_blocking_pids(a.pid))) THEN RETURN; END IF;
    PERFORM pg_sleep(0.1);
  END LOOP;
  RAISE EXCEPTION 'race did not happen: s2 never blocked on s1';
END $w$;`
// Two concurrent "Create link" clicks (p_replace_token NULL) on the same CI.
const s1 = `BEGIN; ${asService} INSERT INTO public.race_results SELECT 's1', out_token, out_minted FROM ${issue('ci', null, R1, 'r1')}; ${WAIT_FOR_S2} COMMIT;`
const s2Call = `${asService} INSERT INTO public.race_results SELECT 's2', out_token, out_minted FROM ${issue('ci', null, R1, 'r2')};`
// The exact key issue_share_token locks for the race's (ci, R1) call. A bigint
// advisory key shows in pg_locks as classid = high 32 bits, objid = low 32 bits,
// objsubid = 1; each half is compared separately so nothing can overflow.
// The expression is evaluated twice per poll (once per half): harmless, hashtextextended is immutable and cheap.
const RACE_LOCK_KEY = `hashtextextended('share_token:ci::${R1}', 0)`
const race = {
  s1,
  // s2 first waits (as superuser) until s1 actually HOLDS THE share_token advisory
  // key for (ci, R1) — not merely any advisory lock — so a slow s1 connect (or an
  // unrelated lock) can never let s2 win the lock and fake the ordering.
  s2: `DO $g$ DECLARE i int; BEGIN
    FOR i IN 1..100 LOOP
      PERFORM pg_stat_clear_snapshot();
      IF EXISTS (SELECT 1 FROM pg_locks
                 WHERE locktype = 'advisory' AND granted AND pid <> pg_backend_pid()
                   AND objsubid = 1
                   AND classid::bigint = ((${RACE_LOCK_KEY} >> 32) & 4294967295)
                   AND objid::bigint   = (${RACE_LOCK_KEY} & 4294967295)) THEN RETURN; END IF;
      PERFORM pg_sleep(0.1);
    END LOOP;
    RAISE EXCEPTION 'race setup: s1 never took the share_token advisory lock';
  END $g$;
  ${s2Call}`,
}
// Without the lock there is nothing to wait for: s2 runs straight in, its INSERT
// blocks on s1's uncommitted row in the unique index, and fails 23505 on commit.
const raceNoLock = { s1, s2: s2Call }
const raceCheck = `
${assert(`${live('ci_share_tokens')} = 1`, 'race: exactly one live token')}
${assert(`${liveToken('ci_share_tokens')} = 'r1'`, 'race: the first mint must survive')}
${assert(`(SELECT minted FROM public.race_results WHERE session = 's1')`, 'race: s1 must mint')}
${assert(`(SELECT token = 'r1' AND NOT minted FROM public.race_results WHERE session = 's2')`, 'race: s2 must be shown the same live token, not mint')}`

export default {
  fixture,
  payload,
  arms: [
    { name: 'pre-existing duplicate live CI tokens are deduped to the newest, then the index exists',
      setup: `INSERT INTO public.ci_share_tokens (token, critical_incident_id, expires_at, created_at) VALUES
        ('old', '${R1}', now() + interval '7 days', now() - interval '2 days'),
        ('new', '${R1}', now() + interval '7 days', now() - interval '1 day');`,
      check: `${assert(`${live('ci_share_tokens')} = 1`, 'expected 1 live')}
        ${assert(`${liveToken('ci_share_tokens')} = 'new'`, 'newest must survive')}
        ${assert(`to_regclass('public.ci_share_tokens_one_unrevoked') IS NOT NULL`, 'index missing')}`,
      expect: 'pass' },
    { name: 'unique index rejects a second unrevoked CI token',
      check: `INSERT INTO public.ci_share_tokens (token, critical_incident_id, expires_at) VALUES
        ('a', '${R1}', now() + interval '1 day'), ('b', '${R1}', now() + interval '1 day');`,
      expectError: 'ci_share_tokens_one_unrevoked' },
    { name: 'create (no replace token) with nothing live mints',
      check: `${asService} DO $t$ DECLARE r record; BEGIN
          SELECT * INTO r FROM ${issue('ci', null, R1, 't1')};
          IF r.out_token <> 't1' OR NOT r.out_minted OR r.out_last_seen_at IS NOT NULL THEN RAISE EXCEPTION 'expected a fresh mint of t1'; END IF;
        END $t$;`,
      expect: 'pass' },
    { name: 'create returns the usable live UIR token (minted=false, with last_seen_at) and inserts nothing',
      check: `${asService} SELECT * FROM ${issue('uir', null, R1, 'u1')};
        UPDATE public.uir_share_tokens SET last_seen_at = '2026-10-01T00:00:00Z' WHERE token = 'u1';
        DO $t$ DECLARE r record; BEGIN
          SELECT * INTO r FROM ${issue('uir', null, R1, 'u2')};
          IF r.out_token <> 'u1' OR r.out_minted THEN RAISE EXCEPTION 'expected reuse of u1, got % %', r.out_token, r.out_minted; END IF;
          IF r.out_last_seen_at IS DISTINCT FROM '2026-10-01T00:00:00Z'::timestamptz THEN RAISE EXCEPTION 'last_seen_at not returned'; END IF;
          IF (SELECT count(*) FROM public.uir_share_tokens) <> 1 THEN RAISE EXCEPTION 'u2 must not be inserted'; END IF;
        END $t$;`,
      expect: 'pass' },
    { name: 'create with only an expired unrevoked token mints a fresh one and revokes the stale one',
      setup: `INSERT INTO public.ci_share_tokens (token, critical_incident_id, expires_at) VALUES ('stale', '${R1}', now() - interval '1 hour');`,
      check: `${asService} DO $t$ DECLARE r record; BEGIN
          SELECT * INTO r FROM ${issue('ci', null, R1, 'fresh')};
          IF r.out_token <> 'fresh' OR NOT r.out_minted THEN RAISE EXCEPTION 'expected fresh mint'; END IF;
          IF (SELECT revoked_at FROM public.ci_share_tokens WHERE token = 'stale') IS NULL THEN RAISE EXCEPTION 'stale not revoked'; END IF;
        END $t$;`,
      expect: 'pass' },
    { name: 'regenerate with the shown token rotates: old revoked, new live',
      check: `${asService} SELECT * FROM ${issue('ci', null, R1, 't1')};
        DO $t$ DECLARE r record; BEGIN
          SELECT * INTO r FROM ${issue('ci', null, R1, 't2', 't1')};
          IF r.out_token <> 't2' OR NOT r.out_minted THEN RAISE EXCEPTION 'expected rotation to t2'; END IF;
        END $t$;
        ${assert(`${live('ci_share_tokens')} = 1 AND ${liveToken('ci_share_tokens')} = 't2'`, 't2 must be the only live token')}`,
      expect: 'pass' },
    { name: 'stale regenerate (shown token already rotated by someone else) returns the current link, no rotation',
      check: `${asService} SELECT * FROM ${issue('ci', null, R1, 't1')};
        SELECT * FROM ${issue('ci', null, R1, 't2', 't1')};
        DO $t$ DECLARE r record; BEGIN
          SELECT * INTO r FROM ${issue('ci', null, R1, 't3', 't1')};
          IF r.out_token <> 't2' OR r.out_minted THEN RAISE EXCEPTION 'expected current t2 unminted, got % %', r.out_token, r.out_minted; END IF;
          IF EXISTS (SELECT 1 FROM public.ci_share_tokens WHERE token = 't3') THEN RAISE EXCEPTION 't3 must not be inserted'; END IF;
        END $t$;`,
      expect: 'pass' },
    { name: 'regenerate whose shown token was revoked meanwhile, with nothing live, mints',
      setup: `INSERT INTO public.ci_share_tokens (token, critical_incident_id, expires_at, revoked_at) VALUES ('gone', '${R1}', now() + interval '1 day', now());`,
      check: `${asService} DO $t$ DECLARE r record; BEGIN
          SELECT * INTO r FROM ${issue('ci', null, R1, 'n1', 'gone')};
          IF r.out_token <> 'n1' OR NOT r.out_minted THEN RAISE EXCEPTION 'expected a fresh mint'; END IF;
        END $t$;`,
      expect: 'pass' },
    { name: 'inspection tokens are keyed per (kind, id): same id under two kinds both stay live',
      check: `${asService} SELECT * FROM ${issue('inspection', 'sp', R2, 'i1')};
        SELECT * FROM ${issue('inspection', 'det', R2, 'i2')};
        ${assert(`${live('inspection_share_tokens')} = 2`, 'expected 2 live')}`,
      expect: 'pass' },
    { name: 'inspection scope without a kind is rejected',
      check: `${asService} SELECT * FROM ${issue('inspection', null, R2, 'x')};`,
      expectError: 'resource_kind is required' },
    { name: 'unknown scope is rejected',
      check: `${asService} SELECT * FROM ${issue('nope', null, R1, 'x')};`,
      expectError: 'unknown share scope' },
    { name: 'NULL scope is rejected (not silently unlocked)',
      check: `${asService} SELECT * FROM public.issue_share_token(NULL, NULL, '${R1}', 'x', now() + interval '7 days', NULL, NULL);`,
      expectError: 'unknown share scope' },
    { name: 'NULL resource id is rejected (not a no-op lock)',
      check: `${asService} SELECT * FROM public.issue_share_token('ci', NULL, NULL, 'x', now() + interval '7 days', NULL, NULL);`,
      expectError: 'resource_id is required' },
    { name: 'regenerate with the shown token rotates: UIR (old revoked, new live)',
      check: `${asService} SELECT * FROM ${issue('uir', null, R1, 'u1')};
        DO $t$ DECLARE r record; BEGIN
          SELECT * INTO r FROM ${issue('uir', null, R1, 'u2', 'u1')};
          IF r.out_token <> 'u2' OR NOT r.out_minted THEN RAISE EXCEPTION 'expected rotation to u2'; END IF;
        END $t$;
        ${assert(`${live('uir_share_tokens')} = 1 AND ${liveToken('uir_share_tokens')} = 'u2'`, 'u2 must be the only live UIR token')}
        ${assert(`(SELECT revoked_at FROM public.uir_share_tokens WHERE token = 'u1') IS NOT NULL`, 'u1 must be revoked')}`,
      expect: 'pass' },
    { name: 'regenerate with the shown token rotates: inspection (kind sp; old revoked, new live)',
      check: `${asService} SELECT * FROM ${issue('inspection', 'sp', R2, 'i1')};
        DO $t$ DECLARE r record; BEGIN
          SELECT * INTO r FROM ${issue('inspection', 'sp', R2, 'i2', 'i1')};
          IF r.out_token <> 'i2' OR NOT r.out_minted THEN RAISE EXCEPTION 'expected rotation to i2'; END IF;
        END $t$;
        ${assert(`${live('inspection_share_tokens')} = 1 AND ${liveToken('inspection_share_tokens')} = 'i2'`, 'i2 must be the only live inspection token')}
        ${assert(`(SELECT revoked_at FROM public.inspection_share_tokens WHERE token = 'i1') IS NOT NULL`, 'i1 must be revoked')}`,
      expect: 'pass' },
    { name: 'stale regenerate on an inspection token returns the current link, no rotation',
      check: `${asService} SELECT * FROM ${issue('inspection', 'sp', R2, 'i1')};
        SELECT * FROM ${issue('inspection', 'sp', R2, 'i2', 'i1')};
        DO $t$ DECLARE r record; BEGIN
          SELECT * INTO r FROM ${issue('inspection', 'sp', R2, 'i3', 'i1')};
          IF r.out_token <> 'i2' OR r.out_minted THEN RAISE EXCEPTION 'expected current i2 unminted, got % %', r.out_token, r.out_minted; END IF;
          IF EXISTS (SELECT 1 FROM public.inspection_share_tokens WHERE token = 'i3') THEN RAISE EXCEPTION 'i3 must not be inserted'; END IF;
        END $t$;`,
      expect: 'pass' },
    { name: 'pre-existing duplicate live UIR tokens are deduped to the newest, then the index exists',
      setup: `INSERT INTO public.uir_share_tokens (token, uir_id, expires_at, created_at) VALUES
        ('old', '${R1}', now() + interval '7 days', now() - interval '2 days'),
        ('new', '${R1}', now() + interval '7 days', now() - interval '1 day');`,
      check: `${assert(`${live('uir_share_tokens')} = 1`, 'expected 1 live UIR token')}
        ${assert(`${liveToken('uir_share_tokens')} = 'new'`, 'newest UIR token must survive')}
        ${assert(`to_regclass('public.uir_share_tokens_one_unrevoked') IS NOT NULL`, 'index missing')}`,
      expect: 'pass' },
    { name: 'pre-existing duplicate live inspection tokens are deduped to the newest per (kind, id), then the index exists',
      setup: `INSERT INTO public.inspection_share_tokens (token, resource_kind, resource_id, expires_at, created_at) VALUES
        ('old', 'sp', '${R2}', now() + interval '7 days', now() - interval '2 days'),
        ('new', 'sp', '${R2}', now() + interval '7 days', now() - interval '1 day'),
        ('other', 'det', '${R2}', now() + interval '7 days', now() - interval '3 days');`,
      check: `${assert(`${live('inspection_share_tokens')} = 2`, 'expected 2 live (one per kind)')}
        ${assert(`(SELECT token FROM public.inspection_share_tokens WHERE revoked_at IS NULL AND resource_kind = 'sp') = 'new'`, 'newest sp token must survive')}
        ${assert(`(SELECT count(*) FROM public.inspection_share_tokens WHERE revoked_at IS NULL AND resource_kind = 'det') = 1`, 'det token must stay live')}
        ${assert(`to_regclass('public.inspection_share_tokens_one_unrevoked') IS NOT NULL`, 'index missing')}`,
      expect: 'pass' },
    { name: 'regenerate where the shown token is the live one but expired rotates (minted=true)',
      setup: `INSERT INTO public.ci_share_tokens (token, critical_incident_id, expires_at) VALUES ('exp', '${R1}', now() - interval '1 hour');`,
      check: `${asService} DO $t$ DECLARE r record; BEGIN
          SELECT * INTO r FROM ${issue('ci', null, R1, 'nx', 'exp')};
          IF r.out_token <> 'nx' OR NOT r.out_minted THEN RAISE EXCEPTION 'expected rotation to nx, got % %', r.out_token, r.out_minted; END IF;
          IF (SELECT revoked_at FROM public.ci_share_tokens WHERE token = 'exp') IS NULL THEN RAISE EXCEPTION 'exp not revoked'; END IF;
        END $t$;
        ${assert(`${live('ci_share_tokens')} = 1 AND ${liveToken('ci_share_tokens')} = 'nx'`, 'nx must be the only live token')}`,
      expect: 'pass' },
    { name: 'authenticated cannot execute',
      check: `SET ROLE authenticated; SELECT * FROM ${issue('ci', null, R1, 'x')};`,
      expectError: 'permission denied for function issue_share_token' },
    { name: 'anon cannot execute',
      check: `SET ROLE anon; SELECT * FROM ${issue('ci', null, R1, 'x')};`,
      expectError: 'permission denied for function issue_share_token' },
    { name: 'RACE: two concurrent creates → one mint; the second is shown the same token', race, check: raceCheck, expect: 'pass' },
    { name: 'RACE CONTROL: without the advisory lock, s2 blocks on the index and fails on commit',
      payload: noLock, race: raceNoLock, check: raceCheck,
      expectError: 'ci_share_tokens_one_unrevoked' },
    { name: 'pre-fix control: without the migration, two plain inserts leave two live tokens',
      payload: 'SELECT 1;',
      check: `INSERT INTO public.ci_share_tokens (token, critical_incident_id, expires_at) VALUES
          ('a', '${R1}', now() + interval '1 day'), ('b', '${R1}', now() + interval '1 day');
        ${assert(`${live('ci_share_tokens')} = 1`, 'two live tokens without the index')}`,
      expectError: 'two live tokens without the index' },
  ],
}
