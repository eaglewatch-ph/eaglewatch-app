// Termination-date guard (20261007140000). Proves:
//   (1) guard trigger: a store can't BECOME terminated without a date (UPDATE + INSERT); a legacy undated terminated
//       row stays editable; an existing date can't be erased; an active store can't hold a date; dates ≤ today (PHT)
//       and ≥ start_date, start_date-only edits included; ±infinity refused;
//   (2) reactivation: undated → allowed anywhere, end_date cleared; dated → refused without the intent setting,
//       allowed (and cleared) with it;
//   (3) authority: inactive admin / SA (via an sa_update-shaped policy) / guard can't change status or end_date;
//       the SA can still change other columns; service role (no uid) can;
//   (4) history: every INSERT and every status/end_date change logs one row with batch/kind from the settings;
//       a change to another column logs nothing; authenticated can't write it; admins read it, inactive admins don't;
//   (5) closures: admins insert/delete, inactive admins and SAs can't; any active user reads;
//   (6) detachment_today_pht() ignores the session time zone.
//   (7) RPCs: set_detachment_status / save_detachment_lifecycle / undo_detachment_status_batch — counts, validation, stale,
//       reactivation + closures, settings restored (with a bite), undo rules, and three two-session races
//       (lock-order vs a renumber-shaped writer + its deadlock bite, concurrent undos), and an undo whose restoring UPDATE
//       touches 0 rows (RLS) is skipped as 'not visible', never counted restored (+ bite).
//   Added in the Task 1-2 fix rounds: restore_undated (the only way back to an undated termination, from an active row only);
//       the 'reopened' intent clearing a dated end_date; an SA UPDATE that re-states the CURRENT status (the guard is
//       change-based); a no-guard bite; settings-restore probes + success-path bites for save_detachment_lifecycle and
//       undo_detachment_status_batch; owner / INSERT-batch undo refusals (+ bites); a legacy store's first date and a
//       dated->dated correction under undo; closure removal when a store is restored; stale start_date / end_date alone.
//   Arms present in the file that the lists above do not name: the PHT midnight pins (today pinned to 2020-06-15 accepts
//       today and refuses tomorrow) with their UTC-day and local-clock bites; reopening the day after the end date writes
//       no empty closure; undo refused when it is not the latest change to the store, refused after a day, and a restored
//       date that now precedes a moved start_date is skipped with a reason.
// replay-ok: Disposable SQL test fixture with synthetic rows, not a migration generator.
import { readFileSync } from 'node:fs'

const id = (n) => `00000000-0000-0000-0000-${String(n).padStart(12, '0')}`
const ADMIN = 1, INACTIVE_ADMIN = 2, SA = 3, GUARD = 4
const ALPHA = 11, BRAVO = 12, CHARLIE = 13, DELTA = 14, ECHO = 15, FOX = 16
const CLIENT = 900

const fixture = `
CREATE SCHEMA auth;
CREATE FUNCTION auth.uid() RETURNS uuid LANGUAGE sql STABLE
  AS $$ SELECT (nullif(current_setting('request.jwt.claims', true), '')::jsonb->>'sub')::uuid $$;
GRANT USAGE ON SCHEMA auth TO authenticated, anon;
GRANT EXECUTE ON FUNCTION auth.uid() TO authenticated, anon;
CREATE TABLE public.profiles (id uuid PRIMARY KEY, roles text[] NOT NULL DEFAULT '{}', active boolean NOT NULL DEFAULT true);
CREATE FUNCTION public.is_admin() RETURNS boolean LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public
  AS $$ SELECT EXISTS (SELECT 1 FROM public.profiles WHERE id = auth.uid() AND roles @> ARRAY['admin']) $$;
CREATE FUNCTION public.is_active_user() RETURNS boolean LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public
  AS $$ SELECT coalesce((SELECT active FROM public.profiles WHERE id = auth.uid()), false) $$;
GRANT EXECUTE ON FUNCTION public.is_admin(), public.is_active_user() TO authenticated;
CREATE TABLE public.clients (id uuid PRIMARY KEY, gapless_store_groups boolean NOT NULL DEFAULT false);
GRANT SELECT ON public.clients TO authenticated;
CREATE TABLE public.detachments (
  id uuid PRIMARY KEY, name text NOT NULL, client_id uuid,
  status text NOT NULL DEFAULT 'operational' CONSTRAINT detachments_status_check CHECK (status IN ('operational','single_post','terminated')),
  start_date date, end_date date, duty_ds_start time);
ALTER TABLE public.detachments ENABLE ROW LEVEL SECURITY;
CREATE POLICY d_read ON public.detachments FOR SELECT TO authenticated USING (public.is_active_user());
CREATE POLICY d_admin_upd ON public.detachments FOR UPDATE TO authenticated
  USING (public.is_active_user() AND public.is_admin()) WITH CHECK (public.is_active_user() AND public.is_admin());
-- Stands in for prod's "detachments: sa_update" (the SA supervises client ${CLIENT}).
CREATE POLICY d_sa_upd ON public.detachments FOR UPDATE TO authenticated
  USING (public.is_active_user() AND auth.uid() = '${id(SA)}' AND client_id = '${id(CLIENT)}')
  WITH CHECK (public.is_active_user() AND auth.uid() = '${id(SA)}' AND client_id = '${id(CLIENT)}');
CREATE POLICY d_admin_ins ON public.detachments FOR INSERT TO authenticated WITH CHECK (public.is_active_user() AND public.is_admin());
GRANT SELECT, INSERT, UPDATE ON public.detachments TO authenticated;
INSERT INTO public.profiles VALUES
  ('${id(ADMIN)}', ARRAY['admin'], true), ('${id(INACTIVE_ADMIN)}', ARRAY['admin'], false),
  ('${id(SA)}', ARRAY['security_assistant'], true), ('${id(GUARD)}', ARRAY['guard'], true);
INSERT INTO public.clients VALUES ('${id(CLIENT)}', true);
INSERT INTO public.detachments (id, name, client_id, status, start_date, end_date) VALUES
  ('${id(ALPHA)}',   'Alpha',   '${id(CLIENT)}', 'operational', NULL, NULL),
  ('${id(BRAVO)}',   'Bravo',   '${id(CLIENT)}', 'single_post', '2026-03-01', NULL),
  ('${id(CHARLIE)}', 'Charlie', '${id(CLIENT)}', 'terminated',  NULL, NULL),
  ('${id(DELTA)}',   'Delta',   '${id(CLIENT)}', 'terminated',  NULL, '2026-09-01'),
  ('${id(ECHO)}',    'Echo',    '${id(CLIENT)}', 'operational', '2099-01-01', NULL),
  ('${id(FOX)}',     'Foxtrot', '${id(CLIENT)}', 'operational', NULL, NULL);
-- Stand-in for prod's store_groups_lock_first: a renumber-shaped writer takes the store-group advisory lock BEFORE its row.
CREATE FUNCTION public.sg_lock_first() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN
  IF EXISTS (SELECT 1 FROM public.clients WHERE gapless_store_groups) THEN PERFORM pg_advisory_xact_lock(hashtext('store_group_renumber')); END IF;
  RETURN NULL; END $$;
CREATE TRIGGER store_groups_lock_upd BEFORE UPDATE OF name, status ON public.detachments FOR EACH STATEMENT EXECUTE FUNCTION public.sg_lock_first();
CREATE TABLE public.race_results (session text PRIMARY KEY, outcome text);
GRANT ALL ON public.race_results TO authenticated;
`

