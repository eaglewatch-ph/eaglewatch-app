// replay-ok: Disposable SQL test fixture with synthetic rows, not a migration generator.
// Arms for 20270203090000_sa_join_on_supervisors_save.sql (issue #3447): a Security Assistant newly added through
// sync_detachment_supervisors (the Supervisors tab) joins the group the SA already has; nothing else joins.
// World: the shared store-groups fixture + migration A (the numbering), then the migration under test. Extra synthetic stores are seeded
// BEFORE the payload, then N0 enables + renumbers PS/MC, so each arm starts from a settled, gapless state:
//   SA2 (Ben Cruz) holds P5, P6, Q1, S in ONE group (called G below = P5's group);  SA1 holds P1,P2,P3,T,T2 (group A), P4, P7 (3 groups);
//   R: SA2 store with NO group (an admin "remove from group");  V: the only store of SV1, a supervisor-type employee listed as SA.
// Group NUMBERS are never hard-coded: arms compare against P5 (G) and a snapshot of every store's group taken just before the write.
// The Supervisors-tab writer runs as the ADMIN session; sync_detachment_supervisors is SECURITY DEFINER with its own gate (admin tier + Clients edit right),
// so the roster write needs no table grant (INSERT/DELETE are still granted below for the arms that write the table directly).
import fs from 'node:fs'
import { ids as I, id, fixture, asUser, asAnon, asPostgres, N0, expectLog, expectGapless } from '../lib/store-groups-sql-fixture.mjs'

Object.assign(I, { RO: id(120), Q1: id(601), T: id(602), T2: id(603), R: id(604), V: id(605), S: id(606), N1: id(607), O3: id(608), SA4: id(610) })

const A = fs.readFileSync('supabase/migrations/20261005120000_store_group_names_schema.sql', 'utf8')
const MIG = fs.readFileSync('supabase/migrations/20270203090000_sa_join_on_supervisors_save.sql', 'utf8')

