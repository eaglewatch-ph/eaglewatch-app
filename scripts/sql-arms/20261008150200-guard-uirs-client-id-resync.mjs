// replay-ok: Disposable SQL test fixture with synthetic rows, not a migration generator.
// Arms for the guard_uirs.client_id resync. Spec: docs/superpowers/specs/2026-10-08-head-sa-design.md (UIR scope rides on client_id)
//
// The fixture is the PRE-migration world. Two OLD bodies are SLICED, byte for byte, out of the migrations that define
// them (so a moved/renamed anchor fails loudly instead of the fixture drifting):
//   guard_uirs_set_client_id() + trg_guard_uirs_client_id .. 20260906090000_guard_uirs_client_id.sql
//   control_narrative_rev() + trg_narrative_rev (guard_uirs) .. 20260925120000_narrative_rev_and_text_history.sql
// guard_uirs has no updated_at; the "untouched" proofs use xmin (a rewritten row gets a new xmin) and narrative_rev.
// The detachment policies the guard arms judge are the REAL ones, not stand-ins (all SLICED, see below):
//   sa_supervised_client_ids() + sa_head_client_ids() + sa_client_heads .. 20261008150000_sa_client_heads.sql
//   is_active_user() ................ 20260604140001_rls_p0_is_active_user_and_rpc_guards.sql
//   "detachments: sa_update" ........ created by 20260514003001, ALTERed (final text) by 20260604145000
// stores has its REAL RLS (002_master_lists: authenticated read, admin write only) so the race arms prove that a guard's
// FOR SHARE lock needs the SECURITY DEFINER derivation (under RLS an invoker FOR SHARE silently locks nothing).
// RLS: guard_uirs has RLS ON and NO update policy for `authenticated`, which models an admin whose RLS cannot update
// every UIR row: the parent move must still succeed AND the UIRs must follow (SECURITY DEFINER trigger).
import fs from 'node:fs'

const id = (n) => `00000000-0000-0000-0000-${String(n).padStart(12, '0')}`
const I = {
  A: id(1), B: id(2), C: id(3),                       // clients
  D1: id(11), D2: id(12), D3: id(13), DB: id(18), D9: id(19),     // detachments (DB is client B's)
  S1: id(21), S2: id(22), S3: id(23), S4: id(24),     // stores (S4: client NULL, hangs off D1 via stores.detachment_id)
  ADMIN: id(91), SA2: id(92), SA_ONE: id(93), SA_HEAD: id(94),   // users: admin; SA reaching clients A+B; SA reaching A only; SA head of A + supervising in B
  E_SA2: id(192), E_ONE: id(193), E_HEAD: id(194),     // their employee rows
  U_DET: id(31), U_STORE: id(32), U_BOTH: id(33), U_FALL: id(34), U_CTRL: id(35), U_RACE: id(36), U_SO: id(37), U_SO2: id(38), U_NEW: id(39),
  GUARD: id(95),                                      // a plain guard: files UIRs, may not update stores/detachments
}
const asAuth = `RESET ROLE; SET ROLE authenticated; SELECT set_config('request.jwt.claims', '', false);`
// A real PostgREST session: the JWT carries sub + role. The column guard branches on the role claim.
const asUser = (uid) => `RESET ROLE; SET ROLE authenticated; SELECT set_config('request.jwt.claims', '{"sub":"${uid}","role":"authenticated"}', false);`
const asService = `RESET ROLE; SET ROLE service_role; SELECT set_config('request.jwt.claims', '{"role":"service_role"}', false);`
const asPostgres = `RESET ROLE; SELECT set_config('request.jwt.claims', '', false);`

const slice = (file, from, to) => {
  const src = fs.readFileSync(file, 'utf8')
  const a = src.indexOf(from)
  if (a === -1 || src.indexOf(from, a + 1) !== -1) throw new Error(`slice: start anchor missing/ambiguous in ${file}: ${from}`)
  const b = src.indexOf(to, a)
  if (b === -1) throw new Error(`slice: end anchor not found in ${file}: ${to}`)
  return src.slice(a, b + to.length)
}
const CLIENT_ID = 'supabase/migrations/20260906090000_guard_uirs_client_id.sql'
const NARRATIVE = 'supabase/migrations/20260925120000_narrative_rev_and_text_history.sql'
const OLD_CLIENT_ID = slice(CLIENT_ID, 'CREATE OR REPLACE FUNCTION public.guard_uirs_set_client_id()', 'EXECUTE FUNCTION public.guard_uirs_set_client_id();')
const HEADS = 'supabase/migrations/20261008150000_sa_client_heads.sql'
const ACTIVE = 'supabase/migrations/20260604140001_rls_p0_is_active_user_and_rpc_guards.sql'
const SA_UPDATE_CREATE = 'supabase/migrations/20260514003001_sa_scope_linked_user_ids.sql'
const SA_UPDATE_ALTER = 'supabase/migrations/20260604145000_rls_fix_detachments_sa_update_recursion.sql'
const REAL_HEADS_TABLE = slice(HEADS, 'CREATE TABLE public.sa_client_heads (', 'PRIMARY KEY (employee_id, client_id)\n);')
const REAL_HEAD_FUNCS = slice(HEADS, 'CREATE OR REPLACE FUNCTION public.sa_head_client_ids()',
  'grant  execute on function public.sa_supervised_client_ids() to authenticated;')
