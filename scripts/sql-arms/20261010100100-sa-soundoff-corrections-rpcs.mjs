// scripts/sql-arms/20261010100100-sa-soundoff-corrections-rpcs.mjs
// SA payroll PR 4a, migration B — the shared helpers, apply_sa_soundoff_correction and revert_sa_soundoff_correction.
// Proves: (1) PARITY with the TS twins — sa_correction_windows and sa_soundoff_fingerprint answer exactly
// what __tests__/fixtures/sa-corrections/golden.json says (windows, ms-precision hashes), and the whole apply
// path leaves the golden.apply row images; (2) every kind applies with exact before/after images; (3) every
// refusal (conflict x4, submitted_window, time_clash, invalid x many, day_off_conflict, not_requested,
// not_found, forbidden, own_record) writes NOTHING; (4) the settled-DMC check matches by WINDOW and uses the
// twin predicate; (5) the engine's 24h pairing edge (exactly 24h accepted, 24h + 1 ms refused); (6) grants
// (service_role only, every function); (7) the per-SA advisory lock: two LOCK-NECESSITY arms (apply vs Submit,
// disjoint rows) whose controls (lock line removed) report "race did not happen", the Submit-held direction
// whose outcome is submitted_window, and OUTCOME-ONLY arms (apply vs apply, delete-while-waiting) which are
// labelled as such and are not counted as lock proofs (the rows they contend on would block without the lock).
// REVERT (section "revert"): exact restore (microseconds included), reverse order only (later_correction BEFORE
// rows_changed), every row image/target snapshot held, settled-window and day-off refusals write nothing, the same
// per-SA lock (two LOCK-NECESSITY arms + controls) and the same id-ordered row lock set (created row / target
// locked INSIDE it), and a postcondition that proves the grants/definer/search_path of all eight functions.
// TASK 6 (last arms): the ROW LOCK ORDER of apply and of revert is proven deterministically (rows inserted in DESCENDING id
// order, s1 holds the highest id, a NOWAIT probe of the lowest id must fail; the control drops `ORDER BY s.id` and reds), and
// the ordinary-writer-FIRST story (apply waits for a plain UPDATE, then refuses with conflict). Apply vs Permanent Purge is a
// documented deadlock (migration header), not an arm: which side Postgres aborts is not deterministic.
// replay-ok: Disposable SQL test fixture with synthetic rows, not a migration generator.
import fs from 'node:fs'
import { slice, LOCK_RE, inFn as inFnOf, id, asService, asAuth, asPostgres, assert } from './lib/kit.mjs'

const MIG_A = 'supabase/migrations/20261010100000_sa_soundoff_corrections_schema.sql'
const MIG_B = 'supabase/migrations/20261010100100_sa_soundoff_corrections_rpcs.sql'
const MIG_PR1 = 'supabase/migrations/20261003100000_sa_payroll_submit_fingerprint.sql'
const OPTION_LISTS = 'supabase/migrations/20261006160000_option_lists.sql'

// Migration A (table, FK column, guard trigger) is part of the world B runs in.
const schemaA = `BEGIN;\n${slice(MIG_A, '-- BEGIN SCHEMA', '-- END SCHEMA')}\nCOMMIT;`
// PR 1's submit RPC takes the same per-SA lock: the Submit race needs the real function.
const pr1 = slice(MIG_PR1, '-- BEGIN PR1', '-- END PR1')
// The option_list statement lock that sa_soundoffs carries on prod (stand-in function + the real trigger line).
const optionLockFn = slice(OPTION_LISTS, 'CREATE OR REPLACE FUNCTION public._option_list_stmt_lock()', 'END $$;')
const payload = slice(MIG_B, '-- BEGIN RPCS', '-- END RPCS')

if (!LOCK_RE.test(payload)) throw new Error('race control: per-SA lock line not found in the migration payload')
// Controls are text mutations of ONE function of the payload (see inFn in ./lib/kit.mjs).
const inFn = (name, from, to, label) => inFnOf(payload, name, from, to, label)
const noLock = inFn('apply_sa_soundoff_correction', LOCK_RE, '-- lock removed for the control arm', 'noLock')
if (noLock === payload) throw new Error('race control: noLock did not change the payload')
const noLockRevert = inFn('revert_sa_soundoff_correction', LOCK_RE, '-- lock removed for the control arm', 'noLockRevert')

const golden = JSON.parse(fs.readFileSync('__tests__/fixtures/sa-corrections/golden.json', 'utf8'))

const GOLD_SA = '11111111-1111-4111-8111-111111111111'
// auth users / profiles
const U = { SA: 1, SA_LINKED: 2, OTHER_SA: 3, ADMIN: 5, SUPER: 6, DEPT: 7, ADMIN_SA: 11, ADMIN_LINKED: 12, PLAIN: 13 }
const GHOST = id(999) // no auth user, no profile
// employees (SA records)
const E = { SA: 101, OTHER: 102, ADM: 103, RACE: 104, ORD: 105 }
// payroll_periods: *a / *b are twins (same window)
const P = { M1a: 901, M1b: 902, M2a: 903, M2b: 904, J1a: 905, J1b: 906, J2a: 907, J2b: 908, DECOY: 909 }
// DMCs
const D = { M1a: 501, M1b: 502, M2a: 503, M2b: 504, OTHER_M1: 505 }
// sound-offs
const S = { A: 301, B: 302, C: 303, CE: 304, D: 305, F: 306, G: 307, H: 308, I: 309, X1: 351, X2: 352, X3: 353, X4: 354, ADM: 361, J: 371, K: 372 }
// corrections
const C = { c1: 701, c2: 702, c3: 703, c4: 704, c5: 705, c6: 706 }

const sqlTs = (iso) => `timestamptz '${iso}'`
const soRow = (n, sa, by, type, iso, shift) =>
  `('${id(n)}', '${id(sa)}', '${id(by)}', '${type === 'day_off' ? 'day_off' : 'on_duty'}', ${shift ? `'${shift}'` : 'NULL'}, '${type}', ${sqlTs(iso)})`

const fixture = `
ALTER ROLE service_role BYPASSRLS;
CREATE SCHEMA auth;
CREATE TABLE auth.users (id uuid PRIMARY KEY);
CREATE FUNCTION auth.uid() RETURNS uuid LANGUAGE sql STABLE
  AS $$ SELECT (nullif(current_setting('request.jwt.claims', true), '')::jsonb->>'sub')::uuid $$;
GRANT USAGE ON SCHEMA auth TO authenticated, service_role, anon;
-- Mimic Supabase: functions created in public are born executable by every API role (and PUBLIC). Without
-- this the REVOKE in the migration would be redundant here and deleting it would pass every arm.
ALTER DEFAULT PRIVILEGES IN SCHEMA public GRANT EXECUTE ON FUNCTIONS TO anon, authenticated, service_role;

CREATE TABLE public.profiles (id uuid PRIMARY KEY, roles text[] NOT NULL DEFAULT '{}', status text NOT NULL DEFAULT 'active');
-- Faithful copies of the live helper bodies (20260604144000 / 20260604140001): Migration A's read policy uses them.
CREATE FUNCTION public.is_admin() RETURNS boolean LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public AS $$
  select exists (select 1 from public.profiles where id = (select auth.uid()) and roles @> array['admin']::text[]);
$$;
CREATE FUNCTION public.is_active_user() RETURNS boolean LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public AS $$
  select exists (select 1 from public.profiles where id = (select auth.uid()) and status = 'active');
$$;
GRANT EXECUTE ON FUNCTION public.is_admin(), public.is_active_user() TO authenticated;

INSERT INTO auth.users VALUES ('${id(U.SA)}'), ('${id(U.SA_LINKED)}'), ('${id(U.OTHER_SA)}'), ('${id(U.ADMIN)}'), ('${id(U.SUPER)}'),
  ('${id(U.DEPT)}'), ('${id(U.ADMIN_SA)}'), ('${id(U.ADMIN_LINKED)}'), ('${id(U.PLAIN)}');
INSERT INTO public.profiles (id, roles) VALUES
  ('${id(U.SA)}',           ARRAY['guard','supervisor','sa']),
  ('${id(U.SA_LINKED)}',    ARRAY['guard','supervisor','sa']),
  ('${id(U.OTHER_SA)}',     ARRAY['guard','supervisor','sa']),
  ('${id(U.ADMIN)}',        ARRAY['admin']),
  ('${id(U.SUPER)}',        ARRAY['super_admin']),
  ('${id(U.DEPT)}',         ARRAY['department_manager']),
  ('${id(U.ADMIN_SA)}',     ARRAY['admin','guard','supervisor','sa']),
  ('${id(U.ADMIN_LINKED)}', ARRAY['admin']),
  ('${id(U.PLAIN)}',        ARRAY['guard']);

CREATE TABLE public.employees (id uuid PRIMARY KEY, user_id uuid, linked_user_ids uuid[]);
GRANT SELECT ON public.employees TO authenticated;
GRANT ALL ON public.employees, public.profiles TO service_role;
INSERT INTO public.employees VALUES
  ('${id(E.SA)}',    '${id(U.SA)}',       ARRAY['${id(U.SA_LINKED)}'::uuid, '${id(U.ADMIN_LINKED)}'::uuid]),
  ('${id(E.OTHER)}', '${id(U.OTHER_SA)}', ARRAY[]::uuid[]),
  ('${id(E.ADM)}',   '${id(U.ADMIN_SA)}', ARRAY[]::uuid[]),
  ('${id(E.RACE)}',  NULL,                ARRAY[]::uuid[]),
  ('${id(E.ORD)}',   NULL,                ARRAY[]::uuid[]),
  ('${GOLD_SA}',     '${id(U.SA)}',       ARRAY[]::uuid[]);

-- sa_soundoffs: the real columns the corrections work touches + the real one-day-off index.
CREATE TABLE public.sa_soundoffs (
  id            uuid        PRIMARY KEY DEFAULT gen_random_uuid(),
  sa_id         uuid        NOT NULL REFERENCES public.employees(id) ON DELETE CASCADE,
  submitted_by  uuid        NOT NULL REFERENCES auth.users(id),
  status        text        NOT NULL CHECK (status IN ('on_duty', 'day_off')),
  shift         text        CHECK (shift IN ('DS', 'NS')),
  type          text        NOT NULL CHECK (type = ANY (ARRAY['start'::text, 'end'::text, 'day_off'::text])),
  latitude      float8,
  longitude     float8,
  submitted_at  timestamptz NOT NULL DEFAULT now(),
  cities        text[]      DEFAULT '{}'::text[],
  deleted_at    timestamptz,
  deleted_by    uuid        REFERENCES public.profiles(id),
  updated_at    timestamptz,
  last_edited_by uuid REFERENCES auth.users(id)
);
CREATE UNIQUE INDEX sa_soundoffs_one_day_off_per_pht_day
  ON public.sa_soundoffs (sa_id, (timezone('Asia/Manila', submitted_at)::date))
  WHERE type = 'day_off' AND deleted_at IS NULL;
GRANT SELECT ON public.sa_soundoffs TO authenticated;
GRANT ALL ON public.sa_soundoffs TO service_role;

-- The statement-level option_list lock every INSERT/UPDATE OF cities on sa_soundoffs takes on prod.
${optionLockFn}
CREATE TRIGGER option_list_lock_soundoffs BEFORE INSERT OR UPDATE OF cities ON public.sa_soundoffs
  FOR EACH STATEMENT EXECUTE FUNCTION public._option_list_stmt_lock();

CREATE TABLE public.payroll_periods (id uuid PRIMARY KEY, start_date date NOT NULL, end_date date NOT NULL, period_code text);
INSERT INTO public.payroll_periods VALUES
  ('${id(P.M1a)}', '2026-05-01', '2026-05-15', '0526'), ('${id(P.M1b)}', '2026-05-01', '2026-05-15', '0526'),
  ('${id(P.M2a)}', '2026-05-16', '2026-05-31', '0626'), ('${id(P.M2b)}', '2026-05-16', '2026-05-31', '0626'),
  ('${id(P.J1a)}', '2026-06-01', '2026-06-15', '0726'), ('${id(P.J1b)}', '2026-06-01', '2026-06-15', '0726'),
  ('${id(P.J2a)}', '2026-06-16', '2026-06-30', '0826'), ('${id(P.J2b)}', '2026-06-16', '2026-06-30', '0826'),
  -- not an SA window (does not start on the 1st/16th): must never be returned.
  ('${id(P.DECOY)}', '2026-05-10', '2026-05-24', 'XX00');
CREATE TABLE public.sa_payroll_dmcs (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  sa_id uuid NOT NULL,
  payroll_period_id uuid NOT NULL REFERENCES public.payroll_periods(id),
  review_status text NOT NULL DEFAULT 'pending' CHECK (review_status IN ('pending','approved','denied')),
  reviewer_id uuid, reviewed_at timestamptz, reviewer_notes text,
  total_mcdo_hours numeric(5,2) NOT NULL DEFAULT 0,
  total_operation_hours numeric(5,2) NOT NULL DEFAULT 0,
  total_admin_hours numeric(5,2) NOT NULL DEFAULT 0,
  submitted_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (sa_id, payroll_period_id)
);
GRANT ALL ON public.sa_payroll_dmcs, public.payroll_periods TO service_role;
GRANT SELECT ON public.payroll_periods TO authenticated;
${pr1}
${schemaA}

-- Seed (all rows UTC). EMP: A orphan Start (NS), B orphan End, C/CE a pair, D Start, F Start + G day-off the same
-- PHT day, H Start in the 16-31 window, I Start on the 15th (PHT evening: both windows). OTHER/ADM: other SAs.
-- RACE: J only in window 1-15, K only in window 16-31. The PADDED bounds of the two windows DO overlap (15-17 May);
-- it is the ROW SETS that are disjoint (J and K each sit where only one window reaches).
INSERT INTO public.sa_soundoffs (id, sa_id, submitted_by, status, shift, type, submitted_at) VALUES
  ${[
    soRow(S.A, E.SA, U.SA, 'start', '2026-05-06T00:00:00Z', 'NS'),
    soRow(S.B, E.SA, U.SA, 'end', '2026-05-12T10:00:00Z', 'DS'),
    soRow(S.C, E.SA, U.SA, 'start', '2026-05-08T00:00:00Z', 'DS'),
    soRow(S.CE, E.SA, U.SA, 'end', '2026-05-08T10:00:00Z', 'DS'),
    soRow(S.D, E.SA, U.SA, 'start', '2026-05-09T00:00:00Z', 'DS'),
    soRow(S.F, E.SA, U.SA, 'start', '2026-05-14T00:00:00Z', 'DS'),
    soRow(S.G, E.SA, U.SA, 'day_off', '2026-05-14T02:00:00Z', null),
    soRow(S.H, E.SA, U.SA, 'start', '2026-05-20T00:00:00Z', 'DS'),
    soRow(S.I, E.SA, U.SA, 'start', '2026-05-15T10:00:00Z', 'DS'),
    soRow(S.X1, E.OTHER, U.OTHER_SA, 'start', '2026-05-06T00:00:00Z', 'DS'),
    soRow(S.X2, E.OTHER, U.OTHER_SA, 'end', '2026-05-06T10:00:00Z', 'DS'),
    soRow(S.X3, E.OTHER, U.OTHER_SA, 'start', '2026-05-15T10:00:00Z', 'DS'),
    soRow(S.X4, E.OTHER, U.OTHER_SA, 'start', '2026-05-20T00:00:00Z', 'DS'),
    soRow(S.ADM, E.ADM, U.ADMIN_SA, 'start', '2026-05-06T00:00:00Z', 'DS'),
    soRow(S.J, E.RACE, U.OTHER_SA, 'start', '2026-05-05T00:00:00Z', 'DS'),
    soRow(S.K, E.RACE, U.OTHER_SA, 'start', '2026-05-25T00:00:00Z', 'DS'),
  ].join(',\n  ')};

-- Test plumbing (never part of the migration).
CREATE TABLE public.arm_results (k text PRIMARY KEY, v jsonb);
CREATE TABLE public.arm_kv (k text PRIMARY KEY, v text);
CREATE TABLE public.race_results (session text, outcome text);
GRANT ALL ON public.arm_results, public.arm_kv, public.race_results TO service_role;
-- plpgsql, not sql: the migration's functions do not exist yet when this is created.
CREATE FUNCTION public.arm_fp(p_cid uuid) RETURNS text LANGUAGE plpgsql STABLE AS $$
BEGIN
  RETURN (SELECT public.sa_soundoff_fingerprint(c.sa_id,
            ARRAY[t.submitted_at] || CASE WHEN c.proposed_at IS NULL THEN ARRAY[]::timestamptz[] ELSE ARRAY[c.proposed_at] END)
          FROM public.sa_soundoff_corrections c JOIN public.sa_soundoffs t ON t.id = c.soundoff_id WHERE c.id = p_cid);
END $$;
-- The instants revert fingerprints: every before/after image plus the request snapshot of the target (independent of the migration).
CREATE FUNCTION public.arm_rfp(p_cid uuid) RETURNS text LANGUAGE plpgsql STABLE AS $$
BEGIN
  RETURN (SELECT public.sa_soundoff_fingerprint(c.sa_id, ARRAY(
            SELECT (x.value->>'submitted_at')::timestamptz
              FROM jsonb_array_elements(coalesce(c.before, '[]'::jsonb) || coalesce(c.after, '[]'::jsonb) || jsonb_build_array(c.target_snapshot)) x))
          FROM public.sa_soundoff_corrections c WHERE c.id = p_cid);
END $$;
-- md5 of every sound-off and every correction row: "nothing was written" is a one-line comparison.
CREATE FUNCTION public.arm_state() RETURNS text LANGUAGE sql STABLE AS $$
  SELECT md5(coalesce((SELECT string_agg(s::text, E'\\n' ORDER BY s.id) FROM public.sa_soundoffs s), '') || '#'
          || coalesce((SELECT string_agg(c::text, E'\\n' ORDER BY c.id) FROM public.sa_soundoff_corrections c), ''))
$$;
`

// ---- data helpers (all run as postgres) -------------------------------------------------------
const col = (n, c) => `(SELECT s.${c} FROM public.sa_soundoffs s WHERE s.id = '${id(n)}')`
const ccol = (cid, c) => `(SELECT x.${c} FROM public.sa_soundoff_corrections x WHERE x.id = '${id(cid)}')`
const colE = (idExpr, c) => `(SELECT s.${c} FROM public.sa_soundoffs s WHERE s.id = ${idExpr})`
const kv = (k) => `(SELECT v FROM public.arm_kv WHERE k = '${k}')`
const stash = (k, expr) => `INSERT INTO public.arm_kv VALUES ('${k}', ${expr});`
const snap = (k) => stash(k, 'public.arm_state()')
const unchanged = (k, msg) => assert(`public.arm_state() = ${kv(k)}`, msg)
const res = (k) => `(SELECT v FROM public.arm_results WHERE k = '${k}')`
const newId = (k) => `(${res(k)}->>'created_soundoff_id')::uuid`
const insSo = (n, sa, by, type, iso, shift = 'DS', extra = '') =>
  `INSERT INTO public.sa_soundoffs (id, sa_id, submitted_by, status, shift, type, submitted_at${extra ? ', deleted_at' : ''}) VALUES ` +
  `('${id(n)}', '${id(sa)}', '${id(by)}', '${type === 'day_off' ? 'day_off' : 'on_duty'}', ${shift ? `'${shift}'` : 'NULL'}, '${type}', ${sqlTs(iso)}${extra ? `, ${extra}` : ''});`
// A correction request on `target` (snapshot taken NOW, ms precision, like the app does).
const corrOn = (cid, kind, targetSql, proposed = null, o = {}) =>
  `INSERT INTO public.sa_soundoff_corrections (id, sa_id, soundoff_id, kind, proposed_at, reason, status, requested_by, target_snapshot)
   SELECT '${id(cid)}', ${o.sa ? `'${id(o.sa)}'` : 's.sa_id'}, s.id, '${kind}', ${proposed ? sqlTs(proposed) : 'NULL'}, 'because', '${o.status ?? 'requested'}', '${id(U.ADMIN)}', public.sa_soundoff_image_ms(s)
   FROM public.sa_soundoffs s WHERE s.id = ${targetSql};`
const corr = (cid, kind, target, proposed = null, o = {}) => corrOn(cid, kind, `'${id(target)}'`, proposed, o)
const dmc = (n, sa, period) => `INSERT INTO public.sa_payroll_dmcs (id, sa_id, payroll_period_id) VALUES ('${id(n)}', '${id(sa)}', '${id(period)}');`
const settle = (n) => `UPDATE public.sa_payroll_dmcs SET submitted_at = now() WHERE id = '${id(n)}';`

