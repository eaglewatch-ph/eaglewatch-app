// Duplicate-store dismissals (20261009180000). Throwaway Postgres with the live
// is_active_user()/is_admin() bodies (prod pg_get_functiondef read 2026-10-08:
// profiles.status = 'active'; roles @> array['admin']). service_role gets
// BYPASSRLS as on Supabase. Proves: authenticated (even an active admin) can
// read but never write the table or call the dismiss function; non-admin /
// inactive / profile-less users read 0 rows; the function inserts, keeps a
// current-names row untouched (first review wins), refreshes a stale-names row;
// both CHECKs hold; detachment delete cascades; the whole migration is
// replay-safe. Rows are seeded with `inject` (after the payload created the table).
// replay-ok: Disposable SQL test fixture with synthetic rows, not a migration generator.
import { readFileSync } from 'node:fs'

const id = (n) => `00000000-0000-0000-0000-${String(n).padStart(12, '0')}`
const ADMIN = 1, SUPER = 2, GUARD = 3, INACTIVE_ADMIN = 4, NOPROFILE = 5
const DET_A = 101, DET_B = 102, DET_C = 103

const fixture = `
CREATE SCHEMA auth;
CREATE FUNCTION auth.uid() RETURNS uuid LANGUAGE sql STABLE
  AS $$ SELECT (nullif(current_setting('request.jwt.claims', true), '')::jsonb->>'sub')::uuid $$;
GRANT USAGE ON SCHEMA auth TO authenticated, anon, service_role;
ALTER ROLE service_role BYPASSRLS;
CREATE TABLE public.profiles (id uuid PRIMARY KEY, roles text[], status text NOT NULL DEFAULT 'active');
INSERT INTO public.profiles (id, roles, status) VALUES
  ('${id(ADMIN)}', ARRAY['admin'], 'active'),
  ('${id(SUPER)}', ARRAY['super_admin','admin'], 'active'),
  ('${id(GUARD)}', ARRAY['guard'], 'active'),
  ('${id(INACTIVE_ADMIN)}', ARRAY['admin'], 'inactive');
CREATE FUNCTION public.is_active_user() RETURNS boolean LANGUAGE sql STABLE SECURITY DEFINER SET search_path TO 'public'
  AS $$ select exists (select 1 from public.profiles where id = (select auth.uid()) and status = 'active') $$;
CREATE FUNCTION public.is_admin() RETURNS boolean LANGUAGE sql STABLE SECURITY DEFINER SET search_path TO 'public'
  AS $$ select exists (select 1 from public.profiles where id = (select auth.uid()) and roles @> array['admin']::text[]) $$;
GRANT EXECUTE ON FUNCTION public.is_active_user(), public.is_admin() TO authenticated;
CREATE TABLE public.detachments (id uuid PRIMARY KEY, name text, status text NOT NULL DEFAULT 'single_post', client_id uuid);
INSERT INTO public.detachments (id, name, client_id) VALUES
  ('${id(DET_A)}', 'A', '${id(900)}'), ('${id(DET_B)}', 'B', '${id(900)}'), ('${id(DET_C)}', 'C', '${id(900)}');
GRANT USAGE ON SCHEMA public TO authenticated, service_role;
-- As on Supabase: service_role holds every table privilege (FOR SHARE needs UPDATE).
GRANT SELECT, UPDATE ON public.detachments TO service_role;
`

const as = (uid) =>
  `SET ROLE authenticated; SELECT set_config('request.jwt.claims', '{"sub":"${id(uid)}","role":"authenticated"}', false);`
const asService = `SET ROLE service_role;`
const count = (sql, n, label) =>
  `DO $t$ DECLARE c int; BEGIN SELECT count(*) INTO c FROM (${sql}) q; IF c <> ${n} THEN RAISE EXCEPTION '${label}: expected ${n}, got %', c; END IF; END $t$;`
const seeded = `INSERT INTO detachment_duplicate_dismissals (detachment_a_id, detachment_b_id, name_a, name_b, note) VALUES ('${id(DET_A)}', '${id(DET_B)}', 'A', 'B', 'first');`
const dismiss = (a, b, nameA, nameB, note) =>
  `SELECT * FROM dismiss_duplicate_pair('${id(a)}', '${id(b)}', '${nameA}', '${nameB}', '${note}', '${id(ADMIN)}')`