const MASTER_LISTS = 'supabase/migrations/002_master_lists.sql'
const REAL_STORES_POLICIES = slice(MASTER_LISTS, 'CREATE POLICY "stores: authenticated read"', "WITH CHECK ((SELECT roles FROM public.profiles WHERE id = auth.uid()) @> ARRAY['admin']::text[]);")
const REAL_IS_ACTIVE = slice(ACTIVE, 'create or replace function public.is_active_user()', 'grant  execute on function public.is_active_user() to authenticated;')
// the policy keeps its command + roles from its CREATE (20260514003001); its USING / WITH CHECK are the FINAL text of the ALTER (to end of file)
const SA_UPDATE_HEADER = slice(SA_UPDATE_CREATE, 'CREATE POLICY "detachments: sa_update"\n  ON public.detachments FOR UPDATE TO authenticated', 'FOR UPDATE TO authenticated') + ' USING (false);'
const SA_UPDATE_ALTERED = (() => {
  const src = fs.readFileSync(SA_UPDATE_ALTER, 'utf8')
  const from = 'alter policy "detachments: sa_update" on public.detachments'
  if (src.indexOf(from) === -1 || src.indexOf(from) !== src.lastIndexOf(from)) throw new Error('slice: alter policy anchor missing/ambiguous in ' + SA_UPDATE_ALTER)
  return src.slice(src.indexOf(from))
})()
const OLD_REV = slice(NARRATIVE, 'create or replace function public.control_narrative_rev()', '$fn$;')
  + '\n' + slice(NARRATIVE, 'create trigger trg_narrative_rev\n  before insert or update on public.guard_uirs', "'actions_taken');")

const fixture = `
ALTER ROLE service_role BYPASSRLS;
CREATE SCHEMA auth;
CREATE FUNCTION auth.uid() RETURNS uuid LANGUAGE sql STABLE
  AS $$ SELECT (nullif(current_setting('request.jwt.claims', true), '')::jsonb->>'sub')::uuid $$;
GRANT USAGE ON SCHEMA auth TO anon, authenticated, service_role;
CREATE TABLE auth.users (id uuid PRIMARY KEY);
CREATE TABLE public.profiles (id uuid PRIMARY KEY, roles text[] NOT NULL DEFAULT '{}', status text NOT NULL DEFAULT 'active');
GRANT SELECT ON public.profiles TO authenticated, service_role;
CREATE TABLE public.clients (id uuid PRIMARY KEY, name text NOT NULL);
CREATE TABLE public.detachments (id uuid PRIMARY KEY, name text NOT NULL, client_id uuid REFERENCES public.clients(id));
CREATE TABLE public.stores (id uuid PRIMARY KEY, name text NOT NULL, client_id uuid REFERENCES public.clients(id),
  detachment_id uuid REFERENCES public.detachments(id));
CREATE TABLE public.employees (id uuid PRIMARY KEY, full_name text, user_id uuid,
  linked_user_ids uuid[] NOT NULL DEFAULT '{}', employee_type text, status text);
CREATE TABLE public.detachment_supervisors (detachment_id uuid NOT NULL REFERENCES public.detachments(id),
  employee_id uuid NOT NULL REFERENCES public.employees(id), position text, UNIQUE (detachment_id, employee_id));
CREATE TABLE public.guard_uirs (id uuid PRIMARY KEY, store_id uuid REFERENCES public.stores(id),
  detachment_id uuid REFERENCES public.detachments(id), client_id uuid REFERENCES public.clients(id),
  description text, who_text text, what_text text, where_text text, why_text text, how_text text, actions_taken text,
  narrative_rev bigint NOT NULL DEFAULT 0);
-- An admin moving a store/detachment can update those; guard_uirs is RLS-protected with NO update policy for them.
GRANT SELECT, UPDATE ON public.detachments, public.stores TO authenticated;
GRANT SELECT ON public.clients TO authenticated;
GRANT SELECT, UPDATE ON public.guard_uirs TO authenticated;  -- table privilege only: RLS (no policy) admits no row
GRANT ALL ON public.guard_uirs, public.detachments, public.stores, public.clients TO service_role;
ALTER TABLE public.guard_uirs ENABLE ROW LEVEL SECURITY;
-- a guard files a UIR (INSERT only): the BEFORE trigger derives client_id under THEIR role
GRANT INSERT ON public.guard_uirs TO authenticated;
CREATE POLICY "guard_uirs: insert" ON public.guard_uirs FOR INSERT TO authenticated WITH CHECK (true);
ALTER TABLE public.stores ENABLE ROW LEVEL SECURITY;
-- ===== stores policies (verbatim, 002_master_lists) =====
${REAL_STORES_POLICIES}
CREATE TABLE public.race_results (session text PRIMARY KEY, outcome text);

-- REAL definitions, sliced from the migrations that own them (a moved/renamed anchor fails loudly).
-- ===== is_active_user (verbatim) =====
${REAL_IS_ACTIVE}
-- ===== sa_client_heads + sa_head_client_ids + sa_supervised_client_ids (verbatim, 20261008150000) =====
${REAL_HEADS_TABLE}
${REAL_HEAD_FUNCS}
ALTER TABLE public.detachments ENABLE ROW LEVEL SECURITY;
CREATE POLICY "detachments: read" ON public.detachments FOR SELECT TO authenticated USING ((SELECT public.is_active_user()));
CREATE POLICY "detachments: admin write" ON public.detachments FOR ALL TO authenticated
  USING ((SELECT roles FROM public.profiles WHERE id = auth.uid()) @> ARRAY['admin']::text[])
  WITH CHECK ((SELECT roles FROM public.profiles WHERE id = auth.uid()) @> ARRAY['admin']::text[]);
-- ===== "detachments: sa_update": real CREATE header + the real final ALTER =====
${SA_UPDATE_HEADER}
${SA_UPDATE_ALTERED}
INSERT INTO public.profiles (id, roles) VALUES ('${I.GUARD}', '{guard}'), ('${I.ADMIN}', '{admin}'), ('${I.SA2}', '{sa}'), ('${I.SA_ONE}', '{sa}'), ('${I.SA_HEAD}', '{sa}');
-- Who reaches what, through the REAL tables: SA2 supervises a detachment in A and one in B; SA_ONE only one in A; SA_HEAD is head of A
-- and supervises a detachment of B (its "own store in client B").
INSERT INTO public.employees (id, user_id, employee_type, status) VALUES
  ('${I.E_SA2}', '${I.SA2}', 'sa', 'active'), ('${I.E_ONE}', '${I.SA_ONE}', 'sa', 'active'), ('${I.E_HEAD}', '${I.SA_HEAD}', 'sa', 'active');

-- ===== OLD bodies, sliced verbatim =====
${OLD_CLIENT_ID}
${OLD_REV}

INSERT INTO public.clients (id, name) VALUES ('${I.A}', 'A'), ('${I.B}', 'B'), ('${I.C}', 'C');
INSERT INTO public.detachments (id, name, client_id) VALUES
  ('${I.D1}', 'D1', '${I.A}'), ('${I.D2}', 'D2', '${I.A}'), ('${I.D3}', 'D3', '${I.A}'), ('${I.D9}', 'D9', '${I.A}'),
  ('${I.DB}', 'DB', '${I.B}');
-- the REAL join tables: SA2 supervises in A (D9) and B (DB); SA_ONE in A only (D9); SA_HEAD in B only (DB) but is HEAD of A.
INSERT INTO public.detachment_supervisors (detachment_id, employee_id, position) VALUES
  ('${I.D9}', '${I.E_SA2}', 'Security Assistant'), ('${I.DB}', '${I.E_SA2}', 'Security Assistant'),
  ('${I.D9}', '${I.E_ONE}', 'Security Assistant'), ('${I.DB}', '${I.E_HEAD}', 'Security Assistant');
INSERT INTO public.sa_client_heads (employee_id, client_id) VALUES ('${I.E_HEAD}', '${I.A}');
-- S1: client A. S2: client A (set, so it wins over its detachment). S3: client NULL (falls through to its detachment).
-- S4: no client of its own, hangs off D1 (client A) through stores.detachment_id -- the shape the head-SA access check admits.
INSERT INTO public.stores (id, name, client_id, detachment_id) VALUES
  ('${I.S1}', 'S1', '${I.A}', NULL), ('${I.S2}', 'S2', '${I.A}', NULL), ('${I.S3}', 'S3', NULL, NULL), ('${I.S4}', 'S4', NULL, '${I.D1}');
-- client_id is derived by the (sliced) BEFORE trigger on insert.
INSERT INTO public.guard_uirs (id, store_id, detachment_id, description) VALUES
  ('${I.U_DET}',   NULL,       '${I.D1}', 'det-anchored'),
  ('${I.U_STORE}', '${I.S1}',  NULL,      'store-anchored'),
  ('${I.U_BOTH}',  '${I.S2}',  '${I.D2}', 'store+det, store client set'),
  ('${I.U_FALL}',  '${I.S3}',  '${I.D3}', 'store+det, store client NULL'),
  ('${I.U_CTRL}',  NULL,       '${I.D9}', 'control'),
  -- the OLD derivation leaves these on NULL / the UIR's own detachment (the bug); the payload's backfill must heal them
  ('${I.U_SO}',    '${I.S4}',  NULL,      'store-only on a client-less store'),
  ('${I.U_SO2}',   '${I.S4}',  '${I.DB}', 'store S4 + own detachment of client B');
`