const seed = `
INSERT INTO public.detachments (id, name, status, client_id, store_group) VALUES
  ('${I.Q1}', 'PS Q1', 'operational', '${I.PS}', 8), ('${I.S}', 'PS S', 'operational', '${I.PS}', 8),
  ('${I.T}',  'PS T',  'operational', '${I.PS}', 3), ('${I.T2}', 'PS T2', 'operational', '${I.PS}', 3),
  ('${I.R}',  'PS R',  'operational', '${I.PS}', NULL), ('${I.V}', 'PS V', 'operational', '${I.PS}', 9);
INSERT INTO public.employees (id, full_name, employee_type) VALUES ('${I.SA4}', 'Dina Eve', 'sa');
INSERT INTO public.detachment_supervisors (detachment_id, employee_id, position) VALUES
  ('${I.Q1}', '${I.SA2}', 'Security Assistant'), ('${I.S}', '${I.SA2}', 'Security Assistant'),
  ('${I.T}', '${I.SA1}', 'Security Assistant'), ('${I.T2}', '${I.SA1}', 'Security Assistant'),
  ('${I.R}', '${I.SA2}', 'Security Assistant'), ('${I.V}', '${I.SV1}', 'Security Assistant');
GRANT INSERT, DELETE ON public.detachment_supervisors TO authenticated;
-- the admin-tier gate of the detachment_supervisors write policies (20261128090000: active profile with an admin-tier role; the fixture has only 'admin')
CREATE FUNCTION public.is_admin_tier() RETURNS boolean LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public AS $f$
  SELECT coalesce((SELECT p.roles && ARRAY['admin']::text[] FROM public.profiles p WHERE p.id = (SELECT auth.uid()) AND p.status = 'active'), false) $f$;
REVOKE EXECUTE ON FUNCTION public.is_admin_tier() FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.is_admin_tier() TO authenticated, service_role;
-- the Clients section right (20270121130000 can_edit_admin_section, same body; the fixture lacks the classification tables and auth.role())
CREATE FUNCTION auth.role() RETURNS text LANGUAGE sql STABLE
  AS $f$ SELECT nullif(current_setting('request.jwt.claims', true), '')::jsonb->>'role' $f$;
GRANT EXECUTE ON FUNCTION auth.role() TO anon, authenticated, service_role;
ALTER TABLE public.profiles ADD COLUMN admin_classifications text[] NOT NULL DEFAULT '{}';
CREATE TABLE public.admin_section_restrictions (classification text NOT NULL, section_key text NOT NULL, restricted_action text NOT NULL);
GRANT SELECT ON public.admin_section_restrictions TO authenticated;
CREATE FUNCTION public.can_edit_admin_section(p_key text) RETURNS boolean LANGUAGE sql STABLE SECURITY DEFINER SET search_path = '' AS $f$
  SELECT COALESCE(p_key IS NOT NULL AND (SELECT public.is_active_user()) AND (SELECT public.is_admin_tier())
    AND EXISTS (SELECT 1 FROM public.profiles p WHERE p.id = (SELECT auth.uid()) AND p.status = 'active'
      AND (p.roles && ARRAY['super_admin', 'department_manager']::text[]
        OR EXISTS (SELECT 1 FROM unnest(p.admin_classifications) AS cls(c)
                    WHERE NOT EXISTS (SELECT 1 FROM public.admin_section_restrictions r
                                       WHERE r.classification = cls.c AND r.section_key = p_key AND r.restricted_action IN ('all', 'write'))))), false) $f$;
REVOKE EXECUTE ON FUNCTION public.can_edit_admin_section(text) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.can_edit_admin_section(text) TO authenticated, service_role;
-- ADMIN holds an unrestricted classification; RO is an active admin whose classification makes Clients read-only
INSERT INTO public.profiles (id, roles, status, admin_classifications) VALUES ('${I.RO}', '{admin}', 'active', '{readonly}');
UPDATE public.profiles SET admin_classifications = '{ops}' WHERE id = '${I.ADMIN}';
INSERT INTO public.admin_section_restrictions VALUES ('readonly', 'clients', 'write');`

const newStore = (key = 'N1', status = 'operational', group = 'NULL') =>
  `${asPostgres} INSERT INTO public.detachments (id, name, status, client_id, store_group) VALUES ('${I[key]}', 'PS ${key}', '${status}', '${I.PS}', ${group});`
const snapshot = `${asPostgres} DROP TABLE IF EXISTS pg_temp.sg0; CREATE TEMP TABLE sg0 AS SELECT id, store_group FROM public.detachments;`
// the Supervisors-tab save as a signed-in user: the whole roster of one store, as the form posts it
const row = (emp, position = 'Security Assistant') => `jsonb_build_object('employee_id', '${I[emp]}', 'position', '${position}')`
const save = (uid, store, ...rows) =>
  `${asUser(uid)} SELECT public.sync_detachment_supervisors('${I[store]}', jsonb_build_array(${rows.join(', ')}));`
const saveAdmin = (store, ...rows) => save(I.ADMIN, store, ...rows)
// the save is refused (42501) for this user
const refused = (uid, store, ...rows) => `${asUser(uid)} DO $t$ BEGIN
  BEGIN PERFORM public.sync_detachment_supervisors('${I[store]}', jsonb_build_array(${rows.join(', ')}));
  EXCEPTION WHEN insufficient_privilege THEN RETURN; END;
  RAISE EXCEPTION 'the save was not refused'; END $t$;`
// the store's roster does / does not hold this employee
const rowIs = (store, emp, want) => `${asPostgres} DO $t$ BEGIN
  IF (EXISTS (SELECT 1 FROM public.detachment_supervisors WHERE detachment_id = '${I[store]}' AND employee_id = '${I[emp]}')) IS DISTINCT FROM ${want}
    THEN RAISE EXCEPTION '${emp} on ${store}: expected ${want}'; END IF; END $t$;`