// Run apply as service_role and keep the whole jsonb result under key k. Options: actor (profile n | null), fp (SQL), note.
const run = (k, cid, o = {}) => {
  const actor = o.actor === undefined ? `'${id(U.ADMIN)}'` : o.actor === null ? 'NULL' : typeof o.actor === 'string' ? `'${o.actor}'` : `'${id(o.actor)}'`
  const fp = o.fp ?? `public.arm_fp('${id(cid)}')`
  const note = o.note === undefined ? `'ok'` : o.note === null ? 'NULL' : `'${o.note}'`
  return `${asService} INSERT INTO public.arm_results SELECT '${k}', public.apply_sa_soundoff_correction('${id(cid)}', ${actor}, ${fp}, ${note}); ${asPostgres}`
}
const expectStatus = (k, want, detail) =>
  `DO $t$ DECLARE r jsonb := ${res(k)}; BEGIN IF r->>'status' IS DISTINCT FROM '${want}'${detail ? ` OR r->>'detail' IS DISTINCT FROM '${detail}'` : ''} THEN RAISE EXCEPTION 'expected ${want}${detail ? ` / ${detail}` : ''} for ${k} but got %', r; END IF; END $t$;`

// The standard "refused, nothing written" arm body.
const refused = (setupSql, cid, status, detail, o = {}) => `${setupSql}
  ${snap('before')}
  ${run('r', cid, o)}
  ${expectStatus('r', status, detail)}
  ${unchanged('before', 'refused, but something was written')}
  ${assert(`${ccol(cid, 'status')} = '${o.statusAfter ?? 'requested'}'`, 'correction status changed')}`

// Run revert as service_role (actor / fp / reason overridable; fp defaults to the independent twin arm_rfp).
const rrun = (k, cid, o = {}) => {
  const actor = o.actor === undefined ? `'${id(U.ADMIN)}'` : o.actor === null ? 'NULL' : typeof o.actor === 'string' ? `'${o.actor}'` : `'${id(o.actor)}'`
  const fp = o.fp ?? `public.arm_rfp('${id(cid)}')`
  const reason = o.reason === undefined ? `'undo'` : o.reason === null ? 'NULL' : `'${o.reason}'`
  return `${asService} INSERT INTO public.arm_results SELECT '${k}', public.revert_sa_soundoff_correction('${id(cid)}', ${actor}, ${fp}, ${reason}); ${asPostgres}`
}
// A correction requested, then applied (key a<cid>), by the standard admin unless o.actor says otherwise.
const applied = (cid, kind, target, proposed = null, o = {}) =>
  `${corr(cid, kind, target, proposed)} ${run(`a${cid}`, cid, o)} ${expectStatus(`a${cid}`, 'applied')}`
const appliedOn = (cid, kind, targetSql, proposed = null, o = {}) =>
  `${corrOn(cid, kind, targetSql, proposed)} ${run(`a${cid}`, cid, o)} ${expectStatus(`a${cid}`, 'applied')}`
// The standard "revert refused, nothing written, correction still applied" arm body.
const revRefused = (setupSql, cid, status, detail, o = {}) => `${setupSql}
  ${snap('before')}
  ${rrun('rv', cid, o)}
  ${expectStatus('rv', status, detail)}
  ${unchanged('before', 'revert refused, but something was written')}
  ${assert(`${ccol(cid, 'status')} = '${o.statusAfter ?? 'applied'}'`, 'correction status changed')}`

// ---- golden parity ----------------------------------------------------------------------------
const goldenPeriods = `DELETE FROM public.sa_payroll_dmcs; DELETE FROM public.payroll_periods;
INSERT INTO public.payroll_periods (id, start_date, end_date, period_code) VALUES
  ${golden.periods.flatMap((p, i) => [0, 1].map((k) => `(gen_random_uuid(), '${p.start_date}', '${p.end_date}', 'G${i}')`)).join(',\n  ')},
  (gen_random_uuid(), '2026-05-10', '2026-05-24', 'DECOY');`
const tsArray = (list) => (list.length ? `ARRAY[${list.map((t) => `timestamptz '${t}'`).join(', ')}]::timestamptz[]` : `ARRAY[]::timestamptz[]`)
const goldenRows = (rows) =>
  rows.length === 0 ? '' :
    `INSERT INTO public.sa_soundoffs (id, sa_id, submitted_by, status, shift, type, submitted_at, deleted_at) VALUES ` +
    rows.map((r) => `('${r.id}', '${r.sa_id}', '${id(U.SA)}', ${r.status === null ? "'on_duty'" : `'${r.status}'`}, ${r.shift ? `'${r.shift}'` : 'NULL'}, '${r.type}', timestamptz '${r.submitted_at}', ${r.deleted_at ? `timestamptz '${r.deleted_at}'` : 'NULL'})`).join(', ') + ';'

const parityWindowArms = golden.windows.map((w) => ({
  name: `parity: sa_correction_windows — ${w.name}`,
  setup: goldenPeriods,
  check: assert(`coalesce((SELECT jsonb_agg(jsonb_build_object('startDate', start_date, 'endDate', end_date) ORDER BY start_date)
      FROM public.sa_correction_windows(${tsArray(w.timestamps)})), '[]'::jsonb) = '${JSON.stringify(w.expected)}'::jsonb`, 'windows differ from the golden vector'),
  expect: 'pass',
}))
const parityFingerprintArms = golden.fingerprint.map((f) => ({
  name: `parity: sa_soundoff_fingerprint — ${f.name}`,
  setup: `${goldenPeriods}\n${goldenRows(f.rows)}`,
  check: assert(`public.sa_soundoff_fingerprint('${GOLD_SA}', ${tsArray(f.rows.map((r) => r.submitted_at))}) = '${f.expected}'`, 'fingerprint differs from the golden hash'),
  expect: 'pass',
}))
const NEW_MARK = '<NEW>'
const parityApplyArms = golden.apply.map((a) => {
  const p = a.proposal
  const expected = [...a.expected]
    .sort((x, y) => (x.submitted_at < y.submitted_at ? -1 : x.submitted_at > y.submitted_at ? 1 : x.id < y.id ? -1 : 1))
    .map((r) => (r.id === a.newId ? { ...r, id: NEW_MARK } : r))
  const cid = 700
  return {
    name: `parity: apply — ${a.name}`,
    setup: `${goldenPeriods}\n${goldenRows(a.rows)}`,
    check: `${asPostgres}
      INSERT INTO public.sa_soundoff_corrections (id, sa_id, soundoff_id, kind, proposed_at, reason, status, requested_by, target_snapshot)
      SELECT '${id(cid)}', s.sa_id, s.id, '${p.kind}', ${p.proposedAt ? `timestamptz '${p.proposedAt}'` : 'NULL'}, 'because', 'requested', '${id(U.ADMIN)}', public.sa_soundoff_image_ms(s)
      FROM public.sa_soundoffs s WHERE s.id = '${p.soundoffId}';
      ${run('p', cid)}
      ${expectStatus('p', 'applied')}
      ${assert(`(SELECT coalesce(jsonb_agg(CASE WHEN s.id = ${newId('p')} THEN jsonb_set(public.sa_soundoff_image_ms(s), '{id}', '"${NEW_MARK}"') ELSE public.sa_soundoff_image_ms(s) END
                  ORDER BY s.submitted_at, s.id), '[]'::jsonb) FROM public.sa_soundoffs s WHERE s.sa_id = '${GOLD_SA}') = '${JSON.stringify(expected)}'::jsonb`,
        'resulting rows differ from the golden expected images')}`,
    expect: 'pass',
  }
})

// ---- revert fingerprint parity (golden.revertFingerprint, added by Task 8) -----------------------------------------
// The SQL twin of previewRevertFingerprint: instants = before ∪ after ∪ (add_* only) the target snapshot. Three parity facts per vector, then
// the REAL revert RPC is called with the golden hash (must revert) and with the without-target hash (must be refused as a conflict): that last
// pair is what bites when the SQL revert drops the target-snapshot instant (arm_rfp is only the fixture's independent twin).
if (!Array.isArray(golden.revertFingerprint)) throw new Error('golden.json has no revertFingerprint array: the revert parity arms would silently vanish')
const revertParityArms = golden.revertFingerprint.map((v) => {
  const c = v.correction
  if (c.kind !== 'add_end' && c.kind !== 'add_start') throw new Error('revertFingerprint parity arm: only add_* vectors are wired (got ' + c.kind + ')')
  const cid = 701
  const created = c.after[0].id
  const imagesOf = (list) => list.length === 0 ? "'[]'::jsonb"
    : `(SELECT jsonb_agg(public.sa_soundoff_image(s) ORDER BY s.id) FROM public.sa_soundoffs s WHERE s.id IN (${list.map((e) => `'${e.id}'`).join(', ')}))`
  const instants = (withTarget) => tsArray([...c.before, ...c.after, ...(withTarget ? [c.target_snapshot] : [])].map((e) => e.submitted_at))
  return {
    name: `parity: revert fingerprint — ${v.name}`,
    setup: `${goldenPeriods}\n${goldenRows(v.rows)}`,
    check: `${asPostgres}
      INSERT INTO public.sa_soundoff_corrections (id, sa_id, soundoff_id, kind, proposed_at, reason, status, requested_by, decided_by, decided_at, target_snapshot, before, after, created_soundoff_id)
      SELECT '${id(cid)}', '${c.sa_id}', t.id, '${c.kind}', timestamptz '${c.after[0].submitted_at}', 'golden', 'applied', '${id(U.ADMIN)}', '${id(U.ADMIN)}', now(),
             public.sa_soundoff_image_ms(t), ${imagesOf(c.before)}, ${imagesOf(c.after)}, '${created}'
        FROM public.sa_soundoffs t WHERE t.id = '${c.target_snapshot.id}';
      ${assert(`public.arm_rfp('${id(cid)}') = '${v.expected}'`, 'arm_rfp differs from the golden revert fingerprint')}
      ${assert(`public.sa_soundoff_fingerprint('${c.sa_id}', ${instants(true)}) = '${v.expected}'`, 'SQL fingerprint over before + after + target differs from the golden hash')}
      ${assert(`public.sa_soundoff_fingerprint('${c.sa_id}', ${instants(false)}) = '${v.withoutTargetInstant}'`, 'SQL fingerprint without the target instant differs from the golden without-target hash')}
      ${assert(`'${v.expected}' <> '${v.withoutTargetInstant}'`, 'golden vector is vacuous: the target instant does not change the hash')}
      ${assert(`coalesce((SELECT jsonb_agg(jsonb_build_object('startDate', w.start_date, 'endDate', w.end_date) ORDER BY w.start_date) FROM public.sa_correction_windows(${instants(true)}) w), '[]'::jsonb) = '${JSON.stringify(v.expectedWindows)}'::jsonb`, 'windows differ from the golden expectedWindows')}
      ${snap('before')}
      ${rrun('rv0', cid, { fp: `'${v.withoutTargetInstant}'` })}
      ${expectStatus('rv0', 'conflict')}
      ${unchanged('before', 'a revert with the without-target hash must be refused and write nothing')}
      ${rrun('rv1', cid, { fp: `'${v.expected}'` })}
      ${expectStatus('rv1', 'reverted')}`,
    expect: 'pass',
  }
})

// ---- grants ----------------------------------------------------------------------------------------
const FUNCS = [
  ['sa_correction_windows', 'public.sa_correction_windows(timestamptz[])', `SELECT * FROM public.sa_correction_windows(ARRAY[]::timestamptz[]);`],
  ['sa_soundoff_fingerprint', 'public.sa_soundoff_fingerprint(uuid,timestamptz[])', `SELECT public.sa_soundoff_fingerprint('${id(E.SA)}', ARRAY[]::timestamptz[]);`],
  ['sa_soundoff_image', 'public.sa_soundoff_image(public.sa_soundoffs)', `SELECT public.sa_soundoff_image(NULL::public.sa_soundoffs);`],
  ['sa_soundoff_image_ms', 'public.sa_soundoff_image_ms(public.sa_soundoffs)', `SELECT public.sa_soundoff_image_ms(NULL::public.sa_soundoffs);`],
  ['sa_correction_settled_periods', 'public.sa_correction_settled_periods(uuid,timestamptz[])', `SELECT public.sa_correction_settled_periods('${id(E.SA)}', ARRAY[]::timestamptz[]);`],
  ['sa_correction_actor_status', 'public.sa_correction_actor_status(uuid,uuid)', `SELECT public.sa_correction_actor_status('${id(U.ADMIN)}', '${id(E.SA)}');`],
  ['apply_sa_soundoff_correction', 'public.apply_sa_soundoff_correction(uuid,uuid,text,text)',
    `SELECT public.apply_sa_soundoff_correction('${id(C.c1)}', '${id(U.ADMIN)}', 'x', 'n');`],
  ['revert_sa_soundoff_correction', 'public.revert_sa_soundoff_correction(uuid,uuid,text,text)',
    `SELECT public.revert_sa_soundoff_correction('${id(C.c1)}', '${id(U.ADMIN)}', 'x', 'n');`],
]
const grantArms = FUNCS.map(([name, sig]) => ({
  name: `grants: ${name} — service_role yes; authenticated, anon, PUBLIC no; SECURITY INVOKER with a pinned search_path`,
  check: `${assert(`has_function_privilege('service_role', '${sig}', 'EXECUTE')`, 'service_role lacks EXECUTE')}
    ${assert(`NOT has_function_privilege('authenticated', '${sig}', 'EXECUTE')`, 'authenticated has EXECUTE')}
    ${assert(`NOT has_function_privilege('anon', '${sig}', 'EXECUTE')`, 'anon has EXECUTE')}
    ${assert(`NOT EXISTS (SELECT 1 FROM pg_proc p, aclexplode(coalesce(p.proacl, acldefault('f', p.proowner))) a WHERE p.oid = '${sig}'::regprocedure AND a.grantee = 0 AND a.privilege_type = 'EXECUTE')`, 'PUBLIC has EXECUTE')}
    ${assert(`(SELECT NOT prosecdef FROM pg_proc WHERE oid = '${sig}'::regprocedure)`, 'function is SECURITY DEFINER')}
    ${assert(`(SELECT proconfig FROM pg_proc WHERE oid = '${sig}'::regprocedure) @> ARRAY['search_path=public, pg_temp']`, 'search_path not pinned')}`,
  expect: 'pass',
}))
const deniedArms = FUNCS.flatMap(([name, , call]) =>
  [['authenticated', asAuth(U.ADMIN)], ['anon', 'RESET ROLE; SET ROLE anon;']].map(([who, as]) => ({
    name: `${who} cannot EXECUTE ${name} (permission denied)`,
    check: `${as} ${call}`,
    expectError: `permission denied for function ${name}`,
  })))

// ---- races ---------------------------------------------------------------------------------------
// s1 holds its transaction open until s2 is seen BLOCKED on it. `strict` additionally demands that the wait
// is on an ADVISORY lock (wait_event 'advisory'), so a block on a row lock does not count as a lock proof.
const waitForS2 = (strict) => `
RESET ROLE;
DO $w$ DECLARE i int; BEGIN
  FOR i IN 1..100 LOOP
    PERFORM pg_stat_clear_snapshot();
    IF EXISTS (SELECT 1 FROM pg_stat_activity a WHERE a.application_name = 'race_s2'
               AND pg_backend_pid() = ANY (pg_blocking_pids(a.pid))${strict ? ` AND a.wait_event_type = 'Lock' AND a.wait_event = 'advisory'` : ''}) THEN RETURN; END IF;
    PERFORM pg_sleep(0.1);
  END LOOP;
  RAISE EXCEPTION 'race did not happen: s2 never blocked on s1${strict ? ' on an advisory lock' : ''}';
END $w$;`
// s2 first waits (as superuser) until s1 actually HOLDS an advisory lock, so a slow s1 connect cannot let s2 win.
const s2Gate = `DO $g$ DECLARE i int; BEGIN
  FOR i IN 1..100 LOOP
    PERFORM pg_stat_clear_snapshot();
    IF EXISTS (SELECT 1 FROM pg_locks WHERE locktype = 'advisory' AND granted AND pid <> pg_backend_pid()) THEN RETURN; END IF;
    PERFORM pg_sleep(0.1);
  END LOOP;
  RAISE EXCEPTION 'race setup: s1 never took the advisory lock';
END $g$;`
const applyCall = (cid, fp) => `(public.apply_sa_soundoff_correction('${id(cid)}', '${id(U.ADMIN)}', ${fp ?? `public.arm_fp('${id(cid)}')`}, 'race'))->>'status'`
// status/detail of an apply, for outcome arms where the DETAIL pins which guard fired
const applyDetailCall = (cid, fp) => `(SELECT q.x->>'status' || '/' || coalesce(q.x->>'detail', '') FROM (SELECT public.apply_sa_soundoff_correction('${id(cid)}', '${id(U.ADMIN)}', ${fp}, 'race') AS x) q)`
const revertCall = (cid, fp) => `(public.revert_sa_soundoff_correction('${id(cid)}', '${id(U.ADMIN)}', ${fp ?? `public.arm_rfp('${id(cid)}')`}, 'race'))->>'status'`
const revertDetailCall = (cid, fp) => `(SELECT q.x->>'status' || '/' || coalesce(q.x->>'detail', '') FROM (SELECT public.revert_sa_soundoff_correction('${id(cid)}', '${id(U.ADMIN)}', ${fp}, 'race') AS x) q)`
const submitCall = (d) => `public.submit_sa_payroll_dmc('${id(d)}', '${id(U.ADMIN)}', 1, 2, 3, 'fp-${d}', 1)`
const raceS1 = (call, strict) => `BEGIN; ${asService} INSERT INTO public.race_results SELECT 's1', ${call}; ${waitForS2(strict)} COMMIT;`
const raceS2 = (call, gate = s2Gate) => `${gate} ${asService} INSERT INTO public.race_results SELECT 's2', ${call};`
const outcome = (session, want) => assert(`(SELECT outcome FROM public.race_results WHERE session = '${session}') = '${want}'`, `race: ${session} must be ${want}`)
// An ordinary writer: no advisory lock, just an UPDATE of a sibling row (what an SA editing a sound-off does).
const ordinaryEdit = `${s2Gate} ${asService} UPDATE public.sa_soundoffs SET updated_at = now() WHERE id = '${id(S.D)}'; INSERT INTO public.race_results VALUES ('s2', 'edited');`
// apply: the target is named by id INSIDE the id-ordered lock set; the control removes just that line.
const noTargetLock = inFn('apply_sa_soundoff_correction', '      OR s.id = v_c.soundoff_id\n', '', 'noTargetLock')
// s2 starts only once s1 has modified (not yet committed) the given row: the old version then shows xmax <> 0.
const rowTouchedGate = (table, idv) => rowTouchedGateSql(table, `'${idv}'`)
const rowTouchedGateSql = (table, idSql) => `DO $g$ DECLARE i int; BEGIN FOR i IN 1..100 LOOP IF EXISTS (SELECT 1 FROM public.${table} WHERE id = ${idSql} AND xmax::text <> '0') THEN RETURN; END IF; PERFORM pg_sleep(0.1); END LOOP; RAISE EXCEPTION 'race setup: s1 never touched the row'; END $g$;`
// The August scenario of the row-lock arms: a Start (380) with an add_end applied, both outside every SA window.
const augustAddEndApplied = `${insSo(380, E.SA, U.SA, 'start', '2026-08-10T00:00:00Z')} ${applied(C.c1, 'add_end', 380, '2026-08-10T09:00:00Z')}
  ${assert(`NOT EXISTS (SELECT 1 FROM public.sa_correction_windows(ARRAY[timestamptz '2026-08-10T00:00:00Z', timestamptz '2026-08-10T09:00:00Z']))`, 'fixture: target and created row must sit outside every SA window')}
  ${stash('rfp', `public.arm_rfp('${id(C.c1)}')`)}`
// s2 starts once s1 has the CORRECTION row locked (revert takes its per-SA lock first, so that is after the advisory lock). Used by the revert
// lock arms instead of s2Gate: the control arms remove the advisory lock, and s2Gate would then abort with "s1 never took the advisory lock".
const afterRevertLocks = (cid) => rowTouchedGate('sa_soundoff_corrections', id(cid))