const q = (s) => `'${s.replace(/'/g, "''")}'`
// Fails CLOSED: a NULL condition is a failure.
const assert = (cond, msg) => `DO $t$ BEGIN IF NOT coalesce((${cond}), false) THEN RAISE EXCEPTION ${q(msg)}; END IF; END $t$;`
// The statement must raise an error whose message contains `needle`; anything else (or success) fails the arm.
const refuses = (stmt, needle, label) => `DO $t$ BEGIN
  BEGIN ${stmt.trimEnd().replace(/;$/, '')};
  EXCEPTION WHEN OTHERS THEN
    IF strpos(SQLERRM, ${q(needle)}) > 0 THEN RETURN; END IF;
    RAISE EXCEPTION '%: wrong error: %', ${q(label)}, SQLERRM;
  END;
  RAISE EXCEPTION '%: was accepted', ${q(label)};
END $t$;`
const as = (uid) => `SET ROLE authenticated; SELECT set_config('request.jwt.claims', '{"sub":"${id(uid)}","role":"authenticated"}', false);`
const asService = `RESET ROLE; SELECT set_config('request.jwt.claims', '', false);`
const TODAY = `public.detachment_today_pht()`
const st = (n) => `(SELECT status FROM public.detachments WHERE id = '${id(n)}')`
const ed = (n) => `(SELECT end_date FROM public.detachments WHERE id = '${id(n)}')`
const hist = (n) => `(SELECT count(*) FROM public.detachment_status_history WHERE detachment_id = '${id(n)}')`
const withSetting = (k, v, stmt) => `DO $s$ BEGIN PERFORM set_config(${q(k)}, ${q(v)}, true); ${stmt}; END $s$;`

const PAYLOAD = readFileSync('supabase/migrations/20261007140000_detachment_termination_guard.sql', 'utf8')
// The migration's guard function with v_today computed locally (UTC clock) instead of via detachment_today_pht(). Built by split/join.
const GUARD_LOCAL_CLOCK = (() => {
  const head = 'CREATE OR REPLACE FUNCTION public.detachments_termination_guard()'
  const start = PAYLOAD.indexOf(head)
  if (start < 0) throw new Error('guard function not found in migration')
  const tail = 'END $$;'
  const end = PAYLOAD.indexOf(tail, start)
  if (end < 0) throw new Error('guard function end not found in migration')
  const fn = PAYLOAD.slice(start, end + tail.length)
  const needle = 'v_today   date := public.detachment_today_pht();'
  if (!fn.includes(needle)) throw new Error('v_today needle not found in guard function')
  return fn.split(needle).join("v_today   date := (now() AT TIME ZONE 'UTC')::date;")
})()
const PIN_2020 = `CREATE OR REPLACE FUNCTION public.detachment_today_pht() RETURNS date LANGUAGE sql STABLE AS $$ SELECT date '2020-06-15' $$;`
const pinnedCheck = as(ADMIN) +
  `UPDATE public.detachments SET status = 'terminated', end_date = '2020-06-15' WHERE id = '${id(FOX)}';` +
  refuses(`UPDATE public.detachments SET status = 'terminated', end_date = '2020-06-16' WHERE id = '${id(ALPHA)}'`, "can't be after today", 'tomorrow')

const setStatus = (ids, status, extra = '') =>
  `SELECT * FROM public.set_detachment_status(ARRAY[${ids.map((n) => `'${id(n)}'::uuid`).join(',')}], '${status}'${extra})`
const lastBatch = `(SELECT batch_id FROM public.detachment_status_history WHERE batch_id IS NOT NULL ORDER BY id DESC LIMIT 1)`
const closures = (n) => `(SELECT count(*) FROM public.detachment_closures WHERE detachment_id = '${id(n)}')`
const PRIOR = `PERFORM set_config('eaglewatch.status_batch', 'prior-b', true); PERFORM set_config('eaglewatch.status_kind', 'prior-k', true); PERFORM set_config('eaglewatch.reactivation', 'prior-r', true);`
const SAME = `current_setting('eaglewatch.status_batch', true) = 'prior-b' AND current_setting('eaglewatch.status_kind', true) = 'prior-k' AND current_setting('eaglewatch.reactivation', true) = 'prior-r'`
const SETTINGS_PROBE = `BEGIN;
DO $p$ BEGIN
  ${PRIOR}
  PERFORM * FROM public.set_detachment_status(ARRAY['${id(DELTA)}'::uuid], 'operational', NULL, 'mistake');
  IF NOT (${SAME}) THEN RAISE EXCEPTION 'settings leaked after success'; END IF;
  BEGIN PERFORM * FROM public.set_detachment_status(ARRAY['${id(ALPHA)}'::uuid], 'terminated', public.detachment_today_pht() + 5);
  EXCEPTION WHEN OTHERS THEN NULL; END;
  IF NOT (${SAME}) THEN RAISE EXCEPTION 'settings leaked after failure'; END IF;
END $p$;
COMMIT;`

// Mutation controls are built from the migration's own text, by split/join (String.replace turns `$$` into `$`), and
// every needle must match EXACTLY once or the spec fails loudly.
const MIGRATION = readFileSync('supabase/migrations/20261007140000_detachment_termination_guard.sql', 'utf8')
const isolateFn = (name, mustInclude, mustExclude = []) => {
  const head = `CREATE OR REPLACE FUNCTION public.${name}(`
  const start = MIGRATION.indexOf(head)
  if (start === -1) throw new Error(`bite setup: ${name} not found in the migration`)
  const tail = 'END $$;'
  const end = MIGRATION.indexOf(tail, start)
  if (end === -1) throw new Error(`bite setup: end of ${name} not found`)
  const fn = MIGRATION.slice(start, end + tail.length)
  if (!fn.includes(mustInclude) || mustExclude.some((x) => fn.includes(x))) throw new Error(`bite setup: could not isolate ${name}`)
  return fn
}
const SET_STATUS_FN = isolateFn('set_detachment_status', 'RETURNS TABLE (batch_id uuid, changed int, unchanged int, stale int)', ['save_detachment_lifecycle'])
const LIFECYCLE_FN = isolateFn('save_detachment_lifecycle', 'RETURNS TABLE (batch_id uuid, outcome text)', ['undo_detachment_status_batch'])
const UNDO_FN = isolateFn('undo_detachment_status_batch', 'RETURNS TABLE (restored int, skipped int, details jsonb)')
const mutateOnce = (text, needle, replacement, what) => {
  const parts = text.split(needle)
  if (parts.length !== 2) throw new Error(`bite setup: ${what} needle matched ${parts.length - 1} times (expected exactly 1)`)
  return parts.join(replacement)
}
// set_detachment_status with the SUCCESS-path restore lines removed (the exception-path restore stays).
const SUCCESS_RESTORE = `    END LOOP;\n    PERFORM set_config('eaglewatch.status_batch', v_prev_batch, true);\n    PERFORM set_config('eaglewatch.status_kind', v_prev_kind, true);\n    PERFORM set_config('eaglewatch.reactivation', v_prev_react, true);\n`
const SETTINGS_BITE_INJECT = mutateOnce(SET_STATUS_FN, SUCCESS_RESTORE, '    END LOOP;\n', 'success-path restore block')
// set_detachment_status with its store-group advisory lock removed (the lock-order bite).
const LOCK_LINE = `    PERFORM pg_advisory_xact_lock(hashtext('store_group_renumber'));\n`
const NO_LOCK_INJECT = mutateOnce(SET_STATUS_FN, LOCK_LINE, '', 'advisory-lock line')