const renumberLockHeld = (n) => `${asPostgres} DO $t$ DECLARE k bigint := hashtext('store_group_renumber'); c int; BEGIN
  SELECT count(*) INTO c FROM pg_locks WHERE locktype = 'advisory' AND pid = pg_backend_pid() AND granted
     AND classid = ((k >> 32) & 4294967295)::oid AND objid = (k & 4294967295)::oid AND objsubid = 1;
  IF c <> ${n} THEN RAISE EXCEPTION 'store_group_renumber locks held: % (expected ${n})', c; END IF;
END $t$;`
const groupOf = (k) => `(SELECT store_group FROM public.detachments WHERE id = '${I[k]}')`
const notNull = (k, msg) => `DO $t$ BEGIN IF ${groupOf(k)} IS NOT NULL THEN RAISE EXCEPTION '${k} ${msg}'; END IF; END $t$;`

// expectDelta({T: 'P5'}) — since the snapshot, EXACTLY these stores changed group, and each now sits in the group of the named store.
// expectDelta({}) — nothing changed at all.
const expectDelta = (joins) => `${asPostgres}
DO $t$ DECLARE bad text; BEGIN
  SELECT string_agg(d.name, ',') INTO bad FROM public.detachments d JOIN sg0 s ON s.id = d.id
   WHERE d.store_group IS DISTINCT FROM s.store_group AND d.id NOT IN (${[id(0), ...Object.keys(joins).map((k) => I[k])].map((x) => `'${x}'`).join(',')});
  IF bad IS NOT NULL THEN RAISE EXCEPTION 'unexpected group changes: %', bad; END IF;
${Object.entries(joins).map(([k, anchor]) => `  IF ${groupOf(k)} IS NULL OR ${groupOf(k)} IS DISTINCT FROM ${groupOf(anchor)}
    THEN RAISE EXCEPTION '${k} should sit in the group of ${anchor}: % vs %', ${groupOf(k)}, ${groupOf(anchor)}; END IF;
  IF ${groupOf(k)} IS NOT DISTINCT FROM (SELECT store_group FROM sg0 WHERE id = '${I[k]}') THEN RAISE EXCEPTION '${k} did not move'; END IF;`).join('\n')}
END $t$;`

const arm = (name, check, extra = { expect: 'pass' }) => ({ name, setup: seed, check: N0 + check, ...extra })
const joinLog = (n, more = '') => expectLog(`trigger_source = 'sa_post_join'${more}`, n)