const noRowLock = inFn('apply_sa_soundoff_correction', 'ORDER BY s.id FOR UPDATE;', 'ORDER BY s.id;', 'noRowLock')
// revert: the same three-part lock set; each control removes one part (or the FOR UPDATE).
const noRowLockRevert = inFn('revert_sa_soundoff_correction', 'ORDER BY s.id FOR UPDATE;', 'ORDER BY s.id;', 'noRowLockRevert')
const noTargetLockRevert = inFn('revert_sa_soundoff_correction', '      OR s.id = v_c.soundoff_id\n', '', 'noTargetLockRevert')
const noImageLockRevert = inFn('revert_sa_soundoff_correction', '      OR s.id = ANY (v_ids)\n', '', 'noImageLockRevert')
// ROW LOCK ORDER (ruling T5-M3). The SA's window rows are inserted physically in DESCENDING id order (H first; H also has the EARLIEST
// submitted_at and L the latest, so heap order, id-descending order and time order ALL oppose ascending id), so an unsorted scan locks
// the HIGHEST id first. s1 holds a row lock on H; s2 (apply, then revert) must lock the rows below it first and only then block on H;
// s1 then probes the LOWEST row with FOR UPDATE NOWAIT: it can only fail if s2 already holds it, i.e. if s2 locked in ascending id order.
// The controls drop `ORDER BY s.id` from that function's lock query: s2 blocks on H straight away, the probe gets L, the arm reds.
const ORD = { L: 9101, M: 9102, H: 9103 }
const ordRows = [[ORD.H, '2026-05-02T00:00:00Z'], [ORD.M, '2026-05-03T00:00:00Z'], [ORD.L, '2026-05-04T00:00:00Z']]
  .map(([n, iso]) => insSo(n, E.ORD, U.OTHER_SA, 'start', iso)).join('\n  ')
const ordFixtureAssert = assert(`(SELECT array_agg(id ORDER BY ctid) FROM public.sa_soundoffs WHERE sa_id = '${id(E.ORD)}')
    = ARRAY['${id(ORD.H)}', '${id(ORD.M)}', '${id(ORD.L)}']::uuid[]`, 'fixture: the SA rows must sit in descending id order in the heap')
const ordS1 = `BEGIN; ${asService}
  SELECT 1 FROM public.sa_soundoffs WHERE id = '${id(ORD.H)}' FOR UPDATE;
  SELECT pg_advisory_xact_lock(424242);   -- marker for s2Gate: s1 holds H (the marker is taken AFTER the row lock)
  ${waitForS2(false)}
  DO $p$ BEGIN
    PERFORM 1 FROM public.sa_soundoffs WHERE id = '${id(ORD.L)}' FOR UPDATE NOWAIT;
    INSERT INTO public.race_results VALUES ('s1', 'probe_got');
  EXCEPTION WHEN lock_not_available THEN
    INSERT INTO public.race_results VALUES ('s1', 'probe_blocked');
  END $p$;
  COMMIT;`
const noOptionLock = inFn('apply_sa_soundoff_correction', "PERFORM pg_advisory_xact_lock_shared(hashtext('option_list'));", '-- option_list lock removed for the control arm', 'noOptionLock')
const noOrderBy = inFn('apply_sa_soundoff_correction', 'ORDER BY s.id FOR UPDATE;', 'FOR UPDATE;', 'noOrderBy')
const noOrderByRevert = inFn('revert_sa_soundoff_correction', 'ORDER BY s.id FOR UPDATE;', 'FOR UPDATE;', 'noOrderByRevert')
const ORDER_CONTROL = { expectError: 'race: s1 must be probe_blocked', alsoExpect: 'race: ' }
const CONTROL = { expectError: 'race did not happen', alsoExpect: 'race: ' }

// The fixture, B's payload and the helpers, shared with scripts/sql-arms/20261010100200-sa-soundoff-guarded-trash.mjs (migration C runs in the world A + B built).
export const kit = {
  fixture, payload, id, U, E, P, D, S, C, GHOST, optionLockFn,
  asService, asAuth, asPostgres, assert, col, ccol, kv, stash, snap, unchanged, res, insSo, corr, dmc, settle, run, expectStatus,
  waitForS2, s2Gate, raceS1, raceS2, outcome, submitCall, applyCall, rowTouchedGate, ordRows, ordFixtureAssert, ORD, ordS1, CONTROL, ORDER_CONTROL, inFn,
}