const payload = fs.readFileSync('supabase/migrations/20261008150200_guard_uirs_client_id_resync.sql', 'utf8')

const clientOf = (uir, want, label) => asPostgres + `DO $t$ DECLARE c uuid; BEGIN
  SELECT client_id INTO c FROM public.guard_uirs WHERE id = '${uir}';
  IF c IS DISTINCT FROM ${want ? `'${want}'::uuid` : 'NULL::uuid'} THEN RAISE EXCEPTION '${label}: client_id=%, expected ${want ?? 'NULL'}', c; END IF; END $t$;`
const moveDet = (det, client) => asUser(I.ADMIN) + `UPDATE public.detachments SET client_id = '${client}' WHERE id = '${det}';`
const moveStore = (store, client) => asUser(I.ADMIN) + `UPDATE public.stores SET client_id = ${client ? `'${client}'` : 'NULL'} WHERE id = '${store}';`
// pre-fix fidelity needs the world to start with the pre-migration derivation and then diverge
const xminSnap = asPostgres + `CREATE TABLE public.xmin_snap AS SELECT id, xmin::text AS x FROM public.guard_uirs;`
const untouched = (uir, label) => asPostgres + `DO $t$ DECLARE c int; BEGIN
  SELECT count(*) INTO c FROM public.guard_uirs g JOIN public.xmin_snap s USING (id) WHERE g.id = '${uir}' AND g.xmin::text = s.x;
  IF c <> 1 THEN RAISE EXCEPTION '${label}: row was rewritten (xmin changed)'; END IF; END $t$;`
const revIs = (uir, n, label) => asPostgres + `DO $t$ DECLARE r bigint; BEGIN
  SELECT narrative_rev INTO r FROM public.guard_uirs WHERE id = '${uir}';
  IF r <> ${n} THEN RAISE EXCEPTION '${label}: narrative_rev=%, expected ${n}', r; END IF; END $t$;`