// Success-path restore removed from save_detachment_lifecycle / undo_detachment_status_batch (the exception-path restore stays).
const RESTORE3 = `    PERFORM set_config('eaglewatch.status_batch', v_prev_batch, true);\n    PERFORM set_config('eaglewatch.status_kind', v_prev_kind, true);\n    PERFORM set_config('eaglewatch.reactivation', v_prev_react, true);\n`
const LIFECYCLE_BITE_INJECT = mutateOnce(LIFECYCLE_FN, `${RESTORE3}  EXCEPTION WHEN OTHERS THEN\n`, '  EXCEPTION WHEN OTHERS THEN\n', 'lifecycle success-path restore block')
const RESTORE4 = `${RESTORE3}    PERFORM set_config('eaglewatch.restore_undated', v_prev_restore, true);\n`
const UNDO_SETTINGS_BITE_INJECT = mutateOnce(UNDO_FN, `${RESTORE4}  EXCEPTION WHEN OTHERS THEN\n`, '  EXCEPTION WHEN OTHERS THEN\n', 'undo success-path restore block')
// The same probe for the other two RPCs' success paths (non-empty priors, one transaction). The lifecycle save is a
// dated reactivation (its batch is then undone inside the same transaction); a caught failure follows the save.
const SAME_ALL = `${SAME} AND current_setting('eaglewatch.restore_undated', true) = 'prior-u'`
const SETTINGS_PROBE_LIFECYCLE_UNDO = `BEGIN;
DO $p$ DECLARE v_b uuid; BEGIN
  ${PRIOR} PERFORM set_config('eaglewatch.restore_undated', 'prior-u', true);
  SELECT l.batch_id INTO v_b FROM public.save_detachment_lifecycle('${id(DELTA)}', 'operational', NULL, NULL, 'mistake', NULL, 'terminated', NULL, '2026-09-01') l;
  IF v_b IS NULL THEN RAISE EXCEPTION 'probe setup: lifecycle save made no batch'; END IF;
  IF NOT (${SAME_ALL}) THEN RAISE EXCEPTION 'lifecycle settings leaked after success'; END IF;
  BEGIN PERFORM * FROM public.save_detachment_lifecycle('${id(ALPHA)}', 'terminated', NULL, public.detachment_today_pht() + 5, NULL, NULL, 'operational', NULL, NULL);
  EXCEPTION WHEN OTHERS THEN NULL; END;
  IF NOT (${SAME_ALL}) THEN RAISE EXCEPTION 'lifecycle settings leaked after failure'; END IF;
  PERFORM * FROM public.undo_detachment_status_batch(v_b);
  IF NOT (${SAME_ALL}) THEN RAISE EXCEPTION 'undo settings leaked after success'; END IF;
  IF (SELECT status FROM public.detachments WHERE id = '${id(DELTA)}') <> 'terminated' THEN RAISE EXCEPTION 'probe setup: undo did not restore'; END IF;
END $p$;
COMMIT;`
// Undo owner check: the batch's history rows belong to ANOTHER user (changed_by rewritten as the service role) while the
// caller is a real admin who can read them — so only the changed_by condition can refuse it (not RLS, not the age check).
const OWNER_CHECK = as(ADMIN) +
  `CREATE TEMP TABLE r AS ${setStatus([ALPHA], 'single_post')};` +
  asService + `UPDATE public.detachment_status_history SET changed_by = '${id(SA)}' WHERE batch_id = (SELECT batch_id FROM r);` +
  as(ADMIN) + refuses(`PERFORM * FROM public.undo_detachment_status_batch((SELECT batch_id FROM r))`, 'can no longer be undone', 'owner') +
  assert(`${st(ALPHA)} = 'single_post'`, 'owner: undo wrote anyway')
// A batch whose history row is an INSERT (old_status IS NULL), by the calling admin: only the old_status condition can refuse it.
const INSERT_CHECK = as(ADMIN) +
  withSetting('eaglewatch.status_batch', id(777), `INSERT INTO public.detachments (id, name, status) VALUES ('${id(99)}', 'Stub', 'operational')`) +
  asService + assert(`(SELECT count(*) FROM public.detachment_status_history WHERE batch_id = '${id(777)}' AND old_status IS NULL AND changed_by = '${id(ADMIN)}') = 1`, 'insert probe setup: history row not as expected') +
  as(ADMIN) + refuses(`PERFORM * FROM public.undo_detachment_status_batch('${id(777)}')`, 'can no longer be undone', 'insert batch')
const OWNER_BITE_INJECT = mutateOnce(UNDO_FN, 'x.changed_by IS DISTINCT FROM auth.uid() OR ', '', 'undo owner condition')
const INSERT_BITE_INJECT = mutateOnce(UNDO_FN, ' OR x.old_status IS NULL', '', 'undo old_status IS NULL condition')
// A row the caller can READ but not UPDATE (a restrictive UPDATE policy added after the change was made): the restoring UPDATE
// touches 0 rows, so undo must count it skipped ('not visible'), keep its closure, and NOT claim it restored.
const NOT_VISIBLE_CHECK = as(ADMIN) +
  `CREATE TEMP TABLE r AS SELECT * FROM public.set_detachment_status(ARRAY['${id(DELTA)}'::uuid], 'operational', NULL, 'reopened', '2026-10-01');` +
  assert(`${closures(DELTA)} = 1 AND ${st(DELTA)} = 'operational'`, 'not-visible setup') +
  asService + `CREATE POLICY hide_delta ON public.detachments AS RESTRICTIVE FOR UPDATE TO authenticated USING (id <> '${id(DELTA)}');` +
  as(ADMIN) + `CREATE TEMP TABLE u AS SELECT * FROM public.undo_detachment_status_batch((SELECT batch_id FROM r));` +
  assert(`(SELECT restored FROM u) = 0 AND (SELECT skipped FROM u) = 1`, 'not visible: counted restored') +
  assert(`(SELECT details->0->>'reason' FROM u) = 'not visible' AND (SELECT (details->0->>'restored')::boolean FROM u) = false`, 'not visible: reason') +
  assert(`${st(DELTA)} = 'operational'`, 'not visible: row changed anyway') +
  assert(`${closures(DELTA)} = 1`, 'not visible: closure deleted although nothing was restored')
// The same undo with the post-UPDATE row-count check removed (it then counts the 0-row UPDATE as a restore).
const NOT_VISIBLE_IF = `      -- A 0-row UPDATE (RLS hid the row from this caller) is NOT a restore: skip it, keep its closure, don't count it.\n      IF NOT v_found THEN\n        v_skipped := v_skipped + 1;\n        v_details := v_details || jsonb_build_object('detachment_id', h.detachment_id, 'restored', false, 'reason', 'not visible');\n        CONTINUE;\n      END IF;\n`
const NOT_VISIBLE_BITE_INJECT = mutateOnce(UNDO_FN, NOT_VISIBLE_IF, '', 'undo not-visible block')