export default {
  fixture,
  payload,
  arms: [
    // ===== PARITY with the TS twins (golden.json) ============================================================
    ...parityWindowArms,
    ...parityFingerprintArms,
    ...parityApplyArms,
    ...revertParityArms,
    {
      name: 'parity: a sub-millisecond row hashes at ms precision AND the image keeps microseconds / image_ms floors them',
      check: `${insSo(390, E.SA, U.SA, 'start', '2026-05-10T00:00:00.123999Z')}
        ${assert(`public.sa_soundoff_image(${`(SELECT s FROM public.sa_soundoffs s WHERE s.id = '${id(390)}')`})->>'submitted_at' = '2026-05-10T00:00:00.123999Z'`, 'image lost the microseconds')}
        ${assert(`public.sa_soundoff_image_ms(${`(SELECT s FROM public.sa_soundoffs s WHERE s.id = '${id(390)}')`})->>'submitted_at' = '2026-05-10T00:00:00.123Z'`, 'image_ms did not floor to the millisecond')}
        ${assert(`public.sa_soundoff_fingerprint('${id(E.SA)}', ARRAY[timestamptz '2026-05-10T00:00:00Z']) =
                  (SELECT encode(sha256(convert_to(string_agg(s.id::text || '|' || floor(extract(epoch FROM s.submitted_at) * 1000)::bigint::text || '|' || s.type || '|' || s.status || '|' || CASE WHEN s.deleted_at IS NULL THEN '0' ELSE '1' END, E'\\n' ORDER BY s.id::text COLLATE "C"), 'UTF8')), 'hex')
                   FROM public.sa_soundoffs s WHERE s.sa_id = '${id(E.SA)}' AND s.submitted_at >= timestamptz '2026-04-30T00:00:00Z' AND s.submitted_at < timestamptz '2026-05-17T00:00:00Z')`,
      'fingerprint is not the independently built ms hash')}`,
      expect: 'pass',
    },
    {
      name: 'fingerprint: only THIS SA (another SA in the same windows is ignored), only rows inside the windows',
      check: `${stash('f1', `public.sa_soundoff_fingerprint('${id(E.SA)}', ARRAY[timestamptz '2026-05-06T00:00:00Z'])`)}
        ${insSo(391, E.OTHER, U.OTHER_SA, 'start', '2026-05-07T00:00:00Z')}
        ${insSo(392, E.SA, U.SA, 'start', '2026-07-20T00:00:00Z')}
        ${assert(`public.sa_soundoff_fingerprint('${id(E.SA)}', ARRAY[timestamptz '2026-05-06T00:00:00Z']) = ${kv('f1')}`, 'another SA or a row outside the windows changed the fingerprint')}
        ${insSo(393, E.SA, U.SA, 'start', '2026-05-07T00:00:00Z')}
        ${assert(`public.sa_soundoff_fingerprint('${id(E.SA)}', ARRAY[timestamptz '2026-05-06T00:00:00Z']) <> ${kv('f1')}`, 'a new row of this SA in the window did not change the fingerprint')}
        ${assert(`public.sa_soundoff_fingerprint('${id(E.SA)}', ARRAY[timestamptz '2026-05-06T00:00:00Z']) <> public.sa_soundoff_fingerprint('${id(E.SA)}', ARRAY[timestamptz '2026-05-06T00:00:00Z', timestamptz '2026-05-20T00:00:00Z'])`, 'a second window did not widen the fingerprint')}`,
      expect: 'pass',
    },
    {
      name: 'helper sa_correction_settled_periods: NULL for drafts, codes of submitted OR decided DMCs of THIS SA in touched windows only (twins collapse, sorted)',
      check: `${dmc(D.M1a, E.SA, P.M1a)} ${dmc(D.M1b, E.SA, P.M1b)} ${dmc(D.M2a, E.SA, P.M2a)} ${dmc(D.OTHER_M1, E.OTHER, P.M1a)}
        ${assert(`public.sa_correction_settled_periods('${id(E.SA)}', ARRAY[timestamptz '2026-05-15T10:00:00Z']) IS NULL`, 'drafts reported as settled')}
        ${settle(D.OTHER_M1)}
        ${assert(`public.sa_correction_settled_periods('${id(E.SA)}', ARRAY[timestamptz '2026-05-15T10:00:00Z']) IS NULL`, 'another SA settled DMC leaked in')}
        ${settle(D.M1b)}
        ${assert(`public.sa_correction_settled_periods('${id(E.SA)}', ARRAY[timestamptz '2026-05-15T10:00:00Z']) = ARRAY['0526']`, 'twin B submitted not reported as 0526')}
        ${assert(`public.sa_correction_settled_periods('${id(E.SA)}', ARRAY[timestamptz '2026-05-06T00:00:00Z']) = ARRAY['0526']`, 'window 1-15 only: expected 0526')}
        ${assert(`public.sa_correction_settled_periods('${id(E.SA)}', ARRAY[timestamptz '2026-05-20T00:00:00Z']) IS NULL`, 'a settled DMC of another window was reported')}
        ${settle(D.M1a)}
        ${assert(`public.sa_correction_settled_periods('${id(E.SA)}', ARRAY[timestamptz '2026-05-06T00:00:00Z']) = ARRAY['0526']`, 'both twins settled: the code must be listed once')}
        UPDATE public.sa_payroll_dmcs SET review_status = 'approved' WHERE id = '${id(D.M2a)}';
        ${assert(`public.sa_correction_settled_periods('${id(E.SA)}', ARRAY[timestamptz '2026-05-15T10:00:00Z']) = ARRAY['0526','0626']`, 'approved (never submitted) DMC not reported or not sorted')}`,
      expect: 'pass',
    },
    {
      name: 'helper sa_correction_actor_status: a tier role on a profile that is NOT active is forbidden (admin / super_admin / department_manager), reactivating it restores ok',
      check: `${[[U.ADMIN, 'inactive'], [U.SUPER, 'pending'], [U.DEPT, 'deactivated']].map(([a, st]) => `UPDATE public.profiles SET status = '${st}' WHERE id = '${id(a)}';
        ${assert(`public.sa_correction_actor_status('${id(a)}', '${id(E.SA)}') = 'forbidden'`, `actor ${a} with status ${st} must be forbidden`)}
        UPDATE public.profiles SET status = 'active' WHERE id = '${id(a)}';
        ${assert(`public.sa_correction_actor_status('${id(a)}', '${id(E.SA)}') = 'ok'`, `actor ${a} reactivated must be ok`)}`).join('\n        ')}`,
      expect: 'pass',
    },
    {
      name: 'helper sa_correction_actor_status: ok for admin / super_admin / department_manager, forbidden for the rest and for an unknown actor, own_record for the SA own login and a linked login',
      check: `${[
        [U.ADMIN, E.SA, 'ok'], [U.SUPER, E.SA, 'ok'], [U.DEPT, E.SA, 'ok'],
        [U.SA, E.SA, 'forbidden'], [U.PLAIN, E.SA, 'forbidden'], [U.SA_LINKED, E.SA, 'forbidden'],
        [U.ADMIN_SA, E.ADM, 'own_record'], [U.ADMIN_LINKED, E.SA, 'own_record'],
        [U.ADMIN_SA, E.SA, 'ok'], [U.ADMIN_LINKED, E.OTHER, 'ok'],
      ].map(([a, e, want]) => assert(`public.sa_correction_actor_status('${id(a)}', '${id(e)}') = '${want}'`, `actor ${a} on ${e} must be ${want}`)).join('\n        ')}
        ${assert(`public.sa_correction_actor_status('${GHOST}', '${id(E.SA)}') = 'forbidden'`, 'unknown actor must be forbidden')}
        ${assert(`public.sa_correction_actor_status(NULL, '${id(E.SA)}') = 'forbidden'`, 'NULL actor must be forbidden')}`,
      expect: 'pass',
    },

    // ===== happy paths: exact rows and exact images ==========================================================
    {
      name: 'add_end happy path: End created (on_duty, shift copied, submitted_by actor, provenance set, no GPS); correction applied with before [] and after [created image]; windows returned',
      check: `${corr(C.c1, 'add_end', S.A, '2026-05-06T09:00:00Z')}
        ${run('r', C.c1, { actor: U.SUPER })}
        ${expectStatus('r', 'applied')}
        ${assert(`${res('r')}->'windows' = '[{"start":"2026-05-01","end":"2026-05-15"}]'::jsonb`, 'windows not returned')}
        ${assert(`${res('r')}->>'created_soundoff_id' IS NOT NULL`, 'created id not returned')}
        ${assert(`(SELECT count(*) FROM public.sa_soundoffs WHERE sa_id = '${id(E.SA)}') = 10`, 'exactly one row must have been added')}
        ${assert(`${colE(newId('r'), 'type')} = 'end' AND ${colE(newId('r'), 'status')} = 'on_duty' AND ${colE(newId('r'), 'shift')} = 'NS'`, 'new row type/status/shift wrong')}
        ${assert(`${colE(newId('r'), 'submitted_at')} = timestamptz '2026-05-06T09:00:00Z' AND ${colE(newId('r'), 'sa_id')} = '${id(E.SA)}'`, 'new row time/sa wrong')}
        ${assert(`${colE(newId('r'), 'submitted_by')} = '${id(U.SUPER)}' AND ${colE(newId('r'), 'created_by_correction_id')} = '${id(C.c1)}'`, 'new row provenance wrong')}
        ${assert(`${colE(newId('r'), 'latitude')} IS NULL AND ${colE(newId('r'), 'longitude')} IS NULL AND ${colE(newId('r'), 'deleted_at')} IS NULL`, 'new row must have no GPS and be live')}
        ${assert(`${ccol(C.c1, 'status')} = 'applied' AND ${ccol(C.c1, 'decided_by')} = '${id(U.SUPER)}' AND ${ccol(C.c1, 'decided_at')} IS NOT NULL AND ${ccol(C.c1, 'decision_note')} = 'ok'`, 'correction decision not stamped')}
        ${assert(`${ccol(C.c1, 'before')} = '[]'::jsonb`, 'before must be []')}
        ${assert(`${ccol(C.c1, 'after')} = jsonb_build_array(jsonb_build_object('id', ${newId('r')}, 'submitted_at', '2026-05-06T09:00:00.000000Z', 'type', 'end', 'status', 'on_duty', 'shift', 'NS', 'deleted', false))`, 'after image not exact')}
        ${assert(`${ccol(C.c1, 'created_soundoff_id')} = ${newId('r')}`, 'created_soundoff_id not stored')}
        ${assert(`${col(S.A, 'type')} = 'start' AND ${col(S.A, 'submitted_at')} = timestamptz '2026-05-06T00:00:00Z' AND ${col(S.A, 'deleted_at')} IS NULL`, 'target was touched')}`,
      expect: 'pass',
    },
    {
      name: 'add_start happy path: Start created before the End (shift copied)',
      check: `${corr(C.c1, 'add_start', S.B, '2026-05-12T00:00:00Z')}
        ${run('r', C.c1)}
        ${expectStatus('r', 'applied')}
        ${assert(`${colE(newId('r'), 'type')} = 'start' AND ${colE(newId('r'), 'status')} = 'on_duty' AND ${colE(newId('r'), 'shift')} = 'DS' AND ${colE(newId('r'), 'submitted_at')} = timestamptz '2026-05-12T00:00:00Z'`, 'new Start wrong')}
        ${assert(`${colE(newId('r'), 'created_by_correction_id')} = '${id(C.c1)}' AND ${colE(newId('r'), 'submitted_by')} = '${id(U.ADMIN)}'`, 'new Start provenance wrong')}
        ${assert(`${ccol(C.c1, 'before')} = '[]'::jsonb AND ${ccol(C.c1, 'after')}->0->>'type' = 'start' AND jsonb_array_length(${ccol(C.c1, 'after')}) = 1`, 'before/after wrong')}
        ${assert(`${col(S.B, 'type')} = 'end' AND ${col(S.B, 'submitted_at')} = timestamptz '2026-05-12T10:00:00Z'`, 'target was touched')}`,
      expect: 'pass',
    },
    {
      name: 'correct_time happy path: only submitted_at moves (+ updated_at / last_edited_by); before/after images exact',
      check: `${corr(C.c1, 'correct_time', S.C, '2026-05-08T00:30:00Z')}
        ${run('r', C.c1, { actor: U.SUPER })}
        ${expectStatus('r', 'applied')}
        ${assert(`${res('r')}->>'created_soundoff_id' IS NULL`, 'no row may be created')}
        ${assert(`${col(S.C, 'submitted_at')} = timestamptz '2026-05-08T00:30:00Z' AND ${col(S.C, 'type')} = 'start' AND ${col(S.C, 'shift')} = 'DS' AND ${col(S.C, 'status')} = 'on_duty' AND ${col(S.C, 'deleted_at')} IS NULL`, 'row not moved or other columns changed')}
        ${assert(`${col(S.C, 'updated_at')} IS NOT NULL AND ${col(S.C, 'last_edited_by')} = '${id(U.SUPER)}'`, 'edit stamp missing')}
        ${assert(`(SELECT count(*) FROM public.sa_soundoffs WHERE sa_id = '${id(E.SA)}') = 9`, 'row count changed')}
        ${assert(`${ccol(C.c1, 'before')} = jsonb_build_array(jsonb_build_object('id', '${id(S.C)}'::uuid, 'submitted_at', '2026-05-08T00:00:00.000000Z', 'type', 'start', 'status', 'on_duty', 'shift', 'DS', 'deleted', false))`, 'before image not exact')}
        ${assert(`${ccol(C.c1, 'after')} = jsonb_build_array(jsonb_build_object('id', '${id(S.C)}'::uuid, 'submitted_at', '2026-05-08T00:30:00.000000Z', 'type', 'start', 'status', 'on_duty', 'shift', 'DS', 'deleted', false))`, 'after image not exact')}
        ${assert(`${ccol(C.c1, 'created_soundoff_id')} IS NULL AND ${ccol(C.c1, 'status')} = 'applied'`, 'correction not closed')}`,
      expect: 'pass',
    },
    {
      name: 'correct_time keeps the microseconds of the BEFORE image exact (revert restores them)',
      check: `${insSo(390, E.SA, U.SA, 'start', '2026-05-10T00:00:00.123999Z')}
        ${corr(C.c1, 'correct_time', 390, '2026-05-10T00:10:00Z')}
        ${run('r', C.c1)}
        ${expectStatus('r', 'applied')}
        ${assert(`${ccol(C.c1, 'before')}->0->>'submitted_at' = '2026-05-10T00:00:00.123999Z'`, 'before image lost the microseconds')}
        ${assert(`${ccol(C.c1, 'after')}->0->>'submitted_at' = '2026-05-10T00:10:00.000000Z'`, 'after image wrong')}`,
      expect: 'pass',
    },
    {
      name: 'mark_day_off happy path: type/status day_off, shift cleared, same instant; before/after images exact',
      check: `${corr(C.c1, 'mark_day_off', S.D)}
        ${run('r', C.c1, { actor: U.DEPT })}
        ${expectStatus('r', 'applied')}
        ${assert(`${col(S.D, 'type')} = 'day_off' AND ${col(S.D, 'status')} = 'day_off' AND ${col(S.D, 'shift')} IS NULL AND ${col(S.D, 'submitted_at')} = timestamptz '2026-05-09T00:00:00Z' AND ${col(S.D, 'deleted_at')} IS NULL`, 'row not turned into a day off')}
        ${assert(`${col(S.D, 'updated_at')} IS NOT NULL AND ${col(S.D, 'last_edited_by')} = '${id(U.DEPT)}'`, 'edit stamp missing')}
        ${assert(`${ccol(C.c1, 'before')} = jsonb_build_array(jsonb_build_object('id', '${id(S.D)}'::uuid, 'submitted_at', '2026-05-09T00:00:00.000000Z', 'type', 'start', 'status', 'on_duty', 'shift', 'DS', 'deleted', false))`, 'before image not exact')}
        ${assert(`${ccol(C.c1, 'after')} = jsonb_build_array(jsonb_build_object('id', '${id(S.D)}'::uuid, 'submitted_at', '2026-05-09T00:00:00.000000Z', 'type', 'day_off', 'status', 'day_off', 'shift', NULL, 'deleted', false))`, 'after image not exact')}`,
      expect: 'pass',
    },
    {
      name: 'trash happy path: deleted_at / deleted_by set, nothing else; windows = the one window the instant touches; images show deleted false -> true',
      check: `${corr(C.c1, 'trash', S.H)}
        ${run('r', C.c1, { actor: U.SUPER })}
        ${expectStatus('r', 'applied')}
        ${assert(`${res('r')}->'windows' = '[{"start":"2026-05-16","end":"2026-05-31"}]'::jsonb`, 'windows wrong')}
        ${assert(`${col(S.H, 'deleted_at')} IS NOT NULL AND ${col(S.H, 'deleted_by')} = '${id(U.SUPER)}' AND ${col(S.H, 'type')} = 'start' AND ${col(S.H, 'submitted_at')} = timestamptz '2026-05-20T00:00:00Z'`, 'row not trashed as expected')}
        ${assert(`${ccol(C.c1, 'before')}->0->>'deleted' = 'false' AND ${ccol(C.c1, 'after')}->0->>'deleted' = 'true' AND ${ccol(C.c1, 'after')}->0->>'type' = 'start'`, 'images wrong')}
        ${assert(`(SELECT count(*) FROM public.sa_soundoffs WHERE sa_id = '${id(E.SA)}') = 9`, 'a trash must keep the row')}`,
      expect: 'pass',
    },
    {
      name: 'a correction across the 16th cut-off returns BOTH windows',
      check: `${corr(C.c1, 'add_end', S.I, '2026-05-15T20:00:00Z')}
        ${run('r', C.c1)}
        ${expectStatus('r', 'applied')}
        ${assert(`${res('r')}->'windows' = '[{"start":"2026-05-01","end":"2026-05-15"},{"start":"2026-05-16","end":"2026-05-31"}]'::jsonb`, 'both windows expected, in start order')}`,
      expect: 'pass',
    },
    {
      name: 'a correction on SA X never changes SA Y: all five kinds applied to X leave every other SA row and correction byte-identical',
      check: `${corr(C.c4, 'add_end', S.A, '2026-05-06T09:00:00Z')} ${corr(C.c5, 'correct_time', S.C, '2026-05-08T00:30:00Z')}
        ${corr(C.c2, 'mark_day_off', S.D)} ${corr(C.c3, 'trash', S.H)} ${corr(C.c6, 'add_start', S.B, '2026-05-12T00:00:00Z')}
        ${corr(C.c1, 'trash', S.X4)}
        ${stash('y0', `(SELECT md5(string_agg(s::text, E'\\n' ORDER BY s.id)) FROM public.sa_soundoffs s WHERE s.sa_id <> '${id(E.SA)}')`)}
        ${stash('yc0', `(SELECT md5(string_agg(c::text, E'\\n' ORDER BY c.id)) FROM public.sa_soundoff_corrections c WHERE c.sa_id <> '${id(E.SA)}')`)}
        ${stash('yf0', `public.sa_soundoff_fingerprint('${id(E.OTHER)}', ARRAY[timestamptz '2026-05-06T00:00:00Z', timestamptz '2026-05-20T00:00:00Z'])`)}
        ${[C.c4, C.c5, C.c2, C.c3, C.c6].map((c) => `${run(`r${c}`, c)} ${expectStatus(`r${c}`, 'applied')}`).join('\n        ')}
        ${assert(`(SELECT md5(string_agg(s::text, E'\\n' ORDER BY s.id)) FROM public.sa_soundoffs s WHERE s.sa_id <> '${id(E.SA)}') = ${kv('y0')}`, 'another SA sound-off row changed')}
        ${assert(`(SELECT md5(string_agg(c::text, E'\\n' ORDER BY c.id)) FROM public.sa_soundoff_corrections c WHERE c.sa_id <> '${id(E.SA)}') = ${kv('yc0')}`, 'another SA correction changed')}
        ${assert(`public.sa_soundoff_fingerprint('${id(E.OTHER)}', ARRAY[timestamptz '2026-05-06T00:00:00Z', timestamptz '2026-05-20T00:00:00Z']) = ${kv('yf0')}`, 'another SA fingerprint changed')}
        ${assert(`(SELECT count(*) FROM public.sa_soundoffs WHERE sa_id = '${id(E.SA)}' AND (updated_at IS NOT NULL OR created_by_correction_id IS NOT NULL OR deleted_at IS NOT NULL)) >= 5`, 'the corrections on X did not write')}`,
      expect: 'pass',
    },
    {
      name: 'a correction of X that points at a sound-off of Y is refused (conflict / target_missing) and writes nothing',
      check: refused(`${corr(C.c1, 'trash', S.X1, null, { sa: E.SA })}`, C.c1, 'conflict', 'target_missing'),
      expect: 'pass',
    },

    // ===== conflicts =====================================================================================
    {
      name: 'conflict: the fingerprint passed no longer matches (a sound-off was added after it was computed) — nothing written, correction still requested',
      check: refused(`${corr(C.c1, 'add_end', S.A, '2026-05-06T09:00:00Z')}
        ${stash('fp', `public.arm_fp('${id(C.c1)}')`)}
        ${insSo(395, E.SA, U.SA, 'day_off', '2026-05-07T01:00:00Z', null)}`, C.c1, 'conflict', 'sound-offs changed', { fp: kv('fp') }),
      expect: 'pass',
    },
    {
      name: 'conflict: a sound-off in a window was soft-deleted after the fingerprint was computed',
      check: refused(`${corr(C.c1, 'add_end', S.A, '2026-05-06T09:00:00Z')}
        ${stash('fp', `public.arm_fp('${id(C.c1)}')`)}
        UPDATE public.sa_soundoffs SET deleted_at = now() WHERE id = '${id(S.CE)}';`, C.c1, 'conflict', 'sound-offs changed', { fp: kv('fp') }),
      expect: 'pass',
    },
    {
      name: 'conflict: the target changed since the request (type edited) while the fingerprint is current',
      check: refused(`${corr(C.c1, 'trash', S.D)}
        UPDATE public.sa_soundoffs SET type = 'end' WHERE id = '${id(S.D)}';`, C.c1, 'conflict', 'target changed'),
      expect: 'pass',
    },
    {
      name: 'conflict: the target was soft-deleted since the request',
      check: refused(`${corr(C.c1, 'trash', S.D)}
        UPDATE public.sa_soundoffs SET deleted_at = now() WHERE id = '${id(S.D)}';`, C.c1, 'conflict', 'target changed'),
      expect: 'pass',
    },
    {
      name: 'conflict: the request was made on an ALREADY soft-deleted target (its snapshot is the deleted image, so only the deleted_at check refuses it)',
      check: refused(`UPDATE public.sa_soundoffs SET deleted_at = now() WHERE id = '${id(S.D)}';
        ${corr(C.c1, 'trash', S.D)}
        ${assert(`${ccol(C.c1, 'target_snapshot')} = public.sa_soundoff_image_ms((SELECT s FROM public.sa_soundoffs s WHERE s.id = '${id(S.D)}'))`, 'fixture: the snapshot must equal the current (deleted) image')}`, C.c1, 'conflict', 'target changed'),
      expect: 'pass',
    },
    {
      name: 'conflict: the target time changed since the request (the ms snapshot no longer matches)',
      check: refused(`${corr(C.c1, 'trash', S.D)}
        UPDATE public.sa_soundoffs SET submitted_at = submitted_at + interval '1 minute' WHERE id = '${id(S.D)}';`, C.c1, 'conflict', 'target changed'),
      expect: 'pass',
    },
    {
      name: 'a sub-millisecond difference in the target is NOT a conflict (snapshot is ms precision)',
      check: `${insSo(390, E.SA, U.SA, 'start', '2026-05-10T00:00:00.123999Z')}
        ${corr(C.c1, 'trash', 390)}
        ${run('r', C.c1)}
        ${expectStatus('r', 'applied')}`,
      expect: 'pass',
    },

    // ===== Review Focus 1 + 2: settled DMCs ===================================================================
    {
      name: 'REVIEW FOCUS 1 submitted_window: Start on the 15th, End proposed on the 16th (16-31 still a draft), DMC 1-15 submitted — refused with periods [0526], nothing written',
      check: `${dmc(D.M1a, E.SA, P.M1a)} ${dmc(D.M2a, E.SA, P.M2a)} ${settle(D.M1a)}
        ${refused(corr(C.c1, 'add_end', S.I, '2026-05-15T20:00:00Z'), C.c1, 'submitted_window')}
        ${assert(`${res('r')}->'periods' = '["0526"]'::jsonb`, 'periods must be exactly [0526]')}`,
      expect: 'pass',
    },
    {
      name: 'submitted_window lists every settled window, sorted: 1-15 submitted and 16-31 approved -> [0526, 0626]',
      check: `${dmc(D.M1a, E.SA, P.M1a)} ${dmc(D.M2a, E.SA, P.M2a)} ${settle(D.M1a)}
        UPDATE public.sa_payroll_dmcs SET review_status = 'approved' WHERE id = '${id(D.M2a)}';
        ${refused(corr(C.c1, 'add_end', S.I, '2026-05-15T20:00:00Z'), C.c1, 'submitted_window')}
        ${assert(`${res('r')}->'periods' = '["0526","0626"]'::jsonb`, 'periods must be [0526, 0626]')}`,
      expect: 'pass',
    },
    {
      name: 'REVIEW FOCUS 2 twin: the DMC submitted under the OTHER payroll_periods id of the same window still refuses (matched by window, not by id)',
      check: `${dmc(D.M1b, E.SA, P.M1b)} ${settle(D.M1b)}
        ${refused(corr(C.c1, 'add_end', S.A, '2026-05-06T09:00:00Z'), C.c1, 'submitted_window')}
        ${assert(`${res('r')}->'periods' = '["0526"]'::jsonb`, 'periods must be [0526]')}`,
      expect: 'pass',
    },
    {
      name: 'REVIEW FOCUS 2: a DMC approved with submitted_at NULL refuses',
      check: `${dmc(D.M1a, E.SA, P.M1a)} UPDATE public.sa_payroll_dmcs SET review_status = 'approved' WHERE id = '${id(D.M1a)}';
        ${refused(corr(C.c1, 'add_end', S.A, '2026-05-06T09:00:00Z'), C.c1, 'submitted_window')}`,
      expect: 'pass',
    },
    {
      name: 'REVIEW FOCUS 2: a DMC denied (submitted_at NULL) refuses',
      check: `${dmc(D.M1a, E.SA, P.M1a)} UPDATE public.sa_payroll_dmcs SET review_status = 'denied' WHERE id = '${id(D.M1a)}';
        ${refused(corr(C.c1, 'trash', S.A), C.c1, 'submitted_window')}`,
      expect: 'pass',
    },
    {
      name: 'REVIEW FOCUS 2: a plain draft DMC (pending, never submitted) does not block',
      check: `${dmc(D.M1a, E.SA, P.M1a)} ${dmc(D.M1b, E.SA, P.M1b)} ${corr(C.c1, 'add_end', S.A, '2026-05-06T09:00:00Z')}
        ${run('r', C.c1)} ${expectStatus('r', 'applied')}`,
      expect: 'pass',
    },
    {
      name: 'REVIEW FOCUS 2: a submitted DMC of ANOTHER SA in the window does not block',
      check: `${dmc(D.OTHER_M1, E.OTHER, P.M1a)} ${settle(D.OTHER_M1)} ${corr(C.c1, 'add_end', S.A, '2026-05-06T09:00:00Z')}
        ${run('r', C.c1)} ${expectStatus('r', 'applied')}`,
      expect: 'pass',
    },
    {
      name: 'a submitted DMC in a window the correction does not touch does not block (window 16-31 settled, correction only in 1-15)',
      check: `${dmc(D.M2a, E.SA, P.M2a)} ${settle(D.M2a)} ${corr(C.c1, 'add_end', S.A, '2026-05-06T09:00:00Z')}
        ${run('r', C.c1)} ${expectStatus('r', 'applied')}`,
      expect: 'pass',
    },
    {
      name: 'the OLD instant counts: correct_time moving a row from a settled window (1-15 only) into 16-31 is refused',
      check: `${dmc(D.M1a, E.SA, P.M1a)} ${settle(D.M1a)} ${insSo(399, E.SA, U.SA, 'start', '2026-05-14T12:00:00Z')}
        ${refused(corr(C.c1, 'correct_time', 399, '2026-05-16T12:00:00Z'), C.c1, 'submitted_window')}`,
      expect: 'pass',
    },
    {
      name: 'the NEW instant counts: correct_time moving a row from an open window (16-31 only) into a settled one (1-15) is refused',
      check: `${dmc(D.M1a, E.SA, P.M1a)} ${settle(D.M1a)} ${insSo(399, E.SA, U.SA, 'start', '2026-05-16T12:00:00Z')}
        ${refused(corr(C.c1, 'correct_time', 399, '2026-05-14T12:00:00Z'), C.c1, 'submitted_window')}`,
      expect: 'pass',
    },

    // ===== Review Focus 3: time clash ====================================================================
    {
      name: 'REVIEW FOCUS 3 time_clash: a live sound-off at exactly proposed_at refuses, nothing written',
      check: refused(`${insSo(396, E.SA, U.SA, 'day_off', '2026-05-06T09:00:00Z', null)} ${corr(C.c1, 'add_end', S.A, '2026-05-06T09:00:00Z')}`, C.c1, 'time_clash'),
      expect: 'pass',
    },
    {
      name: 'REVIEW FOCUS 3: a SOFT-DELETED row at that instant is not a clash',
      check: `${insSo(396, E.SA, U.SA, 'day_off', '2026-05-06T09:00:00Z', null, 'now()')} ${corr(C.c1, 'add_end', S.A, '2026-05-06T09:00:00Z')}
        ${run('r', C.c1)} ${expectStatus('r', 'applied')}`,
      expect: 'pass',
    },
    {
      name: 'time_clash is by MILLISECOND: a row at 09:00:00.000400 clashes with a proposal at 09:00:00.000 (JS compares ms)',
      check: refused(`${insSo(396, E.SA, U.SA, 'day_off', '2026-05-06T09:00:00.000400Z', null)} ${corr(C.c1, 'add_end', S.A, '2026-05-06T09:00:00Z')}`, C.c1, 'time_clash'),
      expect: 'pass',
    },
    {
      name: 'another SA\'s sound-off at that instant is not a clash',
      check: `${insSo(396, E.OTHER, U.OTHER_SA, 'day_off', '2026-05-06T09:00:00Z', null)} ${corr(C.c1, 'add_end', S.A, '2026-05-06T09:00:00Z')}
        ${run('r', C.c1)} ${expectStatus('r', 'applied')}`,
      expect: 'pass',
    },
    {
      name: 'correct_time onto the instant of another live sound-off of the same SA refuses (time_clash)',
      check: refused(corr(C.c1, 'correct_time', S.C, '2026-05-08T10:00:00Z'), C.c1, 'time_clash'),
      expect: 'pass',
    },

    // ===== invalid: the 24h pairing edge (the engine pairs when end - start <= 24h) =====================
    ...[
      ['add_end exactly 24h after the Start is ACCEPTED (the engine pairs at <= 24h)', 'add_end', S.A, '2026-05-07T00:00:00Z', 'applied'],
      ['add_end 24h + 1 ms after the Start is refused', 'add_end', S.A, '2026-05-07T00:00:00.001Z', 'invalid'],
      ['add_end exactly AT the Start instant is refused (must be strictly after)', 'add_end', S.A, '2026-05-06T00:00:00Z', 'invalid'],
      ['add_end 1 ms after the Start is accepted', 'add_end', S.A, '2026-05-06T00:00:00.001Z', 'applied'],
      ['add_end before the Start is refused', 'add_end', S.A, '2026-05-05T23:00:00Z', 'invalid'],
      ['add_start exactly 24h before the End is ACCEPTED', 'add_start', S.B, '2026-05-11T10:00:00Z', 'applied'],
      ['add_start 24h + 1 ms before the End is refused', 'add_start', S.B, '2026-05-11T09:59:59.999Z', 'invalid'],
      ['add_start exactly AT the End instant is refused (must be strictly before)', 'add_start', S.B, '2026-05-12T10:00:00Z', 'invalid'],
      ['add_start 1 ms before the End is accepted', 'add_start', S.B, '2026-05-12T09:59:59.999Z', 'applied'],
      ['add_start after the End is refused', 'add_start', S.B, '2026-05-12T11:00:00Z', 'invalid'],
      ['correct_time by exactly 48h is accepted', 'correct_time', S.A, '2026-05-04T00:00:00Z', 'applied'],
      ['correct_time by 48h + 1 ms is refused', 'correct_time', S.A, '2026-05-03T23:59:59.999Z', 'invalid'],
      ['correct_time forward by 48h + 1 ms is refused', 'correct_time', S.A, '2026-05-08T00:00:00.001Z', 'invalid'],
    ].map(([name, kind, target, at, want]) => ({
      name: `shape: ${name}`,
      check: want === 'applied'
        ? `${corr(C.c1, kind, target, at)} ${run('r', C.c1)} ${expectStatus('r', 'applied')}`
        : refused(corr(C.c1, kind, target, at), C.c1, 'invalid', 'shape'),
      expect: 'pass',
    })),
    {
      name: 'shape: correct_time to the SAME instant is refused (unchanged)',
      check: refused(corr(C.c1, 'correct_time', S.C, '2026-05-08T00:00:00Z'), C.c1, 'invalid', 'shape'),
      expect: 'pass',
    },
    {
      name: 'shape: correct_time to the same MILLISECOND (the stored value has microseconds) is refused as unchanged',
      check: refused(`${insSo(390, E.SA, U.SA, 'start', '2026-05-10T00:00:00.000400Z')} ${corr(C.c1, 'correct_time', 390, '2026-05-10T00:00:00Z')}`, C.c1, 'invalid', 'shape'),
      expect: 'pass',
    },
    {
      name: 'shape: add_end at 24h exactly from a sub-millisecond Start is judged at ms (Start 00:00:00.000900 -> End 24h later at .000 is accepted)',
      check: `${insSo(390, E.SA, U.SA, 'start', '2026-05-10T00:00:00.000900Z')} ${corr(C.c1, 'add_end', 390, '2026-05-11T00:00:00Z')}
        ${run('r', C.c1)} ${expectStatus('r', 'applied')}`,
      expect: 'pass',
    },
    {
      name: 'shape: add_end on an End is refused',
      check: refused(corr(C.c1, 'add_end', S.B, '2026-05-12T11:00:00Z'), C.c1, 'invalid', 'shape'),
      expect: 'pass',
    },
    {
      name: 'shape: add_end on a day-off row is refused',
      check: refused(corr(C.c1, 'add_end', S.G, '2026-05-14T03:00:00Z'), C.c1, 'invalid', 'shape'),
      expect: 'pass',
    },
    {
      name: 'shape: add_start on a Start is refused',
      check: refused(corr(C.c1, 'add_start', S.A, '2026-05-05T23:00:00Z'), C.c1, 'invalid', 'shape'),
      expect: 'pass',
    },
    {
      name: 'shape: mark_day_off on an End is refused',
      check: refused(corr(C.c1, 'mark_day_off', S.B), C.c1, 'invalid', 'shape'),
      expect: 'pass',
    },
    {
      name: 'invalid: correct_time into the future is refused (time_in_future), not applied',
      check: refused(`${insSo(397, E.SA, U.SA, 'start', "2000-01-01T00:00:00Z")} UPDATE public.sa_soundoffs SET submitted_at = now() - interval '2 hours' WHERE id = '${id(397)}';
        INSERT INTO public.sa_soundoff_corrections (id, sa_id, soundoff_id, kind, proposed_at, reason, status, requested_by, target_snapshot)
        SELECT '${id(C.c1)}', s.sa_id, s.id, 'correct_time', now() + interval '3 hours', 'because', 'requested', '${id(U.ADMIN)}', public.sa_soundoff_image_ms(s) FROM public.sa_soundoffs s WHERE s.id = '${id(397)}';`, C.c1, 'invalid', 'time_in_future'),
      expect: 'pass',
    },
    {
      name: 'invalid: add_end into the future is refused (time_in_future)',
      check: refused(`${insSo(397, E.SA, U.SA, 'start', "2000-01-01T00:00:00Z")} UPDATE public.sa_soundoffs SET submitted_at = now() - interval '3 hours' WHERE id = '${id(397)}';
        INSERT INTO public.sa_soundoff_corrections (id, sa_id, soundoff_id, kind, proposed_at, reason, status, requested_by, target_snapshot)
        SELECT '${id(C.c1)}', s.sa_id, s.id, 'add_end', now() + interval '2 hours', 'because', 'requested', '${id(U.ADMIN)}', public.sa_soundoff_image_ms(s) FROM public.sa_soundoffs s WHERE s.id = '${id(397)}';`, C.c1, 'invalid', 'time_in_future'),
      expect: 'pass',
    },

    // ===== day-off clash ================================================================================
    {
      name: 'day_off_conflict: mark_day_off on a Start whose PHT day already has a live day off — NO partial write (target unchanged, correction requested, before/after NULL)',
      check: `${refused(corr(C.c1, 'mark_day_off', S.F), C.c1, 'day_off_conflict')}
        ${assert(`${col(S.F, 'type')} = 'start' AND ${col(S.F, 'shift')} = 'DS' AND ${col(S.F, 'updated_at')} IS NULL`, 'target was partially written')}
        ${assert(`${ccol(C.c1, 'before')} IS NULL AND ${ccol(C.c1, 'after')} IS NULL AND ${ccol(C.c1, 'decided_by')} IS NULL`, 'correction image or decision written')}`,
      expect: 'pass',
    },
    {
      name: 'day_off_conflict does not fire when the other day off is soft-deleted (partial index): mark_day_off applies',
      check: `UPDATE public.sa_soundoffs SET deleted_at = now() WHERE id = '${id(S.G)}';
        ${corr(C.c1, 'mark_day_off', S.F)} ${run('r', C.c1)} ${expectStatus('r', 'applied')}
        ${assert(`${col(S.F, 'type')} = 'day_off'`, 'not marked')}`,
      expect: 'pass',
    },

    // ===== statuses of the correction row, unknown ids, actors, null args ================================
    ...['applied', 'rejected', 'cancelled'].map((st) => ({
      name: `not_requested: a correction already ${st} is refused and left untouched`,
      check: refused(corr(C.c1, 'trash', S.D, null, { status: st }), C.c1, 'not_requested', undefined, { statusAfter: st }),
      expect: 'pass',
    })),
    {
      name: 'not_requested: applying the same correction twice — the second call is refused and changes nothing',
      check: `${corr(C.c1, 'add_end', S.A, '2026-05-06T09:00:00Z')} ${run('r', C.c1)} ${expectStatus('r', 'applied')}
        ${snap('after1')} ${run('r2', C.c1)} ${expectStatus('r2', 'not_requested')} ${unchanged('after1', 'second apply wrote something')}
        ${assert(`(SELECT count(*) FROM public.sa_soundoffs WHERE created_by_correction_id = '${id(C.c1)}') = 1`, 'a second row was created')}`,
      expect: 'pass',
    },
    {
      name: 'not_found: an unknown correction id',
      check: `${snap('before')} ${asService} INSERT INTO public.arm_results SELECT 'r', public.apply_sa_soundoff_correction('${id(998)}', '${id(U.ADMIN)}', 'x', 'n'); ${asPostgres}
        ${expectStatus('r', 'not_found')} ${unchanged('before', 'not_found wrote something')}`,
      expect: 'pass',
    },
    ...[
      ['an actor with no tier role (the SA login itself)', U.SA, 'forbidden'],
      ['a plain guard profile', U.PLAIN, 'forbidden'],
      ['an actor with no profile at all', GHOST, 'forbidden'],
      ['an SA\'s linked login without a tier role (forbidden is judged before own_record)', U.SA_LINKED, 'forbidden'],
      ['an admin who is the SA (employees.user_id) — own record', U.ADMIN_SA, 'own_record', E.ADM],
      ['an admin whose login is LINKED to the SA record — own record', U.ADMIN_LINKED, 'own_record'],
    ].map(([what, actor, status, emp]) => ({
      name: `${status}: ${what}`,
      check: refused(emp ? corr(C.c1, 'trash', S.ADM) : corr(C.c1, 'trash', S.D), C.c1, status, undefined, { actor }),
      expect: 'pass',
    })),
    {
      name: 'forbidden: an admin-tier actor whose profile is deactivated (warm cookie) cannot decide a correction; nothing is written',
      check: refused(`${corr(C.c1, 'trash', S.D)} UPDATE public.profiles SET status = 'inactive' WHERE id = '${id(U.ADMIN)}';`, C.c1, 'forbidden'),
      expect: 'pass',
    },
    ...[
      ['admin', U.ADMIN, E.SA], ['super_admin', U.SUPER, E.SA], ['department_manager', U.DEPT, E.SA],
      ['an admin who is an SA, on ANOTHER SA record', U.ADMIN_SA, E.SA], ['an admin linked to one SA record, on another', U.ADMIN_LINKED, E.OTHER],
    ].map(([what, actor, emp]) => ({
      name: `actor allowed: ${what}`,
      check: `${emp === E.OTHER ? corr(C.c1, 'trash', S.X4) : corr(C.c1, 'trash', S.D)} ${run('r', C.c1, { actor })} ${expectStatus('r', 'applied')}
        ${assert(`${ccol(C.c1, 'decided_by')} = '${id(actor)}'`, 'decided_by not the actor')}`,
      expect: 'pass',
    })),
    { name: 'a NULL actor raises (actor and fingerprint are required)', check: `${corr(C.c1, 'trash', S.D)} ${run('r', C.c1, { actor: null })}`, expectError: 'actor and fingerprint are required' },
    { name: 'a NULL fingerprint raises (actor and fingerprint are required)', check: `${corr(C.c1, 'trash', S.D)} ${run('r', C.c1, { fp: 'NULL' })}`, expectError: 'actor and fingerprint are required' },
    {
      name: 'decision_note is optional (NULL stored as NULL)',
      check: `${corr(C.c1, 'trash', S.D)} ${run('r', C.c1, { note: null })} ${expectStatus('r', 'applied')} ${assert(`${ccol(C.c1, 'decision_note')} IS NULL`, 'note not NULL')}`,
      expect: 'pass',
    },

    // ===== grants ======================================================================================
    ...grantArms,
    // The fixture default ACL hands service_role EXECUTE at creation, which makes the migration's own GRANT redundant
    // there. On a database whose function default ACL names no API role, only the explicit GRANTs give service_role access.
    ...FUNCS.map(([name, sig]) => ({
      name: `grants on a database with NO default function ACL for API roles: ${name} — the explicit GRANT gives service_role EXECUTE, authenticated / anon / PUBLIC get none`,
      setup: `ALTER DEFAULT PRIVILEGES IN SCHEMA public REVOKE EXECUTE ON FUNCTIONS FROM anon, authenticated, service_role;`,
      check: `${assert(`has_function_privilege('service_role', '${sig}', 'EXECUTE')`, 'service_role lacks EXECUTE')}
        ${assert(`NOT has_function_privilege('authenticated', '${sig}', 'EXECUTE')`, 'authenticated has EXECUTE')}
        ${assert(`NOT has_function_privilege('anon', '${sig}', 'EXECUTE')`, 'anon has EXECUTE')}
        ${assert(`NOT EXISTS (SELECT 1 FROM pg_proc p, aclexplode(coalesce(p.proacl, acldefault('f', p.proowner))) a WHERE p.oid = '${sig}'::regprocedure AND a.grantee = 0 AND a.privilege_type = 'EXECUTE')`, 'PUBLIC has EXECUTE')}`,
      expect: 'pass',
    })),
    ...deniedArms,
    {
      name: 'idempotent: the payload applies twice (CREATE OR REPLACE + REVOKE/GRANT) and apply still works',
      payload: `${payload}\n${payload}`,
      check: `${corr(C.c1, 'trash', S.D)} ${run('r', C.c1)} ${expectStatus('r', 'applied')}`,
      expect: 'pass',
    },

    // ===== REVERT ==========================================================================================
    {
      name: 'revert correct_time restores the exact original submitted_at INCLUDING MICROSECONDS; type/status/shift/deleted back; correction becomes reverted with reverted_by/at/revert_reason; windows returned',
      check: `${insSo(390, E.SA, U.SA, 'start', '2026-05-10T00:00:00.123999Z')}
        ${applied(C.c1, 'correct_time', 390, '2026-05-10T00:10:00Z')}
        ${assert(`${col(390, 'submitted_at')} = timestamptz '2026-05-10T00:10:00Z'`, 'fixture: apply must have moved the row')}
        ${rrun('rv', C.c1, { actor: U.SUPER, reason: 'wrong fix' })}
        ${expectStatus('rv', 'reverted')}
        ${assert(`${res('rv')}->'windows' = '[{"start":"2026-05-01","end":"2026-05-15"}]'::jsonb`, 'windows not returned')}
        ${assert(`${col(390, 'submitted_at')} = timestamptz '2026-05-10T00:00:00.123999Z'`, 'the microseconds were not restored')}
        ${assert(`${col(390, 'type')} = 'start' AND ${col(390, 'status')} = 'on_duty' AND ${col(390, 'shift')} = 'DS' AND ${col(390, 'deleted_at')} IS NULL`, 'other columns not restored')}
        ${assert(`${col(390, 'last_edited_by')} = '${id(U.SUPER)}' AND ${col(390, 'updated_at')} IS NOT NULL`, 'edit stamp missing')}
        ${assert(`${ccol(C.c1, 'status')} = 'reverted' AND ${ccol(C.c1, 'reverted_by')} = '${id(U.SUPER)}' AND ${ccol(C.c1, 'reverted_at')} IS NOT NULL AND ${ccol(C.c1, 'revert_reason')} = 'wrong fix'`, 'revert stamps wrong')}
        ${assert(`${ccol(C.c1, 'decided_by')} = '${id(U.ADMIN)}' AND jsonb_array_length(${ccol(C.c1, 'before')}) = 1 AND jsonb_array_length(${ccol(C.c1, 'after')}) = 1`, 'the apply record must stay intact')}`,
      expect: 'pass',
    },
    {
      name: 'revert add_end soft-deletes the created End (deleted_at, deleted_by, last_edited_by), never hard-deletes it, and leaves the original Start untouched',
      check: `${applied(C.c1, 'add_end', S.A, '2026-05-06T09:00:00Z')}
        ${rrun('rv', C.c1, { actor: U.SUPER })}
        ${expectStatus('rv', 'reverted')}
        ${assert(`${colE(newId('a701'), 'deleted_at')} IS NOT NULL AND ${colE(newId('a701'), 'deleted_by')} = '${id(U.SUPER)}' AND ${colE(newId('a701'), 'last_edited_by')} = '${id(U.SUPER)}'`, 'created End not soft-deleted by the actor')}
        ${assert(`${colE(newId('a701'), 'type')} = 'end' AND ${colE(newId('a701'), 'submitted_at')} = timestamptz '2026-05-06T09:00:00Z' AND ${colE(newId('a701'), 'created_by_correction_id')} = '${id(C.c1)}'`, 'the soft-deleted End must keep its data and provenance')}
        ${assert(`(SELECT count(*) FROM public.sa_soundoffs WHERE sa_id = '${id(E.SA)}') = 10`, 'the created row was hard-deleted')}
        ${assert(`${col(S.A, 'type')} = 'start' AND ${col(S.A, 'submitted_at')} = timestamptz '2026-05-06T00:00:00Z' AND ${col(S.A, 'deleted_at')} IS NULL AND ${col(S.A, 'updated_at')} IS NULL`, 'the original Start was touched')}
        ${assert(`${ccol(C.c1, 'status')} = 'reverted' AND ${ccol(C.c1, 'created_soundoff_id')} = ${newId('a701')}`, 'correction not closed / created id lost')}`,
      expect: 'pass',
    },
    {
      name: 'revert add_start soft-deletes the created Start, End untouched',
      check: `${applied(C.c1, 'add_start', S.B, '2026-05-12T00:00:00Z')}
        ${rrun('rv', C.c1)}
        ${expectStatus('rv', 'reverted')}
        ${assert(`${colE(newId('a701'), 'deleted_at')} IS NOT NULL AND ${colE(newId('a701'), 'type')} = 'start'`, 'created Start not soft-deleted')}
        ${assert(`${col(S.B, 'type')} = 'end' AND ${col(S.B, 'deleted_at')} IS NULL AND ${col(S.B, 'updated_at')} IS NULL`, 'the End was touched')}`,
      expect: 'pass',
    },
    {
      name: 'revert trash un-trashes: deleted_at and deleted_by back to NULL, time/type/shift unchanged',
      check: `${applied(C.c1, 'trash', S.H)}
        ${assert(`${col(S.H, 'deleted_at')} IS NOT NULL AND ${col(S.H, 'deleted_by')} IS NOT NULL`, 'fixture: apply must have trashed the row')}
        ${rrun('rv', C.c1, { actor: U.DEPT })}
        ${expectStatus('rv', 'reverted')}
        ${assert(`${col(S.H, 'deleted_at')} IS NULL AND ${col(S.H, 'deleted_by')} IS NULL`, 'row still trashed')}
        ${assert(`${col(S.H, 'type')} = 'start' AND ${col(S.H, 'shift')} = 'DS' AND ${col(S.H, 'submitted_at')} = timestamptz '2026-05-20T00:00:00Z' AND ${col(S.H, 'last_edited_by')} = '${id(U.DEPT)}'`, 'row data changed by the un-trash')}
        ${assert(`${res('rv')}->'windows' = '[{"start":"2026-05-16","end":"2026-05-31"}]'::jsonb`, 'windows wrong')}`,
      expect: 'pass',
    },
    {
      name: 'revert mark_day_off restores type / status / shift (and the instant)',
      check: `${applied(C.c1, 'mark_day_off', S.D)}
        ${assert(`${col(S.D, 'type')} = 'day_off' AND ${col(S.D, 'shift')} IS NULL`, 'fixture: apply must have marked the day off')}
        ${rrun('rv', C.c1)}
        ${expectStatus('rv', 'reverted')}
        ${assert(`${col(S.D, 'type')} = 'start' AND ${col(S.D, 'status')} = 'on_duty' AND ${col(S.D, 'shift')} = 'DS' AND ${col(S.D, 'submitted_at')} = timestamptz '2026-05-09T00:00:00Z' AND ${col(S.D, 'deleted_at')} IS NULL`, 'day-off row not restored to a Start')}`,
      expect: 'pass',
    },
    {
      name: 'apply -> revert -> apply a NEW correction on the same sound-off works (the one-requested index is not tripped by the reverted row); the reverted row stays reverted',
      check: `${applied(C.c1, 'correct_time', S.C, '2026-05-08T00:30:00Z')}
        ${rrun('rv', C.c1)} ${expectStatus('rv', 'reverted')}
        ${corr(C.c2, 'correct_time', S.C, '2026-05-08T00:45:00Z')}
        ${run('r2', C.c2)} ${expectStatus('r2', 'applied')}
        ${assert(`${col(S.C, 'submitted_at')} = timestamptz '2026-05-08T00:45:00Z'`, 'the second correction did not land')}
        ${assert(`${ccol(C.c1, 'status')} = 'reverted' AND ${ccol(C.c2, 'status')} = 'applied'`, 'statuses wrong')}`,
      expect: 'pass',
    },

    // ----- Review Focus 5: rows_changed (every payroll-relevant column of every touched row, microseconds, ownership) -----
    ...[
      ['the created End was retyped', 'UPDATE public.sa_soundoffs SET type = \'start\' WHERE id = ${N};', 'add_end', S.A, '2026-05-06T09:00:00Z', 'N'],
      ['the created End was soft-deleted', 'UPDATE public.sa_soundoffs SET deleted_at = now() WHERE id = ${N};', 'add_end', S.A, '2026-05-06T09:00:00Z', 'N'],
      ['the created End status changed', 'UPDATE public.sa_soundoffs SET status = \'day_off\' WHERE id = ${N};', 'add_end', S.A, '2026-05-06T09:00:00Z', 'N'],
      ['the created End shift changed', 'UPDATE public.sa_soundoffs SET shift = \'DS\' WHERE id = ${N};', 'add_end', S.A, '2026-05-06T09:00:00Z', 'N'],
      ['the created End moved by a minute', 'UPDATE public.sa_soundoffs SET submitted_at = submitted_at + interval \'1 minute\' WHERE id = ${N};', 'add_end', S.A, '2026-05-06T09:00:00Z', 'N'],
      ['the created End moved by ONE MICROSECOND (the image is exact)', 'UPDATE public.sa_soundoffs SET submitted_at = submitted_at + interval \'1 microsecond\' WHERE id = ${N};', 'add_end', S.A, '2026-05-06T09:00:00Z', 'N'],
      ['the created End now belongs to another SA', `UPDATE public.sa_soundoffs SET sa_id = '${id(E.OTHER)}' WHERE id = \${N};`, 'add_end', S.A, '2026-05-06T09:00:00Z', 'N'],
      ['the target Start was retyped (add_end leaves it unchanged, the request snapshot must still match)', `UPDATE public.sa_soundoffs SET type = 'end' WHERE id = '${id(S.A)}';`, 'add_end', S.A, '2026-05-06T09:00:00Z', S.A],
      ['the target Start was soft-deleted', `UPDATE public.sa_soundoffs SET deleted_at = now() WHERE id = '${id(S.A)}';`, 'add_end', S.A, '2026-05-06T09:00:00Z', S.A],
      ['the target Start now belongs to another SA (the snapshot image has no owner)', `UPDATE public.sa_soundoffs SET sa_id = '${id(E.OTHER)}' WHERE id = '${id(S.A)}';`, 'add_end', S.A, '2026-05-06T09:00:00Z', S.A],
      ['the target End of an add_start was retyped', `UPDATE public.sa_soundoffs SET type = 'start' WHERE id = '${id(S.B)}';`, 'add_start', S.B, '2026-05-12T00:00:00Z', S.B],
      ['the corrected row (correct_time) was retyped afterwards', `UPDATE public.sa_soundoffs SET type = 'end' WHERE id = '${id(S.C)}';`, 'correct_time', S.C, '2026-05-08T00:30:00Z', S.C],
      ['the trashed row was un-trashed behind the correction (only the deleted flag differs)', `UPDATE public.sa_soundoffs SET deleted_at = NULL, deleted_by = NULL WHERE id = '${id(S.H)}';`, 'trash', S.H, null, S.H],
      ['the day-off row (mark_day_off) got its status changed back', `UPDATE public.sa_soundoffs SET status = 'on_duty' WHERE id = '${id(S.D)}';`, 'mark_day_off', S.D, null, S.D],
    ].map(([what, mut, kind, target, at, who]) => ({
      name: `REVIEW FOCUS 5 rows_changed: ${what} -> revert refused naming the id, nothing written`,
      check: revRefused(`${applied(C.c1, kind, target, at)}
        ${mut.replaceAll('${N}', newId('a701'))}`, C.c1, 'rows_changed', undefined)
        + `
        ${assert(`${res('rv')}->'ids' = jsonb_build_array(${who === 'N' ? newId('a701') : `'${id(who)}'::uuid`})`, 'rows_changed must name exactly the changed row')}`,
      expect: 'pass',
    })),

    // ----- chained corrections: reverse order only -----
    {
      name: 'CHAINED: C1 add_end creates E, C2 correct_time on E -> revert C1 is later_correction (not rows_changed: F8 order); revert C2 first works, then C1',
      check: `${applied(C.c1, 'add_end', S.A, '2026-05-06T09:00:00Z')}
        ${appliedOn(C.c2, 'correct_time', newId('a701'), '2026-05-06T09:30:00Z')}
        ${revRefused('', C.c1, 'later_correction')}
        ${rrun('rv2', C.c2)} ${expectStatus('rv2', 'reverted')}
        ${assert(`public.sa_soundoff_image((SELECT s FROM public.sa_soundoffs s WHERE s.id = ${newId('a701')})) = ${ccol(C.c1, 'after')}->0`, 'reverting C2 must give back exactly the image C1 recorded')}
        ${rrun('rv1', C.c1)} ${expectStatus('rv1', 'reverted')}
        ${assert(`${colE(newId('a701'), 'deleted_at')} IS NOT NULL`, 'C1 revert must soft-delete E')}
        ${assert(`${ccol(C.c1, 'status')} = 'reverted' AND ${ccol(C.c2, 'status')} = 'reverted'`, 'both must be reverted')}`,
      expect: 'pass',
    },
    {
      name: 'CHAINED: later_correction also when C2 is an add_end on a sound-off C1 had changed (C2 target row unchanged, so rows_changed cannot catch it)',
      check: `${applied(C.c1, 'correct_time', S.D, '2026-05-09T00:30:00Z')}
        ${appliedOn(C.c2, 'add_end', `'${id(S.D)}'`, '2026-05-09T09:00:00Z')}
        ${assert(`public.sa_soundoff_image((SELECT s FROM public.sa_soundoffs s WHERE s.id = '${id(S.D)}')) = ${ccol(C.c1, 'after')}->0`, 'fixture: the changed row must still equal the C1 after image')}
        ${revRefused('', C.c1, 'later_correction')}
        ${rrun('rv2', C.c2)} ${expectStatus('rv2', 'reverted')}
        ${rrun('rv1', C.c1)} ${expectStatus('rv1', 'reverted')}
        ${assert(`${col(S.D, 'submitted_at')} = timestamptz '2026-05-09T00:00:00Z'`, 'the original time must be back')}`,
      expect: 'pass',
    },
    {
      name: 'CHAINED: later_correction also when C2 is an add_start on an End C1 had changed',
      check: `${applied(C.c1, 'correct_time', S.B, '2026-05-12T10:30:00Z')}
        ${appliedOn(C.c2, 'add_start', `'${id(S.B)}'`, '2026-05-12T00:00:00Z')}
        ${revRefused('', C.c1, 'later_correction')}
        ${rrun('rv2', C.c2)} ${expectStatus('rv2', 'reverted')}
        ${rrun('rv1', C.c1)} ${expectStatus('rv1', 'reverted')}
        ${assert(`${col(S.B, 'submitted_at')} = timestamptz '2026-05-12T10:00:00Z'`, 'the original time must be back')}`,
      expect: 'pass',
    },
    {
      name: 'a LATER correction on unrelated rows does not block reverting C1 (later_correction is about the rows the correction named)',
      check: `${applied(C.c1, 'correct_time', S.D, '2026-05-09T00:30:00Z')}
        ${applied(C.c2, 'trash', S.H)}
        ${rrun('rv', C.c1)} ${expectStatus('rv', 'reverted')}
        ${assert(`${ccol(C.c2, 'status')} = 'applied' AND ${col(S.H, 'deleted_at')} IS NOT NULL`, 'the unrelated correction must be untouched')}`,
      expect: 'pass',
    },
    {
      name: 'an EARLIER correction on the same row does not block reverting the later one (C0 then C1 on one row: revert C1 -> row back to C0 result)',
      check: `${applied(C.c1, 'correct_time', S.C, '2026-05-08T00:30:00Z')}
        ${applied(C.c2, 'correct_time', S.C, '2026-05-08T01:00:00Z')}
        ${rrun('rv', C.c2)} ${expectStatus('rv', 'reverted')}
        ${assert(`${col(S.C, 'submitted_at')} = timestamptz '2026-05-08T00:30:00Z' AND ${ccol(C.c1, 'status')} = 'applied'`, 'row must be back at the C1 result with C1 still applied')}`,
      expect: 'pass',
    },

    // ----- conflict, settled windows, day-off clash -----
    {
      name: 'conflict: the expected fingerprint is stale (a sound-off was added in the window after it was computed) — nothing written',
      check: revRefused(`${applied(C.c1, 'add_end', S.A, '2026-05-06T09:00:00Z')}
        ${stash('fp', `public.arm_rfp('${id(C.c1)}')`)}
        ${insSo(395, E.SA, U.SA, 'day_off', '2026-05-07T01:00:00Z', null)}`, C.c1, 'conflict', 'sound-offs changed', { fp: kv('fp') }),
      expect: 'pass',
    },
    {
      name: 'conflict: a fingerprint of the wrong value is refused',
      check: revRefused(applied(C.c1, 'add_end', S.A, '2026-05-06T09:00:00Z'), C.c1, 'conflict', 'sound-offs changed', { fp: `'not-the-fingerprint'` }),
      expect: 'pass',
    },
    {
      name: 'submitted_window: a DMC for the touched window submitted AFTER the apply refuses the revert naming the period; resetting it to a draft lets the revert through',
      check: `${dmc(D.M1a, E.SA, P.M1a)} ${applied(C.c1, 'add_end', S.A, '2026-05-06T09:00:00Z')} ${settle(D.M1a)}
        ${revRefused('', C.c1, 'submitted_window')}
        ${assert(`${res('rv')}->'periods' = '["0526"]'::jsonb`, 'periods must be exactly [0526]')}
        UPDATE public.sa_payroll_dmcs SET submitted_at = NULL WHERE id = '${id(D.M1a)}';
        ${rrun('rv2', C.c1)} ${expectStatus('rv2', 'reverted')}`,
      expect: 'pass',
    },
    ...[['approved'], ['denied']].map(([st]) => ({
      name: `submitted_window: a DMC ${st} (submitted_at NULL) refuses the revert`,
      check: revRefused(`${dmc(D.M1a, E.SA, P.M1a)} ${applied(C.c1, 'add_end', S.A, '2026-05-06T09:00:00Z')}
        UPDATE public.sa_payroll_dmcs SET review_status = '${st}' WHERE id = '${id(D.M1a)}';`, C.c1, 'submitted_window'),
      expect: 'pass',
    })),
    {
      name: 'submitted_window: the DMC submitted under the OTHER payroll_periods id of the same window (twin) still refuses',
      check: revRefused(`${dmc(D.M1b, E.SA, P.M1b)} ${applied(C.c1, 'add_end', S.A, '2026-05-06T09:00:00Z')} ${settle(D.M1b)}`, C.c1, 'submitted_window'),
      expect: 'pass',
    },
    {
      name: 'submitted_window does not fire for another SA\'s submitted DMC, nor for a settled window the correction does not touch',
      check: `${dmc(D.OTHER_M1, E.OTHER, P.M1a)} ${dmc(D.M2a, E.SA, P.M2a)} ${applied(C.c1, 'add_end', S.A, '2026-05-06T09:00:00Z')} ${settle(D.OTHER_M1)} ${settle(D.M2a)}
        ${rrun('rv', C.c1)} ${expectStatus('rv', 'reverted')}`,
      expect: 'pass',
    },
    {
      name: 'submitted_window: the instant being RESTORED counts (correct_time 05-16 -> 05-14, only 16-31 settled: the restored 05-16 sits in 16-31)',
      check: revRefused(`${dmc(D.M2a, E.SA, P.M2a)} ${insSo(399, E.SA, U.SA, 'start', '2026-05-16T12:00:00Z')} ${applied(C.c1, 'correct_time', 399, '2026-05-14T12:00:00Z')} ${settle(D.M2a)}`, C.c1, 'submitted_window'),
      expect: 'pass',
    },
    {
      name: 'submitted_window: the instant being REMOVED counts (correct_time 05-14 -> 05-16, only 16-31 settled: the current 05-16 sits in 16-31)',
      check: revRefused(`${dmc(D.M2a, E.SA, P.M2a)} ${insSo(399, E.SA, U.SA, 'start', '2026-05-14T12:00:00Z')} ${applied(C.c1, 'correct_time', 399, '2026-05-16T12:00:00Z')} ${settle(D.M2a)}`, C.c1, 'submitted_window'),
      expect: 'pass',
    },
    {
      name: 'submitted_window: for add_end the TARGET\'s window counts too (Start 1 Jun 20:00Z sits in 16-31 May AND 1-15 Jun, the created End on 2 Jun only in 1-15 Jun; 16-31 May settled)',
      check: revRefused(`${dmc(D.M2a, E.SA, P.M2a)} ${insSo(380, E.SA, U.SA, 'start', '2026-06-01T20:00:00Z')} ${applied(C.c1, 'add_end', 380, '2026-06-02T10:00:00Z')}
        ${assert(`NOT EXISTS (SELECT 1 FROM public.sa_correction_windows(ARRAY[timestamptz '2026-06-02T10:00:00Z']) w WHERE w.start_date = date '2026-05-16')`, 'fixture: the created End must sit outside the 16-31 May window')}
        ${settle(D.M2a)}`, C.c1, 'submitted_window'),
      expect: 'pass',
    },
    {
      name: 'day_off_conflict on revert: un-trashing a day off onto a PHT day that has since got another live day off — refused, nothing written, correction still applied',
      check: `${applied(C.c1, 'trash', S.G)}
        ${applied(C.c2, 'mark_day_off', S.F)}
        ${revRefused('', C.c1, 'day_off_conflict')}
        ${assert(`${col(S.G, 'deleted_at')} IS NOT NULL AND ${ccol(C.c1, 'reverted_at')} IS NULL AND ${ccol(C.c1, 'reverted_by')} IS NULL AND ${ccol(C.c1, 'revert_reason')} IS NULL`, 'partial revert written')}`,
      expect: 'pass',
    },

    // ----- statuses, unknown ids, actors, null args -----
    ...['requested', 'rejected', 'cancelled'].map((st) => ({
      name: `not_applied: a correction that is ${st} cannot be reverted and is left untouched`,
      check: revRefused(corr(C.c1, 'trash', S.D, null, { status: st }), C.c1, 'not_applied', undefined, { statusAfter: st }),
      expect: 'pass',
    })),
    {
      name: 'not_applied: reverting the same correction twice — the second call is refused and changes nothing',
      check: `${applied(C.c1, 'add_end', S.A, '2026-05-06T09:00:00Z')} ${rrun('rv0', C.c1)} ${expectStatus('rv0', 'reverted')}
        ${revRefused('', C.c1, 'not_applied', undefined, { statusAfter: 'reverted' })}`,
      expect: 'pass',
    },
    {
      name: 'not_found: an unknown correction id',
      check: `${snap('before')} ${asService} INSERT INTO public.arm_results SELECT 'rv', public.revert_sa_soundoff_correction('${id(998)}', '${id(U.ADMIN)}', 'x', 'n'); ${asPostgres}
        ${expectStatus('rv', 'not_found')} ${unchanged('before', 'not_found wrote something')}`,
      expect: 'pass',
    },
    ...[
      ['an actor with no tier role (the SA login itself)', U.SA, 'forbidden'],
      ['a plain guard profile', U.PLAIN, 'forbidden'],
      ['an actor with no profile at all', GHOST, 'forbidden'],
      ['an SA\'s linked login without a tier role', U.SA_LINKED, 'forbidden'],
      ['an admin who is the SA (employees.user_id) — own record', U.ADMIN_SA, 'own_record', S.ADM],
      ['an admin whose login is LINKED to the SA record — own record', U.ADMIN_LINKED, 'own_record', S.D],
    ].map(([what, actor, status, target]) => ({
      name: `revert ${status}: ${what}`,
      check: revRefused(applied(C.c1, 'trash', target ?? S.D), C.c1, status, undefined, { actor }),
      expect: 'pass',
    })),
    {
      name: 'revert forbidden: an admin-tier actor whose profile is deactivated cannot revert; nothing is written',
      check: revRefused(`${applied(C.c1, 'trash', S.D)} UPDATE public.profiles SET status = 'inactive' WHERE id = '${id(U.ADMIN)}';`, C.c1, 'forbidden'),
      expect: 'pass',
    },
    ...[
      ['admin', U.ADMIN, S.D], ['super_admin', U.SUPER, S.D], ['department_manager', U.DEPT, S.D],
      ['an admin who is an SA, on ANOTHER SA record', U.ADMIN_SA, S.D], ['an admin linked to one SA record, on another', U.ADMIN_LINKED, S.X4],
    ].map(([what, actor, target]) => ({
      name: `revert actor allowed: ${what}`,
      check: `${applied(C.c1, 'trash', target)} ${rrun('rv', C.c1, { actor })} ${expectStatus('rv', 'reverted')}
        ${assert(`${ccol(C.c1, 'reverted_by')} = '${id(actor)}'`, 'reverted_by not the actor')}`,
      expect: 'pass',
    })),
    { name: 'revert: a NULL actor raises (actor and fingerprint are required)', check: `${applied(C.c1, 'trash', S.D)} ${rrun('rv', C.c1, { actor: null })}`, expectError: 'actor and fingerprint are required' },
    { name: 'revert: a NULL fingerprint raises (actor and fingerprint are required)', check: `${applied(C.c1, 'trash', S.D)} ${rrun('rv', C.c1, { fp: 'NULL' })}`, expectError: 'actor and fingerprint are required' },
    { name: 'revert: a NULL reason raises (revert reason is required)', check: `${applied(C.c1, 'trash', S.D)} ${rrun('rv', C.c1, { reason: null })}`, expectError: 'revert reason is required' },
    { name: 'revert: an empty reason raises (revert reason is required)', check: `${applied(C.c1, 'trash', S.D)} ${rrun('rv', C.c1, { reason: '' })}`, expectError: 'revert reason is required' },
    { name: 'revert: a blank reason raises (revert reason is required)', check: `${applied(C.c1, 'trash', S.D)} ${rrun('rv', C.c1, { reason: '   ' })}`, expectError: 'revert reason is required' },
    { name: 'revert: a reason of 501 characters raises (revert reason is required (1-500 chars))', check: `${applied(C.c1, 'trash', S.D)} ${rrun('rv', C.c1, { reason: 'x'.repeat(501) })}`, expectError: 'revert reason is required' },
    {
      name: 'revert: a reason of exactly 500 characters is stored',
      check: `${applied(C.c1, 'trash', S.D)} ${rrun('rv', C.c1, { reason: 'x'.repeat(500) })} ${expectStatus('rv', 'reverted')}
        ${assert(`char_length(${ccol(C.c1, 'revert_reason')}) = 500`, 'reason not stored whole')}`,
      expect: 'pass',
    },
    {
      name: 'revert: an argument error raises before anything is read — a bad reason on an unknown id still raises',
      check: `${asService} SELECT public.revert_sa_soundoff_correction('${id(998)}', '${id(U.ADMIN)}', 'x', '');`,
      expectError: 'revert reason is required',
    },
    // ----- tampered records (fix round 1): the row revert would write must be an owner-checked, locked row -----
    {
      name: 'rows_changed: created_soundoff_id points (by service_role) at ANOTHER SA\'s row -> refused naming that id, nothing written, the other SA\'s row untouched',
      check: revRefused(`${applied(C.c1, 'add_end', S.A, '2026-05-06T09:00:00Z')}
        UPDATE public.sa_soundoff_corrections SET created_soundoff_id = '${id(S.X1)}' WHERE id = '${id(C.c1)}';
        ${stash('x1', `(SELECT md5(s::text) FROM public.sa_soundoffs s WHERE s.id = '${id(S.X1)}')`)}`, C.c1, 'rows_changed')
        + `
        ${assert(`${res('rv')}->'ids' = jsonb_build_array('${id(S.X1)}'::uuid)`, 'rows_changed must name exactly the foreign row')}
        ${assert(`(SELECT md5(s::text) FROM public.sa_soundoffs s WHERE s.id = '${id(S.X1)}') = ${kv('x1')} AND ${col(S.X1, 'deleted_at')} IS NULL`, 'the other SA row was touched')}
        ${assert(`${colE(newId('a701'), 'deleted_at')} IS NULL`, 'the real created End must not have been deleted')}`,
      expect: 'pass',
    },
    {
      name: 'rows_changed: a before image (tampered by service_role) names ANOTHER SA\'s row -> refused naming that id; the other SA\'s row is never restored over',
      check: revRefused(`${applied(C.c1, 'correct_time', S.C, '2026-05-08T00:30:00Z')}
        UPDATE public.sa_soundoff_corrections SET before = jsonb_set(before, '{0,id}', to_jsonb('${id(S.X1)}'::text)) WHERE id = '${id(C.c1)}';
        ${stash('x1', `(SELECT md5(s::text) FROM public.sa_soundoffs s WHERE s.id = '${id(S.X1)}')`)}`, C.c1, 'rows_changed')
        + `
        ${assert(`${res('rv')}->'ids' = jsonb_build_array('${id(S.X1)}'::uuid)`, 'rows_changed must name exactly the foreign row')}
        ${assert(`(SELECT md5(s::text) FROM public.sa_soundoffs s WHERE s.id = '${id(S.X1)}') = ${kv('x1')}`, 'the other SA row was touched')}`,
      expect: 'pass',
    },
    // created_soundoff_id is tied to the KIND (Task 6 carry-over): it must be the after image's created row for add_*, NULL for every other kind.
    {
      name: 'rows_changed: a correct_time correction (created_soundoff_id forged to its OWN target) is refused naming the target — revert would otherwise soft-delete the row it just restored; nothing written',
      check: revRefused(`${applied(C.c1, 'correct_time', S.C, '2026-05-08T00:30:00Z')}
        UPDATE public.sa_soundoff_corrections SET created_soundoff_id = '${id(S.C)}' WHERE id = '${id(C.c1)}';`, C.c1, 'rows_changed')
        + `
        ${assert(`${res('rv')}->'ids' = jsonb_build_array('${id(S.C)}'::uuid)`, 'rows_changed must name exactly the forged id')}
        ${assert(`${col(S.C, 'deleted_at')} IS NULL AND ${col(S.C, 'submitted_at')} = timestamptz '2026-05-08T00:30:00Z'`, 'the corrected target must be untouched')}`,
      expect: 'pass',
    },
    ...[
      ['trash', S.D], ['mark_day_off', S.D],
    ].map(([kind, target]) => ({
      name: `rows_changed: a ${kind} correction with ANY created_soundoff_id (forged to a sibling row) is refused naming it; nothing written`,
      check: revRefused(`${applied(C.c1, kind, target)}
        UPDATE public.sa_soundoff_corrections SET created_soundoff_id = '${id(S.A)}' WHERE id = '${id(C.c1)}';`, C.c1, 'rows_changed')
        + `
        ${assert(`${res('rv')}->'ids' = jsonb_build_array('${id(S.A)}'::uuid)`, 'rows_changed must name exactly the forged id')}
        ${assert(`${col(S.A, 'deleted_at')} IS NULL`, 'the sibling row must be untouched')}`,
      expect: 'pass',
    })),
    {
      name: 'rows_changed: an add_end correction whose created_soundoff_id is forged to ANOTHER row of the same SA is refused naming that row (the created End is not deleted, the sibling is not deleted)',
      check: revRefused(`${applied(C.c1, 'add_end', S.A, '2026-05-06T09:00:00Z')}
        UPDATE public.sa_soundoff_corrections SET created_soundoff_id = '${id(S.D)}' WHERE id = '${id(C.c1)}';`, C.c1, 'rows_changed')
        + `
        ${assert(`${res('rv')}->'ids' = jsonb_build_array('${id(S.D)}'::uuid)`, 'rows_changed must name exactly the forged id')}
        ${assert(`${col(S.D, 'deleted_at')} IS NULL AND ${colE(newId('a701'), 'deleted_at')} IS NULL`, 'neither the sibling nor the created End may be deleted')}`,
      expect: 'pass',
    },
    {
      name: 'rows_changed: an add_end correction whose created_soundoff_id was cleared (NULL) is refused naming the created End the after image records — it must not "revert" without deleting it',
      check: revRefused(`${applied(C.c1, 'add_end', S.A, '2026-05-06T09:00:00Z')}
        UPDATE public.sa_soundoff_corrections SET created_soundoff_id = NULL WHERE id = '${id(C.c1)}';`, C.c1, 'rows_changed')
        + `
        ${assert(`${res('rv')}->'ids' = jsonb_build_array(${newId('a701')})`, 'rows_changed must name exactly the recorded created End')}
        ${assert(`${colE(newId('a701'), 'deleted_at')} IS NULL`, 'the created End must be untouched')}`,
      expect: 'pass',
    },
    {
      name: 'rows_changed names each id ONCE: the target is retyped (after-image mismatch) AND created_soundoff_id is forged to the same row -> ids is a one-element list',
      check: revRefused(`${applied(C.c1, 'correct_time', S.C, '2026-05-08T00:30:00Z')}
        UPDATE public.sa_soundoffs SET type = 'end' WHERE id = '${id(S.C)}';
        UPDATE public.sa_soundoff_corrections SET created_soundoff_id = '${id(S.C)}' WHERE id = '${id(C.c1)}';`, C.c1, 'rows_changed')
        + `
        ${assert(`${res('rv')}->'ids' = jsonb_build_array('${id(S.C)}'::uuid)`, 'rows_changed must name the row once, not twice')}`,
      expect: 'pass',
    },
    ...[
      ['the LATER correction has a NULL decided_at', (c2) => `UPDATE public.sa_soundoff_corrections SET decided_at = NULL WHERE id = '${id(c2)}';`],
      ['the reverted correction itself has a NULL decided_at', (c2, c1) => `UPDATE public.sa_soundoff_corrections SET decided_at = NULL WHERE id = '${id(c1)}';`],
    ].map(([what, nullIt]) => ({
      name: `later_correction fails CLOSED: ${what} -> the revert is refused, nothing written`,
      check: revRefused(`${applied(C.c1, 'add_end', S.A, '2026-05-06T09:00:00Z')}
        ${appliedOn(C.c2, 'correct_time', newId('a701'), '2026-05-06T09:30:00Z')}
        ${nullIt(C.c2, C.c1)}`, C.c1, 'later_correction'),
      expect: 'pass',
    })),
    // The constraint-name test: a unique_violation on ANY OTHER index must surface as the raw error, never as day_off_conflict.
    {
      name: 'apply: a unique violation on a constraint other than the one-day-off index re-raises the raw error (not day_off_conflict)',
      check: `${insSo(381, E.SA, U.SA, 'day_off', '2026-05-09T02:00:00Z', null, 'now()')}
        CREATE UNIQUE INDEX arm_extra_unique ON public.sa_soundoffs (sa_id, (timezone('Asia/Manila', submitted_at)::date)) WHERE status = 'day_off';
        ${corr(C.c1, 'mark_day_off', S.D)} ${run('r', C.c1)}`,
      expectError: 'arm_extra_unique',
    },
    {
      name: 'revert: a unique violation on a constraint other than the one-day-off index re-raises the raw error (not day_off_conflict)',
      check: `${applied(C.c1, 'mark_day_off', S.D)}
        ${insSo(390, E.SA, U.SA, 'start', '2026-05-09T03:00:00Z')}
        CREATE UNIQUE INDEX arm_extra_unique ON public.sa_soundoffs (sa_id, (timezone('Asia/Manila', submitted_at)::date)) WHERE type = 'start' AND deleted_at IS NULL AND shift = 'DS';
        ${rrun('rv', C.c1)}`,
      expectError: 'arm_extra_unique',
    },
    // The postcondition proves the grants / definer / search_path of all eight functions at apply time; each arm breaks one thing.
    ...[
      ['REVOKE of the revert function removed', payload.replace('REVOKE ALL ON FUNCTION public.revert_sa_soundoff_correction(uuid, uuid, text, text)  FROM PUBLIC, anon, authenticated;\n', ''), '', 'authenticated can EXECUTE public.revert_sa_soundoff_correction'],
      ['REVOKE of the revert function leaves PUBLIC in place', payload.replace('revert_sa_soundoff_correction(uuid, uuid, text, text)  FROM PUBLIC, anon, authenticated;', 'revert_sa_soundoff_correction(uuid, uuid, text, text)  FROM anon, authenticated;'), '', 'PUBLIC can EXECUTE public.revert_sa_soundoff_correction'],
      ['the revert function is SECURITY DEFINER', inFn('revert_sa_soundoff_correction', 'SECURITY INVOKER', 'SECURITY DEFINER', 'definer'), '', 'public.revert_sa_soundoff_correction(uuid, uuid, text, text) is SECURITY DEFINER'],
      ['a misspelled signature is in the checked list (the function does not exist)', payload.replace("'public.revert_sa_soundoff_correction(uuid, uuid, text, text)'];", "'public.revert_sa_soundoff_correctionx(uuid, uuid, text, text)'];"), '', 'public.revert_sa_soundoff_correctionx(uuid, uuid, text, text) does not exist'],
      ['anon is GRANTed EXECUTE on the revert function after the REVOKE', payload.replace('GRANT EXECUTE ON FUNCTION public.revert_sa_soundoff_correction(uuid, uuid, text, text) TO service_role;\n', 'GRANT EXECUTE ON FUNCTION public.revert_sa_soundoff_correction(uuid, uuid, text, text) TO service_role;\nGRANT EXECUTE ON FUNCTION public.revert_sa_soundoff_correction(uuid, uuid, text, text) TO anon;\n'), '', 'anon can EXECUTE public.revert_sa_soundoff_correction'],
      ['a helper loses its pinned search_path', payload.replace('LANGUAGE sql STABLE SECURITY INVOKER SET search_path = public, pg_temp', 'LANGUAGE sql STABLE SECURITY INVOKER'), '', 'public.sa_correction_windows(timestamptz[]) does not pin search_path'],
      ['the GRANT to service_role of the revert function is missing (database without a default function ACL)', payload.replace('GRANT EXECUTE ON FUNCTION public.revert_sa_soundoff_correction(uuid, uuid, text, text) TO service_role;\n', ''),
        'ALTER DEFAULT PRIVILEGES IN SCHEMA public REVOKE EXECUTE ON FUNCTIONS FROM anon, authenticated, service_role;', 'service_role cannot EXECUTE public.revert_sa_soundoff_correction'],
    ].map(([what, pl, setup, want]) => {
      if (pl === payload) throw new Error(`postcondition arm "${what}": the mutation did not change the payload`)
      return { name: `postcondition: ${what} -> the migration itself refuses`, setup, payload: pl, check: 'SELECT 1;', expectError: want }
    }),

    // ===== RACES =========================================================================================
    // OUTCOME arm (NOT a lock proof): apply vs apply on the same SA. Both also contend on the same sa_soundoffs rows.
    {
      name: 'RACE (OUTCOME arm, not a lock proof): two applies for the same SA in overlapping windows — the second sees the first and returns conflict',
      inject: `${corr(C.c1, 'add_end', S.A, '2026-05-06T09:00:00Z')} ${corr(C.c2, 'add_end', S.D, '2026-05-09T09:00:00Z')}
        ${stash('fp2', `public.arm_fp('${id(C.c2)}')`)}`,
      race: { s1: raceS1(applyCall(C.c1), true), s2: raceS2(applyCall(C.c2, kv('fp2'))) },
      check: `${outcome('s1', 'applied')} ${outcome('s2', 'conflict')}
        ${assert(`${ccol(C.c2, 'status')} = 'requested' AND ${ccol(C.c1, 'status')} = 'applied'`, 'race: c1 must be applied and c2 still requested')}
        ${assert(`(SELECT count(*) FROM public.sa_soundoffs WHERE created_by_correction_id IN ('${id(C.c1)}', '${id(C.c2)}')) = 1`, 'race: exactly one row may have been added')}`,
      expect: 'pass',
    },
    {
      name: 'RACE CONTROL (outcome arm): with the per-SA lock removed the second apply is blocked only by row locks, which the strict advisory wait refuses -> race did not happen',
      payload: noLock,
      inject: `${corr(C.c1, 'add_end', S.A, '2026-05-06T09:00:00Z')} ${corr(C.c2, 'add_end', S.D, '2026-05-09T09:00:00Z')}
        ${stash('fp2', `public.arm_fp('${id(C.c2)}')`)}`,
      race: { s1: raceS1(applyCall(C.c1), true), s2: raceS2(applyCall(C.c2, kv('fp2'))) },
      check: `${outcome('s1', 'applied')} ${outcome('s2', 'conflict')}`,
      ...CONTROL,
    },
    // LOCK NECESSITY vs Submit: Submit touches no sa_soundoffs row and apply takes no DMC row lock, so the
    // per-SA advisory lock is the ONLY thing s2 can block on.
    {
      name: 'LOCK NECESSITY vs Submit (apply held): submit_sa_payroll_dmc for the same SA blocks on the per-SA advisory lock until apply commits, then submits',
      inject: `${dmc(D.M1a, E.SA, P.M1a)} ${corr(C.c1, 'add_end', S.A, '2026-05-06T09:00:00Z')}`,
      race: { s1: raceS1(applyCall(C.c1), true), s2: raceS2(submitCall(D.M1a)) },
      check: `${outcome('s1', 'applied')} ${outcome('s2', 'submitted')}
        ${assert(`(SELECT submitted_at FROM public.sa_payroll_dmcs WHERE id = '${id(D.M1a)}') IS NOT NULL`, 'race: the DMC must be submitted')}
        ${assert(`${ccol(C.c1, 'status')} = 'applied'`, 'race: the correction must be applied')}`,
      expect: 'pass',
    },
    {
      name: 'LOCK NECESSITY CONTROL vs Submit: per-SA lock removed -> submit is never blocked -> race did not happen',
      payload: noLock,
      inject: `${dmc(D.M1a, E.SA, P.M1a)} ${corr(C.c1, 'add_end', S.A, '2026-05-06T09:00:00Z')}`,
      race: { s1: raceS1(applyCall(C.c1), true), s2: raceS2(submitCall(D.M1a)) },
      check: `${outcome('s1', 'applied')} ${outcome('s2', 'submitted')}`,
      ...CONTROL,
    },
    {
      name: 'LOCK NECESSITY vs Submit (Submit held): apply blocks until the submit commits and then REFUSES with submitted_window — a correction can never land in a window being submitted',
      inject: `${dmc(D.M1a, E.SA, P.M1a)} ${corr(C.c1, 'add_end', S.A, '2026-05-06T09:00:00Z')}`,
      race: { s1: raceS1(submitCall(D.M1a), true), s2: raceS2(applyCall(C.c1)) },
      check: `${outcome('s1', 'submitted')} ${outcome('s2', 'submitted_window')}
        ${assert(`${ccol(C.c1, 'status')} = 'requested'`, 'race: the correction must stay requested')}
        ${assert(`(SELECT count(*) FROM public.sa_soundoffs WHERE created_by_correction_id IS NOT NULL) = 0`, 'race: a row was added to a submitted window')}`,
      expect: 'pass',
    },
    {
      name: 'LOCK NECESSITY CONTROL (Submit held): apply without the per-SA lock is never blocked -> race did not happen',
      payload: noLock,
      inject: `${dmc(D.M1a, E.SA, P.M1a)} ${corr(C.c1, 'add_end', S.A, '2026-05-06T09:00:00Z')}`,
      race: { s1: raceS1(submitCall(D.M1a), true), s2: raceS2(applyCall(C.c1)) },
      check: `${outcome('s1', 'submitted')} ${outcome('s2', 'submitted_window')}`,
      ...CONTROL,
    },
    // LOCK NECESSITY on DISJOINT rows (second proof): the two windows' padded bounds overlap but the two ROW SETS are disjoint, so the
    // row sets and the correction rows differ — s2 can only block on the advisory lock.
    {
      name: 'LOCK NECESSITY, disjoint rows: C1 on a Start on 5 May (window 1-15 only) and C2 on 25 May (16-31 only) — s2 blocks on the per-SA advisory lock alone, then both apply',
      inject: `${corr(C.c1, 'add_end', S.J, '2026-05-05T09:00:00Z')} ${corr(C.c2, 'add_end', S.K, '2026-05-25T09:00:00Z')}
        ${assert(`NOT EXISTS (SELECT 1 FROM public.sa_correction_windows(ARRAY[timestamptz '2026-05-05T00:00:00Z', timestamptz '2026-05-05T09:00:00Z']) w1
            JOIN public.sa_correction_windows(ARRAY[timestamptz '2026-05-25T00:00:00Z', timestamptz '2026-05-25T09:00:00Z']) w2 USING (start_date))`, 'fixture: the two corrections must touch disjoint windows')}`,
      race: { s1: raceS1(applyCall(C.c1), true), s2: raceS2(applyCall(C.c2)) },
      check: `${outcome('s1', 'applied')} ${outcome('s2', 'applied')}
        ${assert(`${ccol(C.c1, 'status')} = 'applied' AND ${ccol(C.c2, 'status')} = 'applied'`, 'race: both corrections must be applied')}`,
      expect: 'pass',
    },
    {
      name: 'LOCK NECESSITY CONTROL, disjoint rows: per-SA lock removed -> s2 is never blocked -> race did not happen',
      payload: noLock,
      inject: `${corr(C.c1, 'add_end', S.J, '2026-05-05T09:00:00Z')} ${corr(C.c2, 'add_end', S.K, '2026-05-25T09:00:00Z')}`,
      race: { s1: raceS1(applyCall(C.c1), true), s2: raceS2(applyCall(C.c2)) },
      check: `${outcome('s1', 'applied')} ${outcome('s2', 'applied')}`,
      ...CONTROL,
    },
    // ROW LOCK: an ORDINARY writer (no advisory lock) must wait for apply's row locks on the SA's rows in the window.
    {
      name: 'ROW LOCK: an ordinary update of a sibling sound-off in the window blocks on apply\'s row locks until it commits',
      inject: `${corr(C.c1, 'add_end', S.A, '2026-05-06T09:00:00Z')}`,
      race: {
        s1: raceS1(applyCall(C.c1), false),
        s2: ordinaryEdit,
      },
      check: `${outcome('s1', 'applied')} ${outcome('s2', 'edited')}
        ${assert(`${col(S.D, 'updated_at')} IS NOT NULL`, 'race: the ordinary edit must have landed after apply')}`,
      expect: 'pass',
    },
    {
      name: 'ROW LOCK CONTROL: without FOR UPDATE on the SA rows the ordinary writer is never blocked -> race did not happen',
      payload: noRowLock,
      inject: `${corr(C.c1, 'add_end', S.A, '2026-05-06T09:00:00Z')}`,
      race: {
        s1: raceS1(applyCall(C.c1), false),
        s2: ordinaryEdit,
      },
      check: `${outcome('s1', 'applied')} ${outcome('s2', 'edited')}`,
      ...CONTROL,
    },
    // LOCK ORDER: option_list (shared) is taken BEFORE any sa_soundoffs row lock. option_list_rename holds it
    // EXCLUSIVELY and then updates sa_soundoffs rows; if apply held row locks while waiting for the shared lock,
    // the two would deadlock. s1 plays the rename: exclusive lock, wait for apply to block, update a row.
    {
      name: 'OPTION LIST LOCK ORDER: apply waits for a running option_list rename BEFORE taking any row lock, so the rename can update the SA rows without a deadlock',
      inject: `${corr(C.c1, 'add_end', S.A, '2026-05-06T09:00:00Z')}`,
      race: {
        s1: `BEGIN; SELECT pg_advisory_xact_lock(hashtext('option_list')); ${waitForS2(true)}
          UPDATE public.sa_soundoffs SET cities = ARRAY['Manila'] WHERE id = '${id(S.A)}';
          INSERT INTO public.race_results VALUES ('s1', 'renamed'); COMMIT;`,
        s2: raceS2(applyCall(C.c1)),
      },
      check: `${outcome('s1', 'renamed')} ${outcome('s2', 'applied')}
        ${assert(`${col(S.A, 'cities')} = ARRAY['Manila']`, 'race: the rename update must have landed')}`,
      expect: 'pass',
    },
    // OUTCOME arm: the correction is deleted while apply waits for the locks -> not_found, not a NULL-field mess.
    {
      name: 'RACE (OUTCOME arm, not a lock proof): the correction is deleted by another session while apply waits for its row lock -> not_found',
      inject: `${corr(C.c1, 'add_end', S.A, '2026-05-06T09:00:00Z')} ${stash('fp1', `public.arm_fp('${id(C.c1)}')`)}`,
      race: {
        s1: `BEGIN; ${asService} DELETE FROM public.sa_soundoff_corrections WHERE id = '${id(C.c1)}'; INSERT INTO public.race_results VALUES ('s1', 'deleted'); ${waitForS2(false)} COMMIT;`,
        s2: raceS2(applyCall(C.c1, kv('fp1')), `DO $g$ DECLARE i int; BEGIN FOR i IN 1..100 LOOP IF EXISTS (SELECT 1 FROM public.sa_soundoff_corrections WHERE id = '${id(C.c1)}' AND xmax::text <> '0') THEN RETURN; END IF; PERFORM pg_sleep(0.1); END LOOP; RAISE EXCEPTION 'race setup: s1 never deleted the correction'; END $g$;`),
      },
      check: `${outcome('s1', 'deleted')} ${outcome('s2', 'not_found')}
        ${assert(`NOT EXISTS (SELECT 1 FROM public.sa_soundoffs WHERE created_by_correction_id IS NOT NULL)`, 'race: a row was added for a deleted correction')}`,
      expect: 'pass',
    },
    // TARGET ROW LOCK: the target sits in August, where no payroll period (so no SA window) exists: the window row
    // locks cover nothing and only the target named by id inside the same id-ordered lock set keeps an ordinary writer out of the snapshot check.
    ...[
      ['TARGET ROW LOCK: a target in a period with NO SA window is still row-locked: an ordinary update of it blocks until apply commits', payload, { expect: 'pass' }],
      ['TARGET ROW LOCK CONTROL: without the target FOR UPDATE the ordinary writer is never blocked -> race did not happen', noTargetLock, CONTROL],
    ].map(([name, pl, o]) => ({
      name,
      payload: pl,
      inject: `${insSo(380, E.SA, U.SA, 'start', '2026-08-10T00:00:00Z')} ${corr(C.c1, 'add_end', 380, '2026-08-10T09:00:00Z')}
        ${assert(`NOT EXISTS (SELECT 1 FROM public.sa_correction_windows(ARRAY[timestamptz '2026-08-10T00:00:00Z']))`, 'fixture: the target must sit outside every SA window')}`,
      race: {
        s1: raceS1(applyCall(C.c1), false),
        s2: `${s2Gate} ${asService} UPDATE public.sa_soundoffs SET updated_at = now() WHERE id = '${id(380)}'; INSERT INTO public.race_results VALUES ('s2', 'edited');`,
      },
      check: `${outcome('s1', 'applied')} ${outcome('s2', 'edited')}`,
      ...o,
    })),
    // RE-CHECKS UNDER THE LOCKS (outcome arms: the status is what the guard decides, the detail pins which guard).
    {
      name: 'RACE (OUTCOME arm, not a lock proof): the target moves to another SA while apply waits for the window row locks -> conflict / target_missing (not a fingerprint conflict)',
      inject: `${corr(C.c1, 'trash', S.D)} ${stash('fp1', `public.arm_fp('${id(C.c1)}')`)}`,
      race: {
        s1: `BEGIN; ${asService} UPDATE public.sa_soundoffs SET sa_id = '${id(E.OTHER)}' WHERE id = '${id(S.D)}'; INSERT INTO public.race_results VALUES ('s1', 'moved'); ${waitForS2(false)} COMMIT;`,
        s2: raceS2(applyDetailCall(C.c1, kv('fp1')), rowTouchedGate('sa_soundoffs', id(S.D))),
      },
      check: `${outcome('s1', 'moved')}
        ${outcome('s2', 'conflict/target_missing')}
        ${assert(`${ccol(C.c1, 'status')} = 'requested'`, 'race: the correction must stay requested')}
        ${assert(`${col(S.D, 'deleted_at')} IS NULL`, 'race: the moved target must not have been trashed')}`,
      expect: 'pass',
    },
    {
      name: 'RACE (OUTCOME arm, not a lock proof): the correction AND its target move to another SA while apply waits for the correction row -> the per-SA lock key was stale -> conflict / target_missing',
      inject: `${corr(C.c1, 'trash', S.D)} ${stash('fp1', `public.arm_fp('${id(C.c1)}')`)}`,
      race: {
        s1: `BEGIN; ${asService} UPDATE public.sa_soundoffs SET sa_id = '${id(E.OTHER)}' WHERE id = '${id(S.D)}';
          UPDATE public.sa_soundoff_corrections SET sa_id = '${id(E.OTHER)}' WHERE id = '${id(C.c1)}';
          INSERT INTO public.race_results VALUES ('s1', 'moved'); ${waitForS2(false)} COMMIT;`,
        s2: raceS2(applyDetailCall(C.c1, kv('fp1')), rowTouchedGate('sa_soundoff_corrections', id(C.c1))),
      },
      check: `${outcome('s1', 'moved')}
        ${outcome('s2', 'conflict/target_missing')}
        ${assert(`${ccol(C.c1, 'status')} = 'requested'`, 'race: the correction must stay requested')}`,
      expect: 'pass',
    },
    {
      name: 'RACE (OUTCOME arm, not a lock proof): two concurrent applies of the SAME correction -> one applied, the other not_requested (the status re-check sits under the lock)',
      inject: `${corr(C.c1, 'add_end', S.A, '2026-05-06T09:00:00Z')}`,
      race: { s1: raceS1(applyCall(C.c1), true), s2: raceS2(applyCall(C.c1)) },
      check: `${outcome('s1', 'applied')} ${outcome('s2', 'not_requested')}
        ${assert(`(SELECT count(*) FROM public.sa_soundoffs WHERE created_by_correction_id = '${id(C.c1)}') = 1`, 'race: exactly one row may have been added')}`,
      expect: 'pass',
    },

    // ===== REVERT RACES =====================================================================================
// OUTCOME arm (NOT a lock proof): two concurrent reverts of ONE correction. Both lock the same correction row, so this
    // serializes with or without the advisory lock; it proves the outcome only and carries no lock-removal control.
    {
      name: 'RACE (OUTCOME arm, not a lock proof): two concurrent reverts of one correction -> exactly one reverted, the other not_applied',
      inject: `${applied(C.c1, 'add_end', S.A, '2026-05-06T09:00:00Z')} ${stash('rfp', `public.arm_rfp('${id(C.c1)}')`)}`,
      race: { s1: raceS1(revertCall(C.c1, kv('rfp')), false), s2: raceS2(revertCall(C.c1, kv('rfp'))) },
      check: `${outcome('s1', 'reverted')} ${outcome('s2', 'not_applied')}
        ${assert(`${ccol(C.c1, 'status')} = 'reverted'`, 'race: the correction must be reverted')}
        ${assert(`(SELECT count(*) FROM public.sa_soundoffs WHERE created_by_correction_id = '${id(C.c1)}' AND deleted_at IS NOT NULL) = 1`, 'race: the created End must be soft-deleted exactly once')}`,
      expect: 'pass',
    },
    // LOCK NECESSITY, revert vs Submit: Submit touches no sa_soundoffs row and revert takes no DMC row lock, so the per-SA
    // advisory lock is the ONLY thing s2 can block on.
    {
      name: 'LOCK NECESSITY, revert vs Submit (revert held): submit_sa_payroll_dmc for the same SA blocks on the per-SA advisory lock until the revert commits, then submits',
      inject: `${dmc(D.M1a, E.SA, P.M1a)} ${applied(C.c1, 'add_end', S.A, '2026-05-06T09:00:00Z')} ${stash('rfp', `public.arm_rfp('${id(C.c1)}')`)}`,
      race: { s1: raceS1(revertCall(C.c1, kv('rfp')), true), s2: raceS2(submitCall(D.M1a), afterRevertLocks(C.c1)) },
      check: `${outcome('s1', 'reverted')} ${outcome('s2', 'submitted')}
        ${assert(`(SELECT submitted_at FROM public.sa_payroll_dmcs WHERE id = '${id(D.M1a)}') IS NOT NULL`, 'race: the DMC must be submitted')}
        ${assert(`${ccol(C.c1, 'status')} = 'reverted'`, 'race: the correction must be reverted')}`,
      expect: 'pass',
    },
    {
      name: 'LOCK NECESSITY CONTROL, revert vs Submit: per-SA lock removed from revert -> submit is never blocked -> race did not happen',
      payload: noLockRevert,
      inject: `${dmc(D.M1a, E.SA, P.M1a)} ${applied(C.c1, 'add_end', S.A, '2026-05-06T09:00:00Z')} ${stash('rfp', `public.arm_rfp('${id(C.c1)}')`)}`,
      race: { s1: raceS1(revertCall(C.c1, kv('rfp')), true), s2: raceS2(submitCall(D.M1a), afterRevertLocks(C.c1)) },
      check: `${outcome('s1', 'reverted')} ${outcome('s2', 'submitted')}`,
      ...CONTROL,
    },
    {
      name: 'LOCK NECESSITY, revert vs Submit (Submit held): revert blocks until the submit commits and then REFUSES with submitted_window — a revert can never land in a window being submitted',
      inject: `${dmc(D.M1a, E.SA, P.M1a)} ${applied(C.c1, 'add_end', S.A, '2026-05-06T09:00:00Z')} ${stash('rfp', `public.arm_rfp('${id(C.c1)}')`)}`,
      race: { s1: raceS1(submitCall(D.M1a), true), s2: raceS2(revertCall(C.c1, kv('rfp'))) },
      check: `${outcome('s1', 'submitted')} ${outcome('s2', 'submitted_window')}
        ${assert(`${ccol(C.c1, 'status')} = 'applied'`, 'race: the correction must stay applied')}
        ${assert(`(SELECT count(*) FROM public.sa_soundoffs WHERE created_by_correction_id = '${id(C.c1)}' AND deleted_at IS NULL) = 1`, 'race: the created End must still be live')}`,
      expect: 'pass',
    },
    {
      name: 'LOCK NECESSITY CONTROL (Submit held): revert without the per-SA lock is never blocked -> race did not happen',
      payload: noLockRevert,
      inject: `${dmc(D.M1a, E.SA, P.M1a)} ${applied(C.c1, 'add_end', S.A, '2026-05-06T09:00:00Z')} ${stash('rfp', `public.arm_rfp('${id(C.c1)}')`)}`,
      race: { s1: raceS1(submitCall(D.M1a), true), s2: raceS2(revertCall(C.c1, kv('rfp'))) },
      check: `${outcome('s1', 'submitted')} ${outcome('s2', 'submitted_window')}`,
      ...CONTROL,
    },
    // LOCK NECESSITY, disjoint corrections: different correction rows, disjoint sound-off row sets (the padded bounds of the two
    // windows overlap, the ROW SETS do not) -> s2 can only block on the advisory lock.
    ...[
      ['LOCK NECESSITY, disjoint corrections: revert of C1 (window 1-15, row on 5 May) vs revert of C2 (window 16-31, row on 25 May) — s2 blocks on the per-SA advisory lock alone, then both revert', payload, { expect: 'pass' }],
      ['LOCK NECESSITY CONTROL, disjoint corrections: per-SA lock removed from revert -> s2 is never blocked -> race did not happen', noLockRevert, CONTROL],
    ].map(([name, pl, o]) => ({
      name,
      payload: pl,
      inject: `${applied(C.c1, 'add_end', S.J, '2026-05-05T09:00:00Z')} ${applied(C.c2, 'add_end', S.K, '2026-05-25T09:00:00Z')}
        ${stash('rfp1', `public.arm_rfp('${id(C.c1)}')`)} ${stash('rfp2', `public.arm_rfp('${id(C.c2)}')`)}
        ${assert(`NOT EXISTS (SELECT 1 FROM public.sa_correction_windows(ARRAY[timestamptz '2026-05-05T00:00:00Z', timestamptz '2026-05-05T09:00:00Z']) w1
            JOIN public.sa_correction_windows(ARRAY[timestamptz '2026-05-25T00:00:00Z', timestamptz '2026-05-25T09:00:00Z']) w2 USING (start_date))`, 'fixture: the two corrections must touch disjoint windows')}`,
      race: { s1: raceS1(revertCall(C.c1, kv('rfp1')), true), s2: raceS2(revertCall(C.c2, kv('rfp2')), afterRevertLocks(C.c1)) },
      check: `${outcome('s1', 'reverted')} ${outcome('s2', 'reverted')}
        ${assert(`${ccol(C.c1, 'status')} = 'reverted' AND ${ccol(C.c2, 'status')} = 'reverted'`, 'race: both corrections must be reverted')}`,
      ...o,
    })),
    // ROW LOCKS of revert: an ORDINARY writer (no advisory lock) must wait for revert's row locks.
    ...[
      ['ROW LOCK (revert): an ordinary update of a sibling sound-off in the window blocks on revert\'s row locks until it commits', payload, { expect: 'pass' }],
      ['ROW LOCK CONTROL (revert): without FOR UPDATE the ordinary writer is never blocked -> race did not happen', noRowLockRevert, CONTROL],
    ].map(([name, pl, o]) => ({
      name,
      payload: pl,
      inject: `${applied(C.c1, 'add_end', S.A, '2026-05-06T09:00:00Z')} ${stash('rfp', `public.arm_rfp('${id(C.c1)}')`)}`,
      race: { s1: raceS1(revertCall(C.c1, kv('rfp')), false), s2: ordinaryEdit },
      check: `${outcome('s1', 'reverted')} ${outcome('s2', 'edited')}
        ${assert(`${col(S.D, 'updated_at')} IS NOT NULL`, 'race: the ordinary edit must have landed after the revert')}`,
      ...o,
    })),
    // The target and the created row sit in August where no SA window exists: only the id-named parts of the lock set
    // can lock them, and they are locked INSIDE the id-ordered set (not by a separate later statement).
    ...[
      ['REVERT TARGET ROW LOCK: the target of an add_end in a period with NO SA window is row-locked: an ordinary update of it blocks until the revert commits', payload, { expect: 'pass' }],
      ['REVERT TARGET ROW LOCK CONTROL: without the target in the lock set the ordinary writer is never blocked -> race did not happen', noTargetLockRevert, CONTROL],
    ].map(([name, pl, o]) => ({
      name,
      payload: pl,
      inject: `${augustAddEndApplied}`,
      race: {
        s1: raceS1(revertCall(C.c1, kv('rfp')), false),
        s2: `${s2Gate} ${asService} UPDATE public.sa_soundoffs SET updated_at = now() WHERE id = '${id(380)}'; INSERT INTO public.race_results VALUES ('s2', 'edited');`,
      },
      check: `${outcome('s1', 'reverted')} ${outcome('s2', 'edited')}`,
      ...o,
    })),
    // The CREATED row is written by the revert itself (the soft delete), so a plain "writer blocks" arm cannot tell whether the lock set named it:
    // the write locks it anyway. What the lock set buys is that the rows_changed CHECK reads the row only after any concurrent writer is done. So the
    // writer is s1: it holds an uncommitted retype of the created End; revert (s2) must wait for it BEFORE checking, and then refuse with rows_changed.
    // Without the image rows in the lock set the check sees the old committed End, passes, and the later soft delete lands on the retyped row.
    ...[
      ['REVERT CREATED-ROW LOCK (outcome): a concurrent uncommitted retype of the created End is waited for BEFORE the rows_changed check -> rows_changed, End not deleted', payload, { expect: 'pass' }],
      ['REVERT CREATED-ROW LOCK CONTROL: without the image rows in the lock set the check runs on the stale End and revert wrongly succeeds -> the outcome assertion fails', noImageLockRevert, { expectError: 'race: s2 must be rows_changed', alsoExpect: 'race: ' }],
    ].map(([name, pl, o]) => ({
      name,
      payload: pl,
      inject: `${augustAddEndApplied}`,
      race: {
        s1: `BEGIN; ${asService} UPDATE public.sa_soundoffs SET type = 'start' WHERE id = ${newId('a701')}; INSERT INTO public.race_results VALUES ('s1', 'retyped'); ${waitForS2(false)} COMMIT;`,
        s2: raceS2(revertCall(C.c1, kv('rfp')), rowTouchedGateSql('sa_soundoffs', newId('a701'))),
      },
      check: `${outcome('s1', 'retyped')} ${outcome('s2', 'rows_changed')}
        ${assert(`${colE(newId('a701'), 'deleted_at')} IS NULL AND ${colE(newId('a701'), 'type')} = 'start' AND ${ccol(C.c1, 'status')} = 'applied'`, 'race: the retyped End must not have been deleted and the correction must stay applied')}`,
      ...o,
    })),
    // PROPERTY arm (no removal control is possible: a lock that is not taken cannot be seen failing). Pins the option_list omission:
    // revert only UPDATEs existing rows, so it must complete while another session holds option_list EXCLUSIVE (as option_list_rename does).
    {
      name: 'PROPERTY (no removal control): revert completes while another session holds the option_list lock EXCLUSIVE — it never waits on option_list',
      inject: `${applied(C.c1, 'add_end', S.A, '2026-05-06T09:00:00Z')} ${stash('rfp', `public.arm_rfp('${id(C.c1)}')`)}`,
      race: {
        s1: `BEGIN; SELECT pg_advisory_xact_lock(hashtext('option_list')); RESET ROLE;
          DO $w$ DECLARE i int; BEGIN FOR i IN 1..100 LOOP
            IF EXISTS (SELECT 1 FROM public.race_results WHERE session = 's2') THEN RETURN; END IF;
            PERFORM pg_sleep(0.1);
          END LOOP; RAISE EXCEPTION 'revert did not complete while option_list was held exclusively'; END $w$;
          INSERT INTO public.race_results VALUES ('s1', 'held'); COMMIT;`,
        s2: raceS2(revertCall(C.c1, kv('rfp'))),
      },
      check: `${outcome('s1', 'held')} ${outcome('s2', 'reverted')}
        ${assert(`${ccol(C.c1, 'status')} = 'reverted'`, 'race: the correction must be reverted')}`,
      expect: 'pass',
    },
    // RE-CHECKS UNDER THE LOCKS (outcome arms; the detail pins which guard fired).
    {
      name: 'RACE (OUTCOME arm, not a lock proof): the correction is deleted by another session while revert waits for its row lock -> not_found',
      inject: `${applied(C.c1, 'add_end', S.A, '2026-05-06T09:00:00Z')} ${stash('rfp', `public.arm_rfp('${id(C.c1)}')`)}`,
      race: {
        s1: `BEGIN; ${asService} DELETE FROM public.sa_soundoff_corrections WHERE id = '${id(C.c1)}'; INSERT INTO public.race_results VALUES ('s1', 'deleted'); ${waitForS2(false)} COMMIT;`,
        s2: raceS2(revertCall(C.c1, kv('rfp')), rowTouchedGate('sa_soundoff_corrections', id(C.c1))),
      },
      check: `${outcome('s1', 'deleted')} ${outcome('s2', 'not_found')}
        ${assert(`NOT EXISTS (SELECT 1 FROM public.sa_soundoffs WHERE deleted_at IS NOT NULL AND updated_at IS NOT NULL)`, 'race: a row was soft-deleted for a deleted correction')}`,
      expect: 'pass',
    },
    {
      name: 'RACE (OUTCOME arm, not a lock proof): the correction moves to another SA while revert waits for its row lock -> the per-SA lock key was stale -> conflict / correction moved',
      inject: `${applied(C.c1, 'add_end', S.A, '2026-05-06T09:00:00Z')} ${stash('rfp', `public.arm_rfp('${id(C.c1)}')`)}`,
      race: {
        s1: `BEGIN; ${asService} UPDATE public.sa_soundoff_corrections SET sa_id = '${id(E.OTHER)}' WHERE id = '${id(C.c1)}'; INSERT INTO public.race_results VALUES ('s1', 'moved'); ${waitForS2(false)} COMMIT;`,
        s2: raceS2(revertDetailCall(C.c1, kv('rfp')), rowTouchedGate('sa_soundoff_corrections', id(C.c1))),
      },
      check: `${outcome('s1', 'moved')}
        ${outcome('s2', 'conflict/correction moved')}
        ${assert(`${ccol(C.c1, 'status')} = 'applied'`, 'race: the correction must stay applied')}
        ${assert(`(SELECT count(*) FROM public.sa_soundoffs WHERE created_by_correction_id = '${id(C.c1)}' AND deleted_at IS NULL) = 1`, 'race: the created End must still be live')}`,
      expect: 'pass',
    },

    // ===== TASK 6: lock ORDER (ORDER BY s.id) for apply and revert, and the ordinary-writer-first story =====
    // Brief table rows already proven above (not repeated): apply vs Submit both directions + controls; disjoint windows + control;
    // ordinary writer blocked BY apply (ROW LOCK + control); option_list rename order (OPTION LIST LOCK ORDER); apply vs apply / same correction
    // (outcome arms); apply vs an ordinary INSERT that committed first (conflict, 'sound-offs changed' arms at the day_off insert);
    // revert races + controls; revert never waits on option_list (PROPERTY arm).
    // ORDINARY WRITER FIRST: a plain session (no per-SA lock) holds the target row; apply blocks on its row lock, and once the writer
    // commits apply must see the change (the fingerprint, taken before it) and refuse. The owner's stale-data story: ordinary writers are
    // not serialized, the fingerprint catches them. The detail pins which guard fired.
    ...[
      ['ORDINARY WRITER FIRST: an ordinary retype of the target holds its row; apply blocks on the row lock, then returns conflict / sound-offs changed and writes nothing', payload, { expect: 'pass' }],
      ['ORDINARY WRITER FIRST CONTROL: without FOR UPDATE on the SA rows apply is never blocked by the ordinary writer -> race did not happen', noRowLock, CONTROL],
    ].map(([name, pl, o]) => ({
      name,
      payload: pl,
      inject: `${corr(C.c1, 'add_end', S.A, '2026-05-06T09:00:00Z')} ${stash('fp1', `public.arm_fp('${id(C.c1)}')`)}`,
      race: {
        s1: `BEGIN; ${asService} UPDATE public.sa_soundoffs SET type = 'end' WHERE id = '${id(S.A)}'; INSERT INTO public.race_results VALUES ('s1', 'retyped'); ${waitForS2(false)} COMMIT;`,
        s2: raceS2(applyDetailCall(C.c1, kv('fp1')), rowTouchedGate('sa_soundoffs', id(S.A))),
      },
      check: `${outcome('s1', 'retyped')} ${outcome('s2', 'conflict/sound-offs changed')}
        ${assert(`${ccol(C.c1, 'status')} = 'requested'`, 'race: the correction must stay requested')}
        ${assert(`${col(S.A, 'type')} = 'end' AND (SELECT count(*) FROM public.sa_soundoffs WHERE created_by_correction_id IS NOT NULL) = 0`, 'race: the ordinary edit must stand and nothing may be created')}`,
      ...o,
    })),
    // CONTROL for OPTION LIST LOCK ORDER: without the shared option_list lock apply takes its row locks first, then its INSERT's statement trigger
    // waits for the lock s1 (the rename) holds EXCLUSIVELY, while s1 wants the row apply holds: a deadlock. s2 waited first, so Postgres aborts s2.
    {
      name: 'OPTION LIST LOCK ORDER CONTROL: apply without the shared option_list lock deadlocks against the rename (deadlock detected)',
      payload: noOptionLock,
      inject: `${corr(C.c1, 'add_end', S.A, '2026-05-06T09:00:00Z')}`,
      race: {
        s1: `BEGIN; SELECT pg_advisory_xact_lock(hashtext('option_list')); ${waitForS2(true)}
          UPDATE public.sa_soundoffs SET cities = ARRAY['Manila'] WHERE id = '${id(S.A)}';
          INSERT INTO public.race_results VALUES ('s1', 'renamed'); COMMIT;`,
        s2: raceS2(applyCall(C.c1)),
      },
      check: `${outcome('s1', 'renamed')} ${outcome('s2', 'applied')}`,
      expectError: 'deadlock detected',
      alsoExpect: 'race: ',
    },
    // ROW LOCK ORDER, apply: see the ORD block above the arms.
    ...[
      ['ROW LOCK ORDER (apply): rows are locked in ascending id order — with s1 holding the HIGHEST id, a NOWAIT probe of the LOWEST id fails because apply already holds it', payload, { expect: 'pass' }],
      ['ROW LOCK ORDER CONTROL (apply): ORDER BY s.id removed -> apply blocks on the highest id first, the probe of the lowest id succeeds -> the arm reds', noOrderBy, ORDER_CONTROL],
    ].map(([name, pl, o]) => ({
      name,
      payload: pl,
      inject: `${ordRows}
        ${ordFixtureAssert}
        ${corr(C.c1, 'add_end', ORD.M, '2026-05-03T09:00:00Z')}`,
      race: { s1: ordS1, s2: raceS2(applyCall(C.c1)) },
      check: `${outcome('s1', 'probe_blocked')} ${outcome('s2', 'applied')}`,
      ...o,
    })),
    ...[
      ['ROW LOCK ORDER (revert): rows are locked in ascending id order — with s1 holding the HIGHEST id, a NOWAIT probe of the LOWEST id fails because revert already holds it', payload, { expect: 'pass' }],
      ['ROW LOCK ORDER CONTROL (revert): ORDER BY s.id removed -> revert blocks on the highest id first, the probe of the lowest id succeeds -> the arm reds', noOrderByRevert, ORDER_CONTROL],
    ].map(([name, pl, o]) => ({
      name,
      payload: pl,
      inject: `${ordRows}
        ${ordFixtureAssert}
        ${applied(C.c1, 'add_end', ORD.M, '2026-05-03T09:00:00Z')} ${stash('rfp', `public.arm_rfp('${id(C.c1)}')`)}
        ${assert(`(SELECT array_agg(id ORDER BY ctid) FROM public.sa_soundoffs WHERE sa_id = '${id(E.ORD)}' AND id IN ('${id(ORD.H)}', '${id(ORD.M)}', '${id(ORD.L)}')) = ARRAY['${id(ORD.H)}', '${id(ORD.M)}', '${id(ORD.L)}']::uuid[]`, 'fixture: apply must not have moved the SA rows in the heap')}`,
      race: { s1: ordS1, s2: raceS2(revertCall(C.c1, kv('rfp'))) },
      check: `${outcome('s1', 'probe_blocked')} ${outcome('s2', 'reverted')}`,
      ...o,
    })),
  ],
}