// ── race plumbing (modelled on 20261007140000-detachment-termination-guard.mjs) ──
// s1 takes a session advisory lock as a "my work is done, holding the txn open" marker; s2 first waits for it, so a slow s1
// connect can never let s2 win. s1 then holds its transaction until s2 is BLOCKED on it (the fixed behaviour) or s2 has
// FINISHED without blocking (the bite: the unlocked behaviour) -- the bite arms must reach their stale end state, not time out.
const MARK = 7001
const S2_GATE = `DO $g$ DECLARE i int; BEGIN
  FOR i IN 1..100 LOOP
    PERFORM pg_stat_clear_snapshot();
    IF EXISTS (SELECT 1 FROM pg_locks WHERE locktype = 'advisory' AND granted AND pid <> pg_backend_pid()) THEN RETURN; END IF;
    PERFORM pg_sleep(0.1);
  END LOOP;
  RAISE EXCEPTION 'race setup: s1 never took the advisory lock';
END $g$;`
const S1_HOLD = `RESET ROLE;
SELECT pg_advisory_lock(${MARK});
DO $w$ DECLARE i int; BEGIN
  FOR i IN 1..100 LOOP
    PERFORM pg_stat_clear_snapshot();
    IF EXISTS (SELECT 1 FROM pg_stat_activity a WHERE a.application_name = 'race_s2' AND pg_backend_pid() = ANY (pg_blocking_pids(a.pid)))
       OR EXISTS (SELECT 1 FROM public.race_results WHERE session = 's2') THEN RETURN; END IF;
    PERFORM pg_sleep(0.1);
  END LOOP;
  RAISE EXCEPTION 'race did not happen: s2 neither blocked on s1 nor finished';
END $w$;`
const S2_DONE = `RESET ROLE; INSERT INTO public.race_results VALUES ('s2', 'done');`
const insertDetUir = `INSERT INTO public.guard_uirs (id, detachment_id, description) VALUES ('${I.U_RACE}', '${I.D1}', 'race');`
const insertStoreUir = `INSERT INTO public.guard_uirs (id, store_id, description) VALUES ('${I.U_RACE}', '${I.S1}', 'race');`
// (1) the guard's INSERT is open when the admin moves the detachment: the move must wait, then drag the UIR along
const INSERT_FIRST = {
  s1: asUser(I.GUARD) + `BEGIN;${insertDetUir}${S1_HOLD}COMMIT;`,
  s2: S2_GATE + moveDet(I.D1, I.B) + S2_DONE,
}
// (2) the admin's move is open when the guard INSERTs: the insert must wait, then read the NEW client
const MOVE_FIRST = {
  s1: asUser(I.ADMIN) + `BEGIN;UPDATE public.detachments SET client_id = '${I.B}' WHERE id = '${I.D1}';${S1_HOLD}COMMIT;`,
  s2: S2_GATE + asUser(I.GUARD) + insertDetUir + S2_DONE,
}
// (4) store-only UIR on a client-less store: the lock chain reaches the STORE'S detachment (precedence tier 2)
const MOVE_FIRST_STORE_DET = {
  s1: asUser(I.ADMIN) + `BEGIN;UPDATE public.detachments SET client_id = '${I.B}' WHERE id = '${I.D1}';${S1_HOLD}COMMIT;`,
  s2: S2_GATE + asUser(I.GUARD) + `INSERT INTO public.guard_uirs (id, store_id, description) VALUES ('${I.U_RACE}', '${I.S4}', 'race');` + S2_DONE,
}
// (3) the same for a store-anchored UIR
const MOVE_FIRST_STORE = {
  s1: asUser(I.ADMIN) + `BEGIN;UPDATE public.stores SET client_id = '${I.B}' WHERE id = '${I.S1}';${S1_HOLD}COMMIT;`,
  s2: S2_GATE + asUser(I.GUARD) + insertStoreUir + S2_DONE,
}
// (5) INSERT first, store-anchored: the guard's insert is open when the admin moves the STORE
const INSERT_FIRST_STORE = {
  s1: asUser(I.GUARD) + `BEGIN;${insertStoreUir}${S1_HOLD}COMMIT;`,
  s2: S2_GATE + moveStore(I.S1, I.B) + S2_DONE,
}
// (6) INSERT first, store-only UIR on a client-less store: the admin moves the STORE'S detachment (precedence tier 2)
const INSERT_FIRST_STORE_DET = {
  s1: asUser(I.GUARD) + `BEGIN;INSERT INTO public.guard_uirs (id, store_id, description) VALUES ('${I.U_RACE}', '${I.S4}', 'race');${S1_HOLD}COMMIT;`,
  s2: S2_GATE + moveDet(I.D1, I.B) + S2_DONE,
}
// R3 bites: each removes exactly one tier-2 mechanism
const cut = (p, from, to, label) => { if (p.split(from).length !== 2) throw new Error('bite anchor missing/ambiguous: ' + label); return p.split(from).join(to) }
const TIER2_LINE = '(SELECT d.client_id FROM public.stores s JOIN public.detachments d ON d.id = s.detachment_id WHERE s.id = u.store_id),\n'
const noTier2Derivation = (p) => cut(p, /IF v_client IS NULL AND v_store_det IS NOT NULL THEN[\s\S]*?END IF;\n  /.exec(p)?.[0] ?? '<none>', '', 'derivation tier 2')
const noStoreSetInDetResync = (p) => cut(p, "\n         OR u.store_id IN (SELECT s.id FROM public.stores s WHERE s.detachment_id = NEW.id AND s.client_id IS NULL))", ')', 'detachment resync store set')
const noStoreDetTrigger = (p) => cut(p, 'AFTER UPDATE OF client_id, detachment_id ON public.stores', 'AFTER UPDATE OF client_id ON public.stores', 'stores trigger column')
const noTier2Backfill = (p) => { const i = p.indexOf('-- Heal rows already stale'); if (i < 0) throw new Error('backfill anchor'); const tail = p.slice(i); if (tail.split(TIER2_LINE).length !== 3) throw new Error('backfill tier-2 anchors'); return p.slice(0, i) + tail.split(TIER2_LINE).join('') }
const noShare = (p) => { const q = p.split(' FOR SHARE;').join(';'); if (q === p) throw new Error('bite anchor ( FOR SHARE;) not found'); return q }
const asInvoker = (p) => { const q = p.replace(/(guard_uirs_set_client_id\(\)\nRETURNS trigger\nLANGUAGE plpgsql\n)SECURITY DEFINER/, '$1SECURITY INVOKER'); if (q === p) throw new Error('invoker bite anchor not found'); return q }