// ── race plumbing (modelled on 20261005150000-sa-payroll-dmc-window-unique.mjs) ──
const upsertResult = (who, expr) => `INSERT INTO public.race_results VALUES ('${who}', ${expr}) ON CONFLICT (session) DO UPDATE SET outcome = EXCLUDED.outcome`
// s1 holds its transaction (and the advisory lock) until s2 is seen BLOCKED on it; only then does it go on.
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
// s2 first waits (as superuser) until s1 actually HOLDS an advisory lock, so a slow s1 connect can't let s2 win.
const S2_GATE = `DO $g$ DECLARE i int; BEGIN
  FOR i IN 1..100 LOOP
    PERFORM pg_stat_clear_snapshot();
    IF EXISTS (SELECT 1 FROM pg_locks WHERE locktype = 'advisory' AND granted AND pid <> pg_backend_pid()) THEN RETURN; END IF;
    PERFORM pg_sleep(0.1);
  END LOOP;
  RAISE EXCEPTION 'race setup: s1 never took the advisory lock';
END $g$;`
// (1) renumber-shaped writer (advisory lock, THEN the row) vs set_detachment_status on the same store.
const RENUMBER_RACE = {
  s1: `BEGIN;
DO $r$ BEGIN
  PERFORM pg_advisory_xact_lock(hashtext('store_group_renumber'));
  ${upsertResult('s1', `'locked'`)};
EXCEPTION WHEN OTHERS THEN ${upsertResult('s1', 'SQLSTATE')}; END $r$;
${WAIT_FOR_S2}
DO $r$ BEGIN
  UPDATE public.detachments SET name = 'renumbered' WHERE id = '${id(ALPHA)}';
  ${upsertResult('s1', `'ok'`)};
EXCEPTION WHEN OTHERS THEN ${upsertResult('s1', 'SQLSTATE')}; END $r$;
COMMIT;`,
  s2: `${S2_GATE}
${as(ADMIN)}
DO $x$ BEGIN
  PERFORM * FROM public.set_detachment_status(ARRAY['${id(ALPHA)}'::uuid], 'single_post');
  ${upsertResult('s2', `'ok'`)};
EXCEPTION WHEN OTHERS THEN ${upsertResult('s2', 'SQLSTATE')}; END $x$;`,
}
// (3) two concurrent undos of one batch (the batch id is parked in race_batch by the arm's inject).
const undoOf = (who) => `DO $x$ DECLARE v record; BEGIN
  SELECT * INTO v FROM public.undo_detachment_status_batch((SELECT batch_id FROM public.race_batch));
  ${upsertResult(who, `v.restored::text || ':' || coalesce(v.details->0->>'restored', '')`)};
EXCEPTION WHEN OTHERS THEN ${upsertResult(who, 'SQLSTATE')}; END $x$;`
const UNDO_RACE = {
  s1: `BEGIN;\n${as(ADMIN)}\n${undoOf('s1')}\n${WAIT_FOR_S2}\nCOMMIT;`,
  s2: `${S2_GATE}\n${as(ADMIN)}\n${undoOf('s2')}`,
}