const SEES = 'SELECT 1 FROM detachment_duplicate_dismissals'
// s1 holds its row lock until s2 is seen BLOCKED on it (pattern:
// scripts/sql-arms/20261003100000-sa-payroll-submit-fingerprint.mjs).
const WAIT_FOR_S2 = `
DO $w$ DECLARE i int; BEGIN
  FOR i IN 1..100 LOOP
    PERFORM pg_stat_clear_snapshot();
    IF EXISTS (SELECT 1 FROM pg_stat_activity a WHERE a.application_name = 'race_s2'
               AND pg_backend_pid() = ANY (pg_blocking_pids(a.pid))) THEN RETURN; END IF;
    PERFORM pg_sleep(0.1);
  END LOOP;
  RAISE EXCEPTION 'race did not happen: s2 never blocked on s1';
END $w$;`

const migrationFile = 'supabase/migrations/20261009180000_detachment_duplicate_dismissals.sql'
const migration = readFileSync(migrationFile, 'utf8')

export default {
  fixture,
  payload: migration,
  arms: [
    // ── Reads: active admins only. ──
    { name: 'active admin reads a row', inject: seeded, check: as(ADMIN) + count(SEES, 1, 'admin sees'), expect: 'pass' },
    { name: 'super_admin (injected admin) reads a row', inject: seeded, check: as(SUPER) + count(SEES, 1, 'super sees'), expect: 'pass' },
    { name: 'guard reads 0 rows', inject: seeded, check: as(GUARD) + count(SEES, 0, 'guard sees'), expect: 'pass' },
    { name: 'inactive admin reads 0 rows', inject: seeded, check: as(INACTIVE_ADMIN) + count(SEES, 0, 'inactive sees'), expect: 'pass' },
    { name: 'profile-less user reads 0 rows', inject: seeded, check: as(NOPROFILE) + count(SEES, 0, 'noprofile sees'), expect: 'pass' },
    { name: 'CONTROL: with RLS off the guard assertion must fail (proves the read arms bite)',
      inject: seeded + ' ALTER TABLE detachment_duplicate_dismissals DISABLE ROW LEVEL SECURITY;',
      check: as(GUARD) + count(SEES, 0, 'guard sees'), expectError: 'guard sees: expected 0, got 1' },

    // ── Writes: never from a session, not even an active admin. ──
    { name: 'active admin cannot INSERT directly', check: as(ADMIN) + `INSERT INTO detachment_duplicate_dismissals (detachment_a_id, detachment_b_id, name_a, name_b) VALUES ('${id(DET_A)}', '${id(DET_B)}', 'A', 'B')`, expectError: 'permission denied' },
    { name: 'active admin cannot DELETE directly', inject: seeded, check: as(ADMIN) + `DELETE FROM detachment_duplicate_dismissals`, expectError: 'permission denied' },
    { name: 'active admin cannot UPDATE directly', inject: seeded, check: as(ADMIN) + `UPDATE detachment_duplicate_dismissals SET note = 'x'`, expectError: 'permission denied' },
    { name: 'active admin cannot EXECUTE the dismiss function', check: as(ADMIN) + dismiss(DET_A, DET_B, 'A', 'B', 'n') + ';', expectError: 'permission denied for function' },

    // ── Function: insert / keep / refresh, atomically. ──
    { name: 'service role: first dismiss inserts and returns the row',
      check: asService + count(dismiss(DET_A, DET_B, 'A', 'B', 'first'), 1, 'returned') + count(SEES + ` WHERE note = 'first'`, 1, 'stored'), expect: 'pass' },
    { name: 'service role: a second dismiss with the SAME names writes nothing and keeps the first note',
      inject: seeded,
      check: asService + count(dismiss(DET_A, DET_B, 'A', 'B', 'second'), 0, 'returned') + count(SEES + ` WHERE note = 'first'`, 1, 'first kept'), expect: 'pass' },
    { name: 'service role: a dismissal stored under OLD names is refreshed by a dismiss with the current names',
      inject: `INSERT INTO detachment_duplicate_dismissals (detachment_a_id, detachment_b_id, name_a, name_b, note) VALUES ('${id(DET_A)}', '${id(DET_B)}', 'A old', 'B', 'old');`,
      check: asService + count(dismiss(DET_A, DET_B, 'A', 'B', 'renamed'), 1, 'returned') + count(SEES + ` WHERE name_a = 'A' AND note = 'renamed'`, 1, 'refreshed') + count(SEES, 1, 'still one row'), expect: 'pass' },
    { name: 'service role: a request carrying names that no longer match the store is refused and writes nothing',
      inject: seeded,
      check: asService + dismiss(DET_A, DET_B, 'A2', 'B', 'late') + ';', expectError: 'stale_snapshot' },
    { name: 'service role: a terminated side is refused',
      inject: `UPDATE detachments SET status = 'terminated' WHERE id = '${id(DET_B)}';`,
      check: asService + dismiss(DET_A, DET_B, 'A', 'B', 'n') + ';', expectError: 'stale_snapshot' },
    { name: 'service role: stores of different clients are refused',
      inject: `UPDATE detachments SET client_id = '${id(901)}' WHERE id = '${id(DET_B)}';`,
      check: asService + dismiss(DET_A, DET_B, 'A', 'B', 'n') + ';', expectError: 'stale_snapshot' },
    ...[['A', DET_A, 'A2'], ['B', DET_B, 'B2']].map(([side, det, renamed]) => ({
      name: `RACE: a rename of store ${side} committing while the dismiss waits on the row lock makes the dismiss refuse (no write)`,
      race: {
        // s1 renames ${side} and holds the row lock until s2 is seen BLOCKED on it.
        s1: `BEGIN; UPDATE detachments SET name = '${renamed}' WHERE id = '${id(det)}'; ${WAIT_FOR_S2} COMMIT;`,
        // s2 first waits until s1 really holds its transaction lock, then dismisses with the OLD name.
        s2: `DO $g$ DECLARE i int; BEGIN
          FOR i IN 1..100 LOOP
            PERFORM pg_stat_clear_snapshot();
            IF EXISTS (SELECT 1 FROM pg_locks l JOIN pg_stat_activity a ON a.pid = l.pid
                       WHERE a.application_name = 'race_s1' AND l.locktype = 'transactionid' AND l.granted) THEN RETURN; END IF;
            PERFORM pg_sleep(0.1);
          END LOOP;
          RAISE EXCEPTION 'race did not start: s1 never held its lock';
        END $g$; ${asService} ${dismiss(DET_A, DET_B, 'A', 'B', 'late')};`,
      },
      // The runner reports the FIRST error in the combined output, so a postcondition here would be masked by
      // s2's expected error; the raise itself aborts s2's statement, so nothing can have been written.
      // A lock narrowed to p_a alone lets s2 pass the B arm without blocking: s1 then fails 'race did not happen'.
      check: 'SELECT 1;', expectError: 'stale_snapshot',
    })),
    { name: 'CHECK rejects a >= b', check: asService + dismiss(DET_B, DET_A, 'B', 'A', 'n') + ';', expectError: 'detachment_duplicate_dismissals_ordered' },
    { name: 'CHECK rejects a note over 500 chars', check: asService + `SELECT * FROM dismiss_duplicate_pair('${id(DET_A)}', '${id(DET_B)}', 'A', 'B', repeat('x', 501), null);`, expectError: 'detachment_duplicate_dismissals_note_len' },
    { name: 'deleting a detachment cascades its dismissals', inject: seeded,
      check: `DELETE FROM detachments WHERE id = '${id(DET_B)}';` + count(SEES, 0, 'cascade'), expect: 'pass' },

    // ── Replay safety. ──
    { name: 'migration is replay-safe (applied twice) and still enforces', payload: migration + '\n' + migration, inject: seeded,
      check: as(ADMIN) + count(SEES, 1, 'admin sees') + 'RESET ROLE;' + as(GUARD) + count(SEES, 0, 'guard sees')
        + 'RESET ROLE;' + asService + count(dismiss(DET_A, DET_C, 'A', 'C', 'n'), 1, 'fn works'), expect: 'pass' },
  ],
}