export default {
  fixture,
  payload,
  arms: [
    { name: 'a detachment moved to another client: its detachment-anchored UIR follows',
      setup: xminSnap, inject: moveDet(I.D1, I.B), check: clientOf(I.U_DET, I.B, 'det-anchored UIR'), expect: 'pass' },
    { name: 'a store moved to another client: its store-anchored UIR follows',
      setup: xminSnap, inject: moveStore(I.S1, I.B), check: clientOf(I.U_STORE, I.B, 'store-anchored UIR'), expect: 'pass' },
    { name: 'precedence: a store+detachment UIR does NOT follow its detachment while the store client is set',
      setup: xminSnap, inject: moveDet(I.D2, I.B), check: clientOf(I.U_BOTH, I.A, 'store wins') + untouched(I.U_BOTH, 'store-wins row'), expect: 'pass' },
    { name: 'precedence: a store+detachment UIR follows its detachment when the store has NO client',
      setup: xminSnap, inject: moveDet(I.D3, I.B), check: clientOf(I.U_FALL, I.B, 'det fallthrough'), expect: 'pass' },
    { name: 'precedence: the store gaining a client takes that UIR over from the detachment',
      setup: xminSnap, inject: moveDet(I.D3, I.B) + moveStore(I.S3, I.C), check: clientOf(I.U_FALL, I.C, 'store takes over'), expect: 'pass' },
    { name: 'a store whose client is cleared hands its UIRs back to the detachment client',
      setup: xminSnap, inject: moveStore(I.S2, null), check: clientOf(I.U_BOTH, I.A, 'back to det client') + clientOf(I.U_STORE, I.A, 'sibling untouched'), expect: 'pass' },
    { name: 'unrelated UIR rows are not rewritten (xmin) and a client_id-only resync does not bump narrative_rev',
      setup: xminSnap, inject: moveDet(I.D1, I.B) + moveStore(I.S1, I.B),
      check: untouched(I.U_CTRL, 'control') + untouched(I.U_BOTH, 'both') + untouched(I.U_FALL, 'fall')
        + revIs(I.U_DET, 0, 'moved det UIR') + revIs(I.U_STORE, 0, 'moved store UIR'), expect: 'pass' },
    { name: 'a parent update that does not change client_id (rename, same-client set) rewrites no UIR',
      setup: xminSnap, inject: asUser(I.ADMIN) + `UPDATE public.detachments SET name = 'renamed', client_id = client_id WHERE id = '${I.D1}';
        UPDATE public.stores SET client_id = '${I.A}' WHERE id = '${I.S1}';`,
      check: untouched(I.U_DET, 'det UIR') + untouched(I.U_STORE, 'store UIR'), expect: 'pass' },
    { name: 'the move succeeds for a session whose RLS cannot update guard_uirs (SECURITY DEFINER), and the UIR is still updated',
      setup: xminSnap, inject: moveDet(I.D1, I.B) + asAuth + `DO $t$ DECLARE c int; BEGIN
        UPDATE public.guard_uirs SET description = 'x' WHERE id = '${I.U_DET}'; GET DIAGNOSTICS c = ROW_COUNT;
        IF c <> 0 THEN RAISE EXCEPTION 'fixture: authenticated can update guard_uirs directly (% rows)', c; END IF; END $t$;`,
      check: clientOf(I.U_DET, I.B, 'definer resync under RLS'), expect: 'pass' },
    { name: 'BITE: SECURITY INVOKER trigger functions cannot write guard_uirs under RLS, so the UIR stays stale',
      payload: payload.replaceAll('SECURITY DEFINER', 'SECURITY INVOKER'),
      setup: xminSnap, inject: moveDet(I.D1, I.B), check: clientOf(I.U_DET, I.B, 'invoker resync'),
      expectError: 'invoker resync: client_id=' },
    { name: 'heal: the backfill repairs a row that is already stale (and leaves correct rows alone)',
      setup: asPostgres + `UPDATE public.guard_uirs SET client_id = '${I.B}' WHERE id IN ('${I.U_DET}', '${I.U_STORE}');` + xminSnap,
      check: clientOf(I.U_DET, I.A, 'healed det') + clientOf(I.U_STORE, I.A, 'healed store') + untouched(I.U_CTRL, 'correct row'), expect: 'pass' },
    { name: 'closed: the resync functions are not callable by authenticated or anon',
      check: asAuth + `SELECT public.detachments_resync_uir_client_id();`, expectError: 'permission denied for function detachments_resync_uir_client_id' },
    { name: 'closed: the stores resync function is not callable by authenticated',
      check: asAuth + `SELECT public.stores_resync_uir_client_id();`, expectError: 'permission denied for function stores_resync_uir_client_id' },
    { name: 'search_path pinned on every function and all are SECURITY DEFINER',
      check: asPostgres + `DO $t$ DECLARE bad int; BEGIN
        SELECT count(*) INTO bad FROM pg_proc WHERE pronamespace = 'public'::regnamespace
          AND proname IN ('stores_resync_uir_client_id', 'detachments_resync_uir_client_id', 'detachments_guard_client_id_change', 'guard_uirs_set_client_id')
          AND NOT (prosecdef AND proconfig = ARRAY['search_path=public']);
        IF bad <> 0 THEN RAISE EXCEPTION 'resync functions lost definer/search_path'; END IF; END $t$;`, expect: 'pass' },
    // ── column guard: only an admin may re-home a detachment ──
    { name: 'guard: an SA reaching BOTH clients cannot PATCH a detachment onto its other client (policy admits it, trigger refuses)',
      inject: asUser(I.SA2) + `UPDATE public.detachments SET client_id = '${I.B}' WHERE id = '${I.D1}';`,
      expectError: "Only an admin may change a detachment's client" },
    { name: 'guard: the refused SA move leaves the detachment and its UIR on the old client',
      inject: asUser(I.SA2) + `DO $t$ BEGIN BEGIN UPDATE public.detachments SET client_id = '${I.B}' WHERE id = '${I.D1}'; EXCEPTION WHEN insufficient_privilege THEN NULL; END; END $t$;`,
      check: clientOf(I.U_DET, I.A, 'UIR after refused SA move'), expect: 'pass' },
    { name: 'guard: the same SA may still edit another detachment column (1 row updated)',
      inject: asUser(I.SA2) + `DO $t$ DECLARE c int; BEGIN UPDATE public.detachments SET name = 'sa-edit' WHERE id = '${I.D1}'; GET DIAGNOSTICS c = ROW_COUNT;
        IF c <> 1 THEN RAISE EXCEPTION 'sa name edit: % rows', c; END IF; END $t$;`,
      check: asPostgres + `DO $t$ BEGIN IF (SELECT name FROM public.detachments WHERE id = '${I.D1}') <> 'sa-edit' THEN RAISE EXCEPTION 'name not saved'; END IF; END $t$;`, expect: 'pass' },
    { name: 'guard: a full-row save that re-sends the SAME client_id by an SA is not refused',
      inject: asUser(I.SA2) + `UPDATE public.detachments SET name = 'x', client_id = '${I.A}' WHERE id = '${I.D1}';`, expect: 'pass' },
    { name: 'guard: an admin move is allowed and the UIR follows', setup: xminSnap,
      inject: asUser(I.ADMIN) + `UPDATE public.detachments SET client_id = '${I.B}' WHERE id = '${I.D1}';`,
      check: clientOf(I.U_DET, I.B, 'UIR after admin move'), expect: 'pass' },
    { name: 'guard: service_role (crons, admin actions through the service client) may move a detachment',
      inject: asService + `UPDATE public.detachments SET client_id = '${I.B}' WHERE id = '${I.D1}';`,
      check: clientOf(I.U_DET, I.B, 'UIR after service_role move'), expect: 'pass' },
    { name: 'guard: no-JWT callers (migrations, seeds) may move a detachment',
      inject: asPostgres + `UPDATE public.detachments SET client_id = '${I.B}' WHERE id = '${I.D1}';`,
      check: clientOf(I.U_DET, I.B, 'UIR after postgres move'), expect: 'pass' },
    { name: 'guard: an SA that reaches only ONE client is stopped by the policy itself (0 rows), never reaching the guard',
      inject: asUser(I.SA_ONE) + `DO $t$ DECLARE c int; BEGIN BEGIN UPDATE public.detachments SET client_id = '${I.B}' WHERE id = '${I.D1}'; GET DIAGNOSTICS c = ROW_COUNT;
        EXCEPTION WHEN insufficient_privilege THEN c := 0; END; IF c <> 0 THEN RAISE EXCEPTION 'single-client SA moved a detachment'; END IF; END $t$;`,
      check: clientOf(I.U_DET, I.A, 'UIR after single-client SA'), expect: 'pass' },
    { name: 'guard: a HEAD SA of client A with its own store in client B cannot PATCH A\'s detachment onto B (the head union widens the policy; the trigger refuses)',
      inject: asUser(I.SA_HEAD) + `UPDATE public.detachments SET client_id = '${I.B}' WHERE id = '${I.D1}';`,
      expectError: "Only an admin may change a detachment's client" },
    { name: 'guard: the real policy admits that head-SA PATCH (the trigger is what stops it): without the trigger the UIR is dragged to B',
      payload: payload.replace(/-- ── Only an admin may re-home[\s\S]*?EXECUTE FUNCTION public\.detachments_guard_client_id_change\(\);/, ''),
      inject: asUser(I.SA_HEAD) + `UPDATE public.detachments SET client_id = '${I.B}' WHERE id = '${I.D1}';`,
      check: clientOf(I.U_DET, I.A, 'UIR after unguarded head-SA move'), expectError: 'UIR after unguarded head-SA move: client_id=' },
    { name: 'BITE: without the column guard the SA-with-two-clients PATCH succeeds and drags the UIRs along',
      payload: payload.replace(/-- ── Only an admin may re-home[\s\S]*?EXECUTE FUNCTION public\.detachments_guard_client_id_change\(\);/, ''),
      inject: asUser(I.SA2) + `UPDATE public.detachments SET client_id = '${I.B}' WHERE id = '${I.D1}';`,
      check: clientOf(I.U_DET, I.A, 'UIR after unguarded SA move'), expectError: 'UIR after unguarded SA move: client_id=' },
    { name: 'closed: the guard function is not callable by authenticated',
      check: asAuth + `SELECT public.detachments_guard_client_id_change();`, expectError: 'permission denied for function detachments_guard_client_id_change' },
    // ── R1: UIR insert vs concurrent parent move (two real sessions) ──
    { name: 'a plain guard (no UPDATE right on stores/detachments) files a UIR: the definer derivation still reads the client',
      inject: asUser(I.GUARD) + insertDetUir,
      check: clientOf(I.U_RACE, I.A, 'guard-filed UIR'), expect: 'pass' },
    { name: 'BITE: with SECURITY INVOKER a guard\'s FOR SHARE locks nothing under RLS (stores/detachments admit it no UPDATE) and the client comes out NULL',
      payload: asInvoker(payload),
      inject: asUser(I.GUARD) + insertDetUir, check: clientOf(I.U_RACE, I.A, 'invoker derivation'), expectError: 'invoker derivation: client_id=<NULL>' },
    { name: 'closed: guard_uirs_set_client_id is not callable by authenticated',
      check: asAuth + `SELECT public.guard_uirs_set_client_id();`, expectError: 'permission denied for function guard_uirs_set_client_id' },
    // ── client_id is derived, never caller-written (security review: tamperable scope column) ──
    { name: 'a PATCH that sets ONLY client_id is re-derived: a UIR cannot be moved out of (or into) a client\'s queue by hand',
      inject: asPostgres + `UPDATE public.guard_uirs SET client_id = '${I.B}' WHERE id = '${I.U_DET}';`,
      check: clientOf(I.U_DET, I.A, 'tampered UIR'), expect: 'pass' },
    { name: 'BITE: with the trigger on UPDATE OF store_id, detachment_id only (20260906090000), the hand-set client_id sticks',
      payload: cut(payload, 'BEFORE INSERT OR UPDATE OF store_id, detachment_id, client_id ON public.guard_uirs', 'BEFORE INSERT OR UPDATE OF store_id, detachment_id ON public.guard_uirs', 'client_id trigger column'),
      inject: asPostgres + `UPDATE public.guard_uirs SET client_id = '${I.B}' WHERE id = '${I.U_DET}';`,
      check: clientOf(I.U_DET, I.A, 'tampered UIR'), expectError: `tampered UIR: client_id=${I.B}` },
    { name: 'race, INSERT first: the detachment move waits for the open insert and then drags the UIR to the new client',
      race: INSERT_FIRST, check: clientOf(I.U_RACE, I.B, 'insert-first race'), expect: 'pass' },
    { name: 'race, MOVE first: the insert waits for the open move and derives the NEW client',
      race: MOVE_FIRST, check: clientOf(I.U_RACE, I.B, 'move-first race'), expect: 'pass' },
    { name: 'race, MOVE first, store-anchored: the insert waits for the open store move and derives the NEW client',
      race: MOVE_FIRST_STORE, check: clientOf(I.U_RACE, I.B, 'store move-first race'), expect: 'pass' },
    { name: 'BITE: without FOR SHARE the INSERT-first race ends STALE (UIR keeps the old client)',
      payload: noShare(payload), race: INSERT_FIRST, check: clientOf(I.U_RACE, I.B, 'insert-first race (no lock)'), expectError: 'insert-first race (no lock): client_id=' },
    { name: 'BITE: without FOR SHARE the MOVE-first race ends STALE (insert derives the old client)',
      payload: noShare(payload), race: MOVE_FIRST, check: clientOf(I.U_RACE, I.B, 'move-first race (no lock)'), expectError: 'move-first race (no lock): client_id=' },
    { name: 'BITE: without FOR SHARE the store-anchored MOVE-first race ends STALE',
      payload: noShare(payload), race: MOVE_FIRST_STORE, check: clientOf(I.U_RACE, I.B, 'store move-first race (no lock)'), expectError: 'store move-first race (no lock): client_id=' },
    { name: 'race, INSERT first, store-anchored: the store move waits for the open insert and then drags the UIR to the new client',
      race: INSERT_FIRST_STORE, check: clientOf(I.U_RACE, I.B, 'store insert-first race'), expect: 'pass' },
    { name: 'BITE: without FOR SHARE the store-anchored INSERT-first race ends STALE',
      payload: noShare(payload), race: INSERT_FIRST_STORE, check: clientOf(I.U_RACE, I.B, 'store insert-first race (no lock)'), expectError: 'store insert-first race (no lock): client_id=' },
    // ── R3: a store with NO client of its own takes its detachment's client (stores.detachment_id), like loadHeadStores ──
    { name: 'R3 heal: the backfill gives a store-only UIR on a client-less store its detachment\'s client (was NULL), and the store\'s detachment beats the UIR\'s own',
      check: clientOf(I.U_SO, I.A, 'healed store-only') + clientOf(I.U_SO2, I.A, 'healed store beats own detachment'), expect: 'pass' },
    { name: 'BITE: without tier 2 in the backfill the store-only UIR stays NULL',
      payload: noTier2Backfill(payload), check: clientOf(I.U_SO, I.A, 'backfill (no tier 2)'), expectError: 'backfill (no tier 2): client_id=<NULL>' },
    { name: 'R3 derive: a guard files a store-only UIR on that store -> the detachment\'s client; with an own detachment of another client the store\'s detachment still wins',
      inject: asUser(I.GUARD) + `INSERT INTO public.guard_uirs (id, store_id, description) VALUES ('${I.U_NEW}', '${I.S4}', 'new');`,
      check: clientOf(I.U_NEW, I.A, 'derived store-only') + clientOf(I.U_SO2, I.A, 'derived store+own'), expect: 'pass' },
    { name: 'BITE: without tier 2 in the derivation a newly filed store-only UIR gets NULL',
      payload: noTier2Derivation(payload),
      inject: asUser(I.GUARD) + `INSERT INTO public.guard_uirs (id, store_id, description) VALUES ('${I.U_NEW}', '${I.S4}', 'new');`,
      check: clientOf(I.U_NEW, I.A, 'derivation (no tier 2)'), expectError: 'derivation (no tier 2): client_id=<NULL>' },
    { name: 'R3 resync: moving the store\'s DETACHMENT drags the UIRs of its client-less stores along (and only those)', setup: xminSnap,
      inject: moveDet(I.D1, I.B),
      check: clientOf(I.U_SO, I.B, 'store-only follows store detachment') + clientOf(I.U_SO2, I.B, 'store+own follows store detachment')
        + clientOf(I.U_DET, I.B, 'det-anchored follows') + untouched(I.U_CTRL, 'control') + untouched(I.U_STORE, 'store with own client'), expect: 'pass' },
    { name: 'BITE: without the store set in the detachment resync, those UIRs stay on the old client',
      payload: noStoreSetInDetResync(payload), inject: moveDet(I.D1, I.B), check: clientOf(I.U_SO, I.B, 'det resync (no store set)'),
      expectError: 'det resync (no store set): client_id=' },
    { name: 'R3 resync: re-pointing the STORE at another detachment re-derives its UIRs', 
      inject: asUser(I.ADMIN) + `UPDATE public.stores SET detachment_id = '${I.DB}' WHERE id = '${I.S4}';`,
      check: clientOf(I.U_SO, I.B, 'store re-pointed') + clientOf(I.U_SO2, I.B, 'store+own re-pointed'), expect: 'pass' },
    { name: 'R3 resync: clearing the store\'s detachment hands a store-only UIR to NULL and a store+own UIR to its own detachment',
      inject: asUser(I.ADMIN) + `UPDATE public.stores SET detachment_id = NULL WHERE id = '${I.S4}';`,
      check: clientOf(I.U_SO, null, 'store detachment cleared') + clientOf(I.U_SO2, I.B, 'falls to own detachment'), expect: 'pass' },
    { name: 'BITE: a stores trigger that only watches client_id misses a detachment_id change',
      payload: noStoreDetTrigger(payload),
      inject: asUser(I.ADMIN) + `UPDATE public.stores SET detachment_id = '${I.DB}' WHERE id = '${I.S4}';`,
      check: clientOf(I.U_SO, I.B, 'store re-pointed (client_id-only trigger)'), expectError: 'store re-pointed (client_id-only trigger): client_id=' },
    { name: 'R3 resync: the store gaining a client of its own takes its UIRs over from the detachment',
      inject: moveStore(I.S4, I.C), check: clientOf(I.U_SO, I.C, 'store gained client') + clientOf(I.U_SO2, I.C, 'store+own gained client'), expect: 'pass' },
    { name: 'R3 resync: a store-only UIR is untouched by an unrelated detachment move (D9 -> B), snapshot taken AFTER the backfill healed them',
      inject: xminSnap + moveDet(I.D9, I.B), check: untouched(I.U_SO, 'store-only') + untouched(I.U_SO2, 'store+own'), expect: 'pass' },
    { name: 'race, MOVE first, store-only UIR on a client-less store: the insert waits on the STORE\'S detachment move and derives the NEW client',
      race: MOVE_FIRST_STORE_DET, check: clientOf(I.U_RACE, I.B, 'store-det move-first race'), expect: 'pass' },
    { name: 'BITE: without FOR SHARE the store-det MOVE-first race ends STALE',
      payload: noShare(payload), race: MOVE_FIRST_STORE_DET, check: clientOf(I.U_RACE, I.B, 'store-det move-first race (no lock)'), expectError: 'store-det move-first race (no lock): client_id=' },
    { name: 'race, INSERT first, store-only UIR on a client-less store: the STORE\'S detachment move waits for the open insert and then drags the UIR along',
      race: INSERT_FIRST_STORE_DET, check: clientOf(I.U_RACE, I.B, 'store-det insert-first race'), expect: 'pass' },
    { name: 'BITE: without FOR SHARE the store-det INSERT-first race ends STALE',
      payload: noShare(payload), race: INSERT_FIRST_STORE_DET, check: clientOf(I.U_RACE, I.B, 'store-det insert-first race (no lock)'), expectError: 'store-det insert-first race (no lock): client_id=' },
    // ── PRE-FIX fidelity: payload '' => the migration is NOT applied, the OLD world answers ──
    { name: '(pre-fix) a detachment move leaves its UIR on the OLD client (fixture models the bug)', payload: '',
      setup: xminSnap, inject: moveDet(I.D1, I.B), check: clientOf(I.U_DET, I.B, 'det-anchored UIR'),
      expectError: 'det-anchored UIR: client_id=' },
  ],
}