export default {
  fixture,
  payload: PAYLOAD,
  arms: [
    { name: 'guard: becoming terminated needs a date (UPDATE and INSERT)',
      check: as(ADMIN) +
        refuses(`UPDATE public.detachments SET status = 'terminated' WHERE id = '${id(ALPHA)}'`, 'Set a termination date', 'update w/o date') +
        refuses(`INSERT INTO public.detachments (id, name, status) VALUES ('${id(99)}', 'Stub', 'terminated')`, 'Set a termination date', 'insert w/o date') +
        `UPDATE public.detachments SET status = 'terminated', end_date = ${TODAY} WHERE id = '${id(ALPHA)}';` +
        assert(`${st(ALPHA)} = 'terminated' AND ${ed(ALPHA)} = ${TODAY}`, 'dated termination not saved'),
      expect: 'pass' },
    { name: 'guard: legacy undated terminated row stays editable; a date cannot be erased',
      check: as(ADMIN) +
        `UPDATE public.detachments SET name = 'Charlie renamed', start_date = NULL WHERE id = '${id(CHARLIE)}';` +
        `UPDATE public.detachments SET end_date = NULL WHERE id = '${id(CHARLIE)}';` +   // null → null: no change, allowed
        assert(`(SELECT name FROM public.detachments WHERE id = '${id(CHARLIE)}') = 'Charlie renamed'`, 'legacy edit blocked') +
        refuses(`UPDATE public.detachments SET end_date = NULL WHERE id = '${id(DELTA)}'`, 'Set a termination date', 'erase date') +
        `UPDATE public.detachments SET end_date = '2026-08-15' WHERE id = '${id(DELTA)}';` +
        assert(`${ed(DELTA)} = '2026-08-15'`, 'date correction refused'),
      expect: 'pass' },
    { name: 'guard: date rules (future, before start incl. start-only edit, infinity) — never skipped',
      check: as(ADMIN) +
        refuses(`UPDATE public.detachments SET status = 'terminated', end_date = ${TODAY} + 1 WHERE id = '${id(FOX)}'`, "can't be after today", 'future') +
        refuses(`UPDATE public.detachments SET status = 'terminated', end_date = '2026-02-01' WHERE id = '${id(BRAVO)}'`, "before the store's start date", 'before start') +
        refuses(`UPDATE public.detachments SET start_date = '2026-09-02' WHERE id = '${id(DELTA)}'`, "before the store's start date", 'start-only edit') +
        refuses(`UPDATE public.detachments SET end_date = 'infinity' WHERE id = '${id(DELTA)}'`, 'real date', 'infinity') +
        refuses(withSetting('eaglewatch.restore_undated', 'on', `UPDATE public.detachments SET status = 'terminated', end_date = ${TODAY} + 3 WHERE id = '${id(FOX)}'`), "can't be after today", 'restore setting does not skip date rules'),
      expect: 'pass' },
    { name: 'guard: an active store never holds a date',
      check: as(ADMIN) +
        refuses(`UPDATE public.detachments SET end_date = ${TODAY} WHERE id = '${id(ALPHA)}'`, "active store can't have a termination date", 'active + date') +
        // DISABLE TRIGGER needs table ownership, so it runs as the service role; the refusal stays on the UPDATE (as admin).
        asService + `ALTER TABLE public.detachments DISABLE TRIGGER detachments_termination_guard;` + as(ADMIN) +
        refuses(`UPDATE public.detachments SET end_date = ${TODAY} WHERE id = '${id(ALPHA)}'`, 'detachments_active_has_no_end_date', 'CHECK backstop'),
      expect: 'pass' },
    { name: 'reactivation: undated clears freely; dated needs the intent setting and clears',
      check: as(ADMIN) +
        `UPDATE public.detachments SET status = 'operational' WHERE id = '${id(CHARLIE)}';` +
        assert(`${st(CHARLIE)} = 'operational' AND ${ed(CHARLIE)} IS NULL`, 'undated reactivation') +
        refuses(`UPDATE public.detachments SET status = 'operational' WHERE id = '${id(DELTA)}'`, 'Use Reactivate', 'dated w/o intent') +
        withSetting('eaglewatch.reactivation', 'mistake', `UPDATE public.detachments SET status = 'single_post' WHERE id = '${id(DELTA)}'`) +
        assert(`${st(DELTA)} = 'single_post' AND ${ed(DELTA)} IS NULL`, 'dated reactivation did not clear'),
      expect: 'pass' },
    { name: 'restore_undated: the only way back to an undated termination, and only from an active row',
      check: as(ADMIN) +
        refuses(`UPDATE public.detachments SET status = 'terminated' WHERE id = '${id(ALPHA)}'`, 'Set a termination date', 'no setting') +
        withSetting('eaglewatch.restore_undated', 'on', `UPDATE public.detachments SET status = 'terminated' WHERE id = '${id(ALPHA)}'`) +
        assert(`${st(ALPHA)} = 'terminated' AND ${ed(ALPHA)} IS NULL`, 'restore_undated did not restore') +
        refuses(withSetting('eaglewatch.restore_undated', 'on', `UPDATE public.detachments SET end_date = NULL WHERE id = '${id(DELTA)}'`), 'Set a termination date', 'setting must not allow erasing a date'),
      expect: 'pass' },
    { name: 'authority: inactive admin, SA, guard refused on status/end_date; SA may edit other columns; service role may',
      check:
        as(INACTIVE_ADMIN) + `UPDATE public.detachments SET status = 'single_post' WHERE id = '${id(ALPHA)}';` + // RLS: 0 rows
        as(SA) + refuses(`UPDATE public.detachments SET status = 'single_post' WHERE id = '${id(ALPHA)}'`, 'Only admins', 'SA status') +
        refuses(`UPDATE public.detachments SET status = 'terminated', end_date = ${TODAY} WHERE id = '${id(ALPHA)}'`, 'Only admins', 'SA terminate') +
        `UPDATE public.detachments SET duty_ds_start = '08:00' WHERE id = '${id(ALPHA)}';` +
        as(GUARD) + `UPDATE public.detachments SET status = 'single_post' WHERE id = '${id(ALPHA)}';` + // RLS: 0 rows
        asService + assert(`${st(ALPHA)} = 'operational' AND (SELECT duty_ds_start FROM public.detachments WHERE id = '${id(ALPHA)}') = '08:00'`, 'authority wrong') +
        `UPDATE public.detachments SET status = 'single_post' WHERE id = '${id(ALPHA)}';` +
        assert(`${st(ALPHA)} = 'single_post'`, 'service role refused'),
      expect: 'pass' },
    { name: 'history: insert + status/date changes log once each with batch/kind; other columns log nothing',
      check: asService +
        assert(`${hist(ALPHA)} = 0`, 'fixture rows predate the trigger') +
        `UPDATE public.detachments SET name = 'A2' WHERE id = '${id(ALPHA)}';` +
        assert(`${hist(ALPHA)} = 0`, 'name change logged') +
        withSetting('eaglewatch.status_batch', id(777), `PERFORM set_config('eaglewatch.status_kind', 'change', true); UPDATE public.detachments SET status = 'terminated', end_date = ${TODAY} WHERE id = '${id(ALPHA)}'`) +
        assert(`(SELECT count(*) FROM public.detachment_status_history WHERE detachment_id = '${id(ALPHA)}' AND batch_id = '${id(777)}' AND kind = 'change' AND old_status = 'operational' AND new_status = 'terminated' AND new_end_date = ${TODAY}) = 1`, 'terminate not logged') +
        `INSERT INTO public.detachments (id, name, status, end_date) VALUES ('${id(98)}', 'Stub', 'terminated', '2020-01-31');` +
        assert(`(SELECT count(*) FROM public.detachment_status_history WHERE detachment_id = '${id(98)}' AND old_status IS NULL AND kind = 'change') = 1`, 'insert not logged') +
        as(ADMIN) + `UPDATE public.detachments SET status = 'single_post' WHERE id = '${id(FOX)}';` + asService +
        assert(`(SELECT count(*) FROM public.detachment_status_history WHERE detachment_id = '${id(FOX)}' AND changed_by = '${id(ADMIN)}' AND old_status = 'operational' AND new_status = 'single_post') = 1`, 'changed_by not the admin'),
      expect: 'pass' },
    { name: 'history + closures RLS: admin reads history; inactive admin/SA do not; nobody writes history; closures admin-only writes',
      check: asService +
        `INSERT INTO public.detachment_status_history (detachment_id, new_status) VALUES ('${id(ALPHA)}', 'operational');` +
        as(ADMIN) + assert(`(SELECT count(*) FROM public.detachment_status_history) = 1`, 'admin cannot read history') +
        refuses(`INSERT INTO public.detachment_status_history (detachment_id, new_status) VALUES ('${id(ALPHA)}', 'x')`, 'permission denied', 'history insert') +
        `INSERT INTO public.detachment_closures (detachment_id, closed_from, closed_to, batch_id) VALUES ('${id(DELTA)}', '2026-09-02', '2026-09-30', '${id(5)}');` +
        as(INACTIVE_ADMIN) + assert(`(SELECT count(*) FROM public.detachment_status_history) = 0`, 'inactive admin reads history') +
        refuses(`INSERT INTO public.detachment_closures (detachment_id, closed_from, closed_to, batch_id) VALUES ('${id(DELTA)}', '2026-09-02', '2026-09-03', '${id(6)}')`, 'row-level security', 'inactive admin closure insert') +
        as(SA) + assert(`(SELECT count(*) FROM public.detachment_closures) = 1`, 'active user cannot read closures') +
        assert(`(SELECT count(*) FROM public.detachment_status_history) = 0`, 'SA reads history') +
        refuses(`INSERT INTO public.detachment_closures (detachment_id, closed_from, closed_to, batch_id) VALUES ('${id(DELTA)}', '2026-09-02', '2026-09-03', '${id(6)}')`, 'row-level security', 'SA closure insert') +
        `DELETE FROM public.detachment_closures;` + asService + assert(`(SELECT count(*) FROM public.detachment_closures) = 1`, 'SA deleted a closure') +
        as(ADMIN) + `INSERT INTO public.detachment_closures (detachment_id, closed_from, closed_to, batch_id) VALUES ('${id(DELTA)}', '2026-10-01', '2026-10-02', '${id(7)}');` +
        assert(`(SELECT count(*) FROM public.detachment_closures) = 2`, 'admin cannot insert a closure') +
        `DELETE FROM public.detachment_closures;` + asService + assert(`(SELECT count(*) FROM public.detachment_closures) = 0`, 'admin cannot delete closures'),
      expect: 'pass' },
    { name: 'PHT day of fixed instants either side of Manila midnight, in any session time zone',
      check: ['UTC', 'Pacific/Kiritimati', 'America/Adak'].map((tz) => `SET timezone = '${tz}';` +
        assert(`public.pht_date_of('2026-10-06 15:59:59+00') = date '2026-10-06'`, `23:59:59 PHT wrong in ${tz}`) +
        assert(`public.pht_date_of('2026-10-06 16:00:00+00') = date '2026-10-07'`, `00:00 PHT wrong in ${tz}`) +
        assert(`${TODAY} = public.pht_date_of(now())`, `today not via pht_date_of in ${tz}`)).join(''),
      expect: 'pass' },
    { name: 'bite: a UTC-day implementation fails the midnight instants',
      inject: `CREATE OR REPLACE FUNCTION public.pht_date_of(p_at timestamptz) RETURNS date LANGUAGE sql IMMUTABLE AS $$ SELECT (p_at AT TIME ZONE 'UTC')::date $$;`,
      check: assert(`public.pht_date_of('2026-10-06 16:00:00+00') = date '2026-10-07'`, 'bite: utc day'),
      expectError: 'bite: utc day' },
    { name: 'PHT midnight: with today pinned, today is accepted and tomorrow refused',
      inject: PIN_2020,
      check: pinnedCheck,
      expect: 'pass' },
    { name: 'bite: a guard that reads the clock itself ignores the pinned detachment_today_pht() — tomorrow (2020-06-16) is accepted',
      inject: GUARD_LOCAL_CLOCK + PIN_2020,
      check: pinnedCheck,
      expectError: 'tomorrow: was accepted' },
    { name: "reactivation: the 'reopened' intent also clears a dated end_date",
      check: as(ADMIN) +
        withSetting('eaglewatch.reactivation', 'reopened', `UPDATE public.detachments SET status = 'operational' WHERE id = '${id(DELTA)}'`) +
        assert(`${st(DELTA)} = 'operational' AND ${ed(DELTA)} IS NULL`, 'reopened reactivation did not clear'),
      expect: 'pass' },
    { name: 'authority: an SA UPDATE that sets status to its CURRENT value alongside another column succeeds (guard is change-based)',
      check: as(SA) +
        `UPDATE public.detachments SET status = 'operational', duty_ds_start = '09:00' WHERE id = '${id(ALPHA)}';` +
        asService +
        assert(`${st(ALPHA)} = 'operational' AND (SELECT duty_ds_start FROM public.detachments WHERE id = '${id(ALPHA)}') = '09:00'`, 'SA same-value status edit blocked or lost'),
      expect: 'pass' },
    { name: 'bite: without the guard trigger an undated termination is accepted',
      inject: `DROP TRIGGER detachments_termination_guard ON public.detachments;`,
      check: as(ADMIN) + refuses(`UPDATE public.detachments SET status = 'terminated' WHERE id = '${id(ALPHA)}'`, 'Set a termination date', 'bite'),
      expectError: 'bite: was accepted' },
    { name: 'rpc: terminate sets the date only on rows that change; already-terminated keep theirs; counts',
      check: as(ADMIN) +
        `CREATE TEMP TABLE r AS ${setStatus([ALPHA, CHARLIE, DELTA], 'terminated', `, ${TODAY}`)};` +
        assert(`(SELECT changed FROM r) = 1 AND (SELECT unchanged FROM r) = 2 AND (SELECT stale FROM r) = 0`, 'counts wrong') +
        assert(`${ed(ALPHA)} = ${TODAY} AND ${ed(CHARLIE)} IS NULL AND ${ed(DELTA)} = '2026-09-01'`, 'unchanged rows touched') +
        assert(`(SELECT count(*) FROM public.detachment_status_history WHERE batch_id = (SELECT batch_id FROM r)) = 1`, 'history batch wrong'),
      expect: 'pass' },
    { name: 'rpc: argument validation',
      check: as(ADMIN) +
        refuses(setStatus([ALPHA], 'terminated'), 'Set a termination date', 'no date') +
        refuses(setStatus([ALPHA], 'operational', `, ${TODAY}`), 'applies only when terminating', 'date on active') +
        refuses(setStatus([ALPHA], 'deleted'), 'Invalid store status', 'bad status') +
        refuses(setStatus([DELTA], 'operational', `, NULL, 'reopened'`), 'needs its date', 'reopened w/o date') +
        refuses(setStatus([DELTA], 'operational', `, NULL, 'mistake', ${TODAY}`), 'needs its date', 'mistake with date') +
        refuses(setStatus([DELTA], 'operational', `, NULL, 'reopened', ${TODAY} + 1`), "can't be after today", 'reopen future') +
        refuses(setStatus([DELTA], 'operational', `, NULL, 'reopened', '2026-09-01'`), 'after the store', 'reopen on/before end'),
      expect: 'pass' },
    { name: 'rpc: start_date pre-check names the stores and applies nothing',
      check: as(ADMIN) +
        refuses(setStatus([ALPHA, BRAVO, ECHO], 'terminated', `, '2026-02-01'`), 'Bravo', 'names listed') +
        assert(`${st(ALPHA)} = 'operational'`, 'partial apply'),
      expect: 'pass' },
    { name: 'rpc: dated reactivation needs p_reopen; mistake → no closure; reopened → closure end+1..on-1',
      check: as(ADMIN) +
        refuses(setStatus([DELTA, CHARLIE], 'operational'), 'Use Reactivate', 'no intent') +
        `SELECT * FROM public.set_detachment_status(ARRAY['${id(DELTA)}'::uuid, '${id(CHARLIE)}'::uuid], 'operational', NULL, 'reopened', '2026-10-01');` +
        assert(`${st(DELTA)} = 'operational' AND ${ed(DELTA)} IS NULL AND ${st(CHARLIE)} = 'operational'`, 'reactivation') +
        assert(`(SELECT closed_from FROM public.detachment_closures WHERE detachment_id = '${id(DELTA)}') = '2026-09-02' AND (SELECT closed_to FROM public.detachment_closures WHERE detachment_id = '${id(DELTA)}') = '2026-09-30'`, 'closure range') +
        assert(`${closures(CHARLIE)} = 0`, 'undated got a closure') +
        assert(`(SELECT kind FROM public.detachment_status_history WHERE detachment_id = '${id(DELTA)}' ORDER BY id DESC LIMIT 1) = 'reopen'`, 'kind') +
        assert(`(SELECT kind FROM public.detachment_status_history WHERE detachment_id = '${id(CHARLIE)}' ORDER BY id DESC LIMIT 1) = 'change'`, 'undated kind'),
      expect: 'pass' },
    { name: 'rpc: reopened the day after the end date → no empty closure',
      check: as(ADMIN) +
        `SELECT * FROM public.set_detachment_status(ARRAY['${id(DELTA)}'::uuid], 'operational', NULL, 'reopened', '2026-09-02');` +
        assert(`${closures(DELTA)} = 0`, 'empty closure inserted'),
      expect: 'pass' },
    { name: 'rpc: expected status → stale rows untouched; stale beats unchanged and beats transition errors',
      check: as(ADMIN) +
        `CREATE TEMP TABLE r AS ${setStatus([ALPHA], 'single_post', `, NULL, NULL, NULL, 'single_post'`)};` +
        assert(`(SELECT stale FROM r) = 1 AND ${st(ALPHA)} = 'operational'`, 'stale wrote') +
        // pill opened on Operational; another admin already set Single Post → asking Single Post is STALE, not success
        `CREATE TEMP TABLE r2 AS ${setStatus([BRAVO], 'single_post', `, NULL, NULL, NULL, 'operational'`)};` +
        assert(`(SELECT stale FROM r2) = 1 AND (SELECT unchanged FROM r2) = 0`, 'stale reported as unchanged') +
        // pill opened on Operational; another admin terminated it WITH a date → stale, not "Use Reactivate"
        `CREATE TEMP TABLE r3 AS ${setStatus([DELTA], 'single_post', `, NULL, NULL, NULL, 'operational'`)};` +
        assert(`(SELECT stale FROM r3) = 1 AND ${st(DELTA)} = 'terminated'`, 'stale reported as a transition error'),
      expect: 'pass' },
    { name: 'rpc: SA and inactive admin cannot use it',
      check:
        as(SA) + refuses(setStatus([ALPHA], 'single_post'), 'Only admins', 'SA rpc') +
        as(INACTIVE_ADMIN) + `CREATE TEMP TABLE r AS ${setStatus([ALPHA], 'single_post')};` +
        asService + assert(`${st(ALPHA)} = 'operational'`, 'inactive admin changed status'),
      expect: 'pass' },
    // Settings are transaction-local, so a leak is only visible INSIDE the caller's transaction: run the RPC and the
    // assertions in ONE explicit transaction, with NON-EMPTY prior values that must come back unchanged.
    { name: 'settings: prior values restored after success and after a caught failure (same transaction)',
      check: as(ADMIN) + SETTINGS_PROBE,
      expect: 'pass' },
    { name: 'bite: without the success-path restore the probe catches the leak',
      inject: SETTINGS_BITE_INJECT,
      check: as(ADMIN) + SETTINGS_PROBE,
      expectError: 'ERROR:  settings leaked after success' },
    { name: 'lifecycle: date-only correction, start+terminate in one save, unchanged, stale, dated reactivation',
      check: as(ADMIN) +
        `CREATE TEMP TABLE a AS SELECT * FROM public.save_detachment_lifecycle('${id(DELTA)}', 'terminated', NULL, '2026-08-20', NULL, NULL, 'terminated', NULL, '2026-09-01');` +
        assert(`(SELECT outcome FROM a) = 'saved' AND ${ed(DELTA)} = '2026-08-20'`, 'date-only correction') +
        `CREATE TEMP TABLE b AS SELECT * FROM public.save_detachment_lifecycle('${id(ECHO)}', 'terminated', '2026-01-01', ${TODAY}, NULL, NULL, 'operational', '2099-01-01', NULL);` +
        assert(`(SELECT outcome FROM b) = 'saved' AND ${st(ECHO)} = 'terminated'`, 'start + terminate in one save') +
        `CREATE TEMP TABLE c AS SELECT * FROM public.save_detachment_lifecycle('${id(CHARLIE)}', 'terminated', NULL, NULL, NULL, NULL, 'terminated', NULL, NULL);` +
        assert(`(SELECT outcome FROM c) = 'unchanged' AND ${hist(CHARLIE)} = 0`, 'legacy unchanged') +
        `CREATE TEMP TABLE d AS SELECT * FROM public.save_detachment_lifecycle('${id(ALPHA)}', 'single_post', NULL, NULL, NULL, NULL, 'terminated', NULL, NULL);` +
        assert(`(SELECT outcome FROM d) = 'stale' AND ${st(ALPHA)} = 'operational'`, 'stale') +
        refuses(`SELECT * FROM public.save_detachment_lifecycle('${id(DELTA)}', 'operational', NULL, NULL, NULL, NULL, 'terminated', NULL, '2026-08-20')`, 'Use Reactivate', 'dated reactivation w/o intent') +
        `SELECT * FROM public.save_detachment_lifecycle('${id(DELTA)}', 'operational', NULL, NULL, 'reopened', '2026-10-01', 'terminated', NULL, '2026-08-20');` +
        assert(`${closures(DELTA)} = 1`, 'lifecycle reopen closure'),
      expect: 'pass' },
    { name: 'undo: restores incl. a legacy undated termination; deletes only restored closures; owner-only; no undo of undo',
      check: as(ADMIN) +
        `CREATE TEMP TABLE r AS SELECT * FROM public.set_detachment_status(ARRAY['${id(DELTA)}'::uuid, '${id(CHARLIE)}'::uuid], 'operational', NULL, 'reopened', '2026-10-01');` +
        asService + `UPDATE public.detachments SET status = 'single_post' WHERE id = '${id(DELTA)}';` +   // DELTA changed since
        as(SA) + refuses(`SELECT * FROM public.undo_detachment_status_batch((SELECT batch_id FROM r))`, 'can no longer be undone', 'other user') +
        as(ADMIN) + `CREATE TEMP TABLE u AS SELECT * FROM public.undo_detachment_status_batch((SELECT batch_id FROM r));` +
        assert(`(SELECT restored FROM u) = 1 AND (SELECT skipped FROM u) = 1 AND (SELECT (e->>'restored')::boolean FROM u, jsonb_array_elements(u.details) e WHERE e->>'detachment_id' = '${id(CHARLIE)}') AND NOT (SELECT (e->>'restored')::boolean FROM u, jsonb_array_elements(u.details) e WHERE e->>'detachment_id' = '${id(DELTA)}')`, 'restored/skipped wrong') +
        assert(`(SELECT e->>'reason' FROM u, jsonb_array_elements(u.details) e WHERE e->>'detachment_id' = '${id(DELTA)}') = 'changed since'`, 'reason') +
        assert(`${st(CHARLIE)} = 'terminated' AND ${ed(CHARLIE)} IS NULL`, 'legacy undated store not restored to terminated/NULL') +
        assert(`${closures(DELTA)} = 1`, "skipped store's closure deleted") +
        refuses(`SELECT * FROM public.undo_detachment_status_batch((SELECT batch_id FROM public.detachment_status_history WHERE kind = 'undo' LIMIT 1))`, "can't be undone", 'undo of undo'),
      expect: 'pass' },
    { name: 'undo: refused when not the latest change (terminate→reopen→terminate back to the same tuple)',
      check: as(ADMIN) +
        `CREATE TEMP TABLE r1 AS ${setStatus([ALPHA], 'terminated', `, ${TODAY}`)};` +
        `SELECT * FROM public.set_detachment_status(ARRAY['${id(ALPHA)}'::uuid], 'operational', NULL, 'mistake');` +
        `${setStatus([ALPHA], 'terminated', `, ${TODAY}`)};` +
        `CREATE TEMP TABLE u AS SELECT * FROM public.undo_detachment_status_batch((SELECT batch_id FROM r1));` +
        assert(`(SELECT restored FROM u) = 0 AND ${st(ALPHA)} = 'terminated'`, 'stale undo restored'),
      expect: 'pass' },
    { name: 'undo: a restored date that is now before a moved start date is skipped with a reason',
      check: as(ADMIN) +
        `CREATE TEMP TABLE r AS SELECT * FROM public.set_detachment_status(ARRAY['${id(DELTA)}'::uuid], 'operational', NULL, 'mistake');` +
        `UPDATE public.detachments SET start_date = '2026-10-01' WHERE id = '${id(DELTA)}';` +
        `CREATE TEMP TABLE u AS SELECT * FROM public.undo_detachment_status_batch((SELECT batch_id FROM r));` +
        assert(`(SELECT restored FROM u) = 0 AND (SELECT details->0->>'reason' FROM u) = 'start date now after that termination date' AND ${st(DELTA)} = 'operational'`, 'start-date undo'),
      expect: 'pass' },
    { name: 'undo: refused after a day',
      check: as(ADMIN) +
        `CREATE TEMP TABLE r AS ${setStatus([ALPHA], 'single_post')};` +
        asService + `UPDATE public.detachment_status_history SET changed_at = now() - interval '25 hours';` +
        as(ADMIN) + refuses(`SELECT * FROM public.undo_detachment_status_batch((SELECT batch_id FROM r))`, 'can no longer be undone', 'expired'),
      expect: 'pass' },
    { name: "undo: a legacy store's FIRST date is skipped (never forced back to NULL)",
      check: as(ADMIN) +
        `CREATE TEMP TABLE l AS SELECT * FROM public.save_detachment_lifecycle('${id(CHARLIE)}', 'terminated', NULL, '2026-08-31', NULL, NULL, 'terminated', NULL, NULL);` +
        `CREATE TEMP TABLE u AS SELECT * FROM public.undo_detachment_status_batch((SELECT batch_id FROM l));` +
        assert(`(SELECT restored FROM u) = 0 AND (SELECT details->0->>'reason' FROM u) LIKE 'a first termination date can%' AND ${ed(CHARLIE)} = '2026-08-31'`, 'first-date undo'),
      expect: 'pass' },
    { name: 'undo: a dated → dated correction is undoable',
      check: as(ADMIN) +
        `CREATE TEMP TABLE l AS SELECT * FROM public.save_detachment_lifecycle('${id(DELTA)}', 'terminated', NULL, '2026-09-02', NULL, NULL, 'terminated', NULL, '2026-09-01');` +
        `CREATE TEMP TABLE u AS SELECT * FROM public.undo_detachment_status_batch((SELECT batch_id FROM l));` +
        assert(`(SELECT restored FROM u) = 1 AND ${ed(DELTA)} = '2026-09-01' AND ${st(DELTA)} = 'terminated'`, 'dated correction undo'),
      expect: 'pass' },
    { name: 'undo: owner check — a batch written by another user is refused even to an admin who can read it',
      check: OWNER_CHECK,
      expect: 'pass' },
    { name: 'bite: without the changed_by condition the owner arm catches the undo of another user\'s batch',
      inject: OWNER_BITE_INJECT,
      check: OWNER_CHECK,
      expectError: 'owner: was accepted' },
    { name: 'undo: a batch whose history row is an INSERT (old_status NULL) is refused',
      check: INSERT_CHECK,
      expect: 'pass' },
    { name: 'bite: without the old_status IS NULL condition the insert-batch arm catches the undo',
      inject: INSERT_BITE_INJECT,
      check: INSERT_CHECK,
      expectError: 'insert batch: wrong error: null value' },
    { name: 'undo: a row the caller can read but no longer update is skipped as "not visible" (not counted restored, closure kept)',
      check: NOT_VISIBLE_CHECK,
      expect: 'pass' },
    { name: 'bite: without the row-count check a 0-row restoring UPDATE is counted as restored',
      inject: NOT_VISIBLE_BITE_INJECT,
      check: NOT_VISIBLE_CHECK,
      expectError: 'not visible: counted restored' },
    { name: 'undo: a RESTORED store loses its closure (reopen → undo → closure gone, dated termination back)',
      check: as(ADMIN) +
        `CREATE TEMP TABLE r AS SELECT * FROM public.set_detachment_status(ARRAY['${id(DELTA)}'::uuid], 'operational', NULL, 'reopened', '2026-10-01');` +
        assert(`${closures(DELTA)} = 1 AND ${st(DELTA)} = 'operational'`, 'closure setup') +
        `CREATE TEMP TABLE u AS SELECT * FROM public.undo_detachment_status_batch((SELECT batch_id FROM r));` +
        assert(`(SELECT restored FROM u) = 1 AND (SELECT skipped FROM u) = 0`, 'closure undo: not restored') +
        assert(`${closures(DELTA)} = 0`, "restored store's closure not deleted") +
        assert(`${st(DELTA)} = 'terminated' AND ${ed(DELTA)} = '2026-09-01'`, 'dated termination not back'),
      expect: 'pass' },
    { name: 'settings: prior values restored by save_detachment_lifecycle and undo_detachment_status_batch (same transaction)',
      check: as(ADMIN) + SETTINGS_PROBE_LIFECYCLE_UNDO,
      expect: 'pass' },
    { name: 'bite: without the lifecycle success-path restore the probe catches the leak',
      inject: LIFECYCLE_BITE_INJECT,
      check: as(ADMIN) + SETTINGS_PROBE_LIFECYCLE_UNDO,
      expectError: 'lifecycle settings leaked after success' },
    { name: 'bite: without the undo success-path restore the probe catches the leak',
      inject: UNDO_SETTINGS_BITE_INJECT,
      check: as(ADMIN) + SETTINGS_PROBE_LIFECYCLE_UNDO,
      expectError: 'undo settings leaked after success' },
    { name: 'lifecycle: a stale start_date alone, or a stale end_date alone (status matches) → stale, nothing written',
      check: as(ADMIN) +
        // BRAVO is single_post, start 2026-03-01; DELTA is terminated, end 2026-09-01.
        `CREATE TEMP TABLE s1 AS SELECT * FROM public.save_detachment_lifecycle('${id(BRAVO)}', 'operational', NULL, NULL, NULL, NULL, 'single_post', '2026-03-02', NULL);` +
        assert(`(SELECT outcome FROM s1) = 'stale' AND ${st(BRAVO)} = 'single_post' AND (SELECT start_date FROM public.detachments WHERE id = '${id(BRAVO)}') = '2026-03-01' AND (SELECT batch_id FROM s1) IS NULL`, 'start-only stale wrote') +
        `CREATE TEMP TABLE s2 AS SELECT * FROM public.save_detachment_lifecycle('${id(DELTA)}', 'terminated', NULL, '2026-08-20', NULL, NULL, 'terminated', NULL, '2026-09-02');` +
        assert(`(SELECT outcome FROM s2) = 'stale' AND ${ed(DELTA)} = '2026-09-01' AND ${hist(BRAVO)} = 0 AND ${hist(DELTA)} = 0`, 'end-only stale wrote'),
      expect: 'pass' },
    { name: 'race: renumber-shaped writer (advisory lock, then row) vs set_detachment_status on the same store — no deadlock',
      race: RENUMBER_RACE,
      check: assert(`(SELECT outcome FROM public.race_results WHERE session = 's1') = 'ok' AND (SELECT outcome FROM public.race_results WHERE session = 's2') = 'ok'`, 'race: both sessions must finish ok (a deadlock victim records 40P01)') +
        assert(`${st(ALPHA)} = 'single_post' AND (SELECT name FROM public.detachments WHERE id = '${id(ALPHA)}') = 'renumbered'`, 'race: both writes must land'),
      expect: 'pass' },
    { name: "bite: the same race with the RPC's advisory lock removed deadlocks",
      inject: NO_LOCK_INJECT,
      race: RENUMBER_RACE,
      check: assert(`(SELECT count(*) FROM public.race_results WHERE outcome = '40P01') >= 1`, 'bite: no deadlock recorded — the lock-order race proves nothing'),
      expect: 'pass' },
    { name: 'race: two concurrent undos of one batch restore once',
      inject: as(ADMIN) + `${setStatus([ALPHA], 'single_post')};` +
        asService + `CREATE TABLE public.race_batch AS SELECT ${lastBatch} AS batch_id; GRANT SELECT ON public.race_batch TO authenticated;`,
      race: UNDO_RACE,
      check: assert(`(SELECT count(*) FROM public.race_results WHERE outcome ~ '^[0-9]+:') = 2`, 'race: both undos must return a count (no SQLSTATE)') +
        assert(`(SELECT sum(split_part(outcome, ':', 1)::int) FROM public.race_results) = 1`, 'race: the two undos must restore exactly once') +
        assert(`(SELECT count(*) FROM public.race_results WHERE outcome = '1:true') = 1`, "race: the winner's details must say restored") +
        assert(`(SELECT count(*) FROM public.detachment_status_history WHERE detachment_id = '${id(ALPHA)}' AND kind = 'undo') = 1`, 'race: exactly one undo history row') +
        assert(`${st(ALPHA)} = 'operational'`, 'race: store not restored'),
      expect: 'pass' },
  ],
}