const arms = [
  arm('a: an SA with four stores in one group, newly added to a store with NO group → the store ends in that group, the join is logged',
    newStore() + snapshot + saveAdmin('N1', row('SA2')) + expectDelta({ N1: 'P5' })
      + `DO $t$ BEGIN IF (SELECT count(DISTINCT store_group) FROM public.detachments WHERE id IN ('${I.P5}','${I.P6}','${I.Q1}','${I.S}','${I.N1}')) <> 1
           THEN RAISE EXCEPTION 'SA2 stores not in one group'; END IF; END $t$;`
      + joinLog(1, ` AND detachment_id = '${I.N1}' AND old_group IS NULL AND new_group = ${groupOf('P5')} AND kind = 'branch' AND actor = '${I.ADMIN}'`) + expectGapless('PS')),
  arm('b: SA1 replaced by SA2 on a store of SA1\'s group (swap A→B in one save, B has a group) → joins B\'s group; the old group keeps its other stores',
    snapshot + saveAdmin('T', row('SA2')) + expectDelta({ T: 'P5' })
      + `DO $t$ BEGIN IF NOT (${groupOf('P1')} = ${groupOf('P2')} AND ${groupOf('P2')} = ${groupOf('P3')} AND ${groupOf('P3')} = ${groupOf('T2')}
             AND ${groupOf('P1')} IS DISTINCT FROM ${groupOf('T')}) THEN RAISE EXCEPTION 'the old group lost members'; END IF; END $t$;`
      + joinLog(1, ` AND detachment_id = '${I.T}'`) + expectGapless('PS')),
  arm('b2: the SA is added next to other supervisors on the roster (the whole form is re-posted) → still joins',
    newStore() + snapshot + saveAdmin('N1', row('SV1', 'Supervisor'), row('SA2')) + expectDelta({ N1: 'P5' }) + joinLog(1)),
  arm('c: re-saving the SAME SA on a store an admin deliberately gave its own group → nothing changes (a re-save is not an add)',
    // Q1 is moved out of G by hand (own new group; the commit renumber settles it), then the tab is saved again with the same SA
    `${asPostgres} UPDATE public.detachments SET store_group = (SELECT max(store_group) + 1 FROM public.detachments WHERE client_id = '${I.PS}') WHERE id = '${I.Q1}';`
      + `DO $t$ BEGIN IF ${groupOf('Q1')} IS NOT DISTINCT FROM ${groupOf('P5')} THEN RAISE EXCEPTION 'fixture: Q1 should sit in its own group'; END IF; END $t$;`
      + snapshot + saveAdmin('Q1', row('SA2')) + expectDelta({}) + joinLog(0)),
  arm('c2: re-saving the same SA on a store an admin took out of all groups (R) → stays without a group',
    snapshot + saveAdmin('R', row('SA2')) + expectDelta({}) + notNull('R', 'was pulled back into a group') + joinLog(0)),
  arm('d: an SA whose other stores sit in THREE groups, newly added to a store → no change (today\'s behaviour)',
    newStore() + snapshot + saveAdmin('N1', row('SA1')) + expectDelta({}) + notNull('N1', 'got a group') + joinLog(0)),
  arm('e: an SA with no other grouped store (SA4) newly added → no change',
    newStore() + snapshot + saveAdmin('N1', row('SA4')) + expectDelta({}) + notNull('N1', 'got a group') + joinLog(0)),
  arm('f: a client WITHOUT gapless_store_groups → no change',
    `${asPostgres} UPDATE public.detachments SET store_group = 7 WHERE id = '${I.O2}';
     INSERT INTO public.detachments (id, name, status, client_id, store_group) VALUES ('${I.O3}', 'OT O3', 'operational', '${I.OT}', NULL);`
      + snapshot + saveAdmin('O3', row('SA3')) + expectDelta({}) + notNull('O3', 'got a group') + joinLog(0)),
  arm('f2: CONTROL for f — the same save on a gapless client DOES join (the client flag is what f turns off)',
    `${asPostgres} UPDATE public.detachments SET store_group = 7 WHERE id = '${I.O2}'; UPDATE public.clients SET gapless_store_groups = true WHERE id = '${I.OT}';
     SELECT public.renumber_store_groups('${I.OT}', 'seed');
     INSERT INTO public.detachments (id, name, status, client_id, store_group) VALUES ('${I.O3}', 'OT O3', 'operational', '${I.OT}', NULL);`
      + snapshot + saveAdmin('O3', row('SA3')) + expectDelta({ O3: 'O2' })),
  arm('g: a non-SA position → no change',
    newStore() + snapshot + saveAdmin('N1', row('SA2', 'Supervisor')) + expectDelta({}) + notNull('N1', 'got a group') + joinLog(0)),
  arm('g2: a supervisor-type employee ADDED as Security Assistant next to the real SA (D6: SA1 stays the key and is not new; SV1 has a store in another group) → no change',
    snapshot + saveAdmin('T', row('SA1'), row('SV1')) + expectDelta({}) + joinLog(0)),
  arm('h: a terminated store → no change',
    newStore('N1', 'terminated') + snapshot + saveAdmin('N1', row('SA2')) + expectDelta({}) + joinLog(0)),
  arm('h2: the store is ALREADY in the SA\'s group when the SA is newly added → nothing written, nothing logged',
    // one transaction: an SA-less store parked in G would be split off as a stray by the commit before the SA row arrives
    `BEGIN;` + newStore('N1', 'operational', groupOf('P5')) + snapshot + saveAdmin('N1', row('SA2')) + `COMMIT;` + expectDelta({}) + joinLog(0)),
  arm('i: a direct INSERT of the SA row (not the Supervisors-tab save) does not join (out of scope, today\'s behaviour)',
    newStore() + snapshot + `${asUser(I.ADMIN)} INSERT INTO public.detachment_supervisors (detachment_id, employee_id, position) VALUES ('${I.N1}', '${I.SA2}', 'Security Assistant');`
      + expectDelta({}) + notNull('N1', 'got a group') + joinLog(0)),
  arm('i2: an in-place UPDATE of the SA row to an SA with a group elsewhere does not join',
    `${asPostgres} GRANT UPDATE ON public.detachment_supervisors TO authenticated;` + snapshot
      + `${asUser(I.ADMIN)} UPDATE public.detachment_supervisors SET employee_id = '${I.SA2}' WHERE detachment_id = '${I.T}';` + joinLog(0)
      + `DO $t$ BEGIN IF ${groupOf('T')} IS NOT DISTINCT FROM ${groupOf('P5')} THEN RAISE EXCEPTION 'T joined the group of P5'; END IF; END $t$;`),
  // deny / allow on the privileges (R1-B1, R1-B2): sync authorizes the caller itself; the helper is internal
  arm('j: DENY — a signed-in user outside the admin tier is refused by the save: nothing moves, the roster is untouched',
    newStore() + snapshot + refused(I.SUPERVISOR, 'N1', row('SA2')) + expectDelta({}) + notNull('N1', 'was moved by a caller without edit rights') + joinLog(0)
      + rowIs('N1', 'SA2', false)),
  arm('j1: DENY — an active admin whose classification makes Clients read-only (RO) is refused: nothing moves, the roster is untouched (R1-B1)',
    newStore() + snapshot + refused(I.RO, 'N1', row('SA2')) + expectDelta({}) + notNull('N1', 'was moved by a caller with Clients read-only') + joinLog(0)
      + rowIs('N1', 'SA2', false)),
  arm('j1b: DENY — RO is refused on a store that already has a roster too: the existing SA row is still there',
    snapshot + refused(I.RO, 'T', row('SA2')) + expectDelta({}) + joinLog(0) + rowIs('T', 'SA1', true) + rowIs('T', 'SA2', false)),
  arm('j1c: ALLOW — CONTROL for j1: the admin with an unrestricted classification saves the same roster and the store joins (the gate is the only difference)',
    newStore() + snapshot + saveAdmin('N1', row('SA2')) + expectDelta({ N1: 'P5' }) + joinLog(1)),
  arm('j2: DENY — an admin calling the helper directly has no EXECUTE, so a before-list cannot be supplied by a caller (R1-B2: the store sits outside its SA\'s single group)',
    // R is an SA2 store an admin took out of all groups while SA2 stays assigned; SA2's other stores sit in ONE group (G), the case the old direct call moved
    snapshot + asUser(I.ADMIN) + `SELECT public.store_groups_join_new_sa('${I.R}', '{}'::uuid[]);`,
    { expectError: 'permission denied for function store_groups_join_new_sa' }),
  arm('j3: grants — the helper is executable by nobody (anon, authenticated, service_role); sync by authenticated + service_role only, both SECURITY DEFINER, anon refused',
    `${asPostgres} DO $t$ DECLARE h oid := 'public.store_groups_join_new_sa(uuid, uuid[])'::regprocedure; s oid := 'public.sync_detachment_supervisors(uuid, jsonb)'::regprocedure; BEGIN
       IF has_function_privilege('anon', h, 'EXECUTE') OR has_function_privilege('authenticated', h, 'EXECUTE') OR has_function_privilege('service_role', h, 'EXECUTE')
         THEN RAISE EXCEPTION 'a session role can execute the helper'; END IF;
       IF has_function_privilege('anon', s, 'EXECUTE') THEN RAISE EXCEPTION 'anon can execute sync'; END IF;
       IF NOT (has_function_privilege('authenticated', s, 'EXECUTE') AND has_function_privilege('service_role', s, 'EXECUTE')) THEN RAISE EXCEPTION 'sync lost a grant'; END IF;
       IF NOT (SELECT prosecdef FROM pg_proc WHERE oid = s) THEN RAISE EXCEPTION 'sync must be SECURITY DEFINER (it authorizes itself)'; END IF;
       IF NOT (SELECT prosecdef FROM pg_proc WHERE oid = h) THEN RAISE EXCEPTION 'the helper must be SECURITY DEFINER'; END IF;
     END $t$;` + asAnon + `SELECT public.sync_detachment_supervisors('${I.T}', '[]'::jsonb);`,
    { expectError: 'permission denied for function sync_detachment_supervisors' }),
  arm('j4: service_role saves the roster as before (no RLS bypass needed, no gate failure) and joins nothing',
    newStore() + snapshot
      + `RESET ROLE; SET ROLE service_role; SELECT set_config('request.jwt.claims', '{"role":"service_role"}', false);
         SELECT public.sync_detachment_supervisors('${I.N1}', jsonb_build_array(${row('SA2')}));`
      + expectDelta({}) + notNull('N1', 'got a group from service_role') + joinLog(0) + rowIs('N1', 'SA2', true)),
  // locking (R1-B3, R2-B1): the renumber lock is taken first, always (activation flips the flag under it); the helper is reached only while a gapless client exists
  arm('l: with NO gapless client the save still takes the store_group_renumber lock first (so activation cannot flip the flag under it) and joins nothing',
    newStore() + snapshot
      + `BEGIN; ${asPostgres} UPDATE public.clients SET gapless_store_groups = false;` + saveAdmin('N1', row('SA2')) + renumberLockHeld(1) + `COMMIT;`
      + expectDelta({}) + notNull('N1', 'got a group') + joinLog(0)),
  arm('l2: CONTROL for l — with a gapless client the same save holds the store_group_renumber lock (the lock check can see it)',
    newStore() + snapshot + `BEGIN;` + saveAdmin('N1', row('SA2')) + renumberLockHeld(1) + `COMMIT;` + expectDelta({ N1: 'P5' })),
  // the existing roster behaviour
  arm('k: the roster save still de-dupes a repeated employee (first occurrence wins) and replaces the old rows',
    saveAdmin('T2', row('SA1', 'Supervisor'), row('SA1'), row('SV1', 'Supervisor'))
      + `${asPostgres} DO $t$ DECLARE n int; p text; BEGIN
           SELECT count(*), max(position) FILTER (WHERE employee_id = '${I.SA1}') INTO n, p FROM public.detachment_supervisors WHERE detachment_id = '${I.T2}';
           IF n <> 2 OR p <> 'Supervisor' THEN RAISE EXCEPTION 'dedupe wrong: % rows, SA1 as %', n, p; END IF;
         END $t$;`),
  arm('k2: a failing insert (unknown employee) rolls the delete back — the roster is not wiped and nothing joins',
    snapshot + asUser(I.ADMIN) + `DO $t$ BEGIN
         BEGIN
           PERFORM public.sync_detachment_supervisors('${I.T}', jsonb_build_array(jsonb_build_object('employee_id', '${id(999)}', 'position', 'Security Assistant')));
           RAISE EXCEPTION 'the save should have failed';
         EXCEPTION WHEN foreign_key_violation THEN NULL;
         END;
         IF NOT EXISTS (SELECT 1 FROM public.detachment_supervisors WHERE detachment_id = '${I.T}' AND employee_id = '${I.SA1}') THEN RAISE EXCEPTION 'roster wiped'; END IF;
       END $t$;` + expectDelta({}) + joinLog(0)),
]

export default { fixture, payload: A + MIG, arms }
