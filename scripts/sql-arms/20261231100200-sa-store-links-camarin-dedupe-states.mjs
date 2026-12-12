// replay-ok: Disposable SQL test fixture with synthetic rows (the real migration's prod-keyed UUIDs name rows that exist only in this throwaway database).
// Arms for migration 20261231100200 (supabase/migrations/20261231100200_sa_store_links_camarin_dedupe.sql): block 1 links 9 stores to their detachments,
// block 2 removes the duplicate store 'Primark Camarin'. Each arm names the production failure it catches:
//   fresh apply            catches: a link missed or mis-keyed, the duplicate (or its SA row) left behind, or the REAL McDo Primark Camarin / the separate
//                          'Camarin' store / the same-name decoys touched.
//   rerun                  catches: a second apply (the controller re-running after a partial deploy) writing anything.
//   block-1 aborts         catches: an approved store whose single SA is another person since the snapshot (X -> Y swap), a half-linked world, a second store on a target detachment (owner rule: one store per detachment), a client mismatch,
//                          an inactive store being linked silently.
//   block-2 aborts         catches: deleting a store that carries data: a row in a table the migration does not name (found from pg_constraint), a
//                          composite FK, an SA that would lose a store it is not on the real one, a duplicate whose one SA is another person, a linked duplicate, a missing real store, a duplicate
//                          that was repurposed for another client since the owner's pick.
//   RESTORE                catches: a restore script that leaves a link behind, loses an assignment the unlink trigger deletes, or does not bring the
//                          duplicate back; a second run that changes anything; a truncated manifest (a store without assignments) stripped of its SAs; a manifest row for another SA than the pinned one;
//                          a duplicate_assignments row on another store granting an SA that store; an access change since the apply re-granted from the snapshot.
//   off-prod               catches: a replay on a database without the production rows failing.
// THE FIXTURE is the PRE-migration world on a SYNTHETIC mini-schema; sync_sa_store_assignments_on_store_change is the REAL body (20260513004000).
// The migration's ids and pairs are PARSED out of the real file, so the arm cannot drift from it. The file pins each expected SA as a keyed
// fingerprint md5(store id || ':' || assignment row id || ':' || SA id) (the tree is published, so no employee id is in it, and the row id is in no file);
// the fixture uses SYNTHETIC SA ids and FIXED SYNTHETIC assignment row ids and rewrites every pinned fingerprint in the migration / restore text to the
// fingerprint of its synthetic row before running, so the identity arms test the real SQL.
import fs from 'node:fs'
import { createHash } from 'node:crypto'
import { id, assert, slice } from './lib/kit.mjs'

const MIG_FILE = 'supabase/migrations/20261231100200_sa_store_links_camarin_dedupe.sql'
const RESTORE_FILE = 'docs/runbooks/2026-12-31-sa-store-links-camarin-restore.sql'
const md5 = (s) => createHash('md5').update(s).digest('hex')
const MIG_RAW = fs.readFileSync(MIG_FILE, 'utf8')
const RESTORE_RAW = fs.readFileSync(RESTORE_FILE, 'utf8')
const PAIR_RE = /\('([0-9a-f-]{36})', '([0-9a-f-]{36})', '([0-9a-f]{32})'\)/g
const RAW_PAIRS = [...MIG_RAW.matchAll(PAIR_RE)].map((m) => [m[1], m[2], m[3]])   // [store, detachment, pinned fingerprint]
if (RAW_PAIRS.length !== 9) throw new Error(`expected 9 store pairs, found ${RAW_PAIRS.length}`)
const constOf = (text, name, type) => {
  const m = text.match(new RegExp(`${name}\\s+constant ${type} := '([0-9a-f-]{32,36})'`))
  if (!m) throw new Error(`constant ${name} not found`)
  return m[1]
}
const DUP = constOf(MIG_RAW, 'c_dup', 'uuid'), REAL = constOf(MIG_RAW, 'c_real', 'uuid')
const DUP_FP = constOf(MIG_RAW, 'c_dup_sa_fp', 'text')
if (constOf(RESTORE_RAW, 'c_dup_sa_fp', 'text') !== DUP_FP) throw new Error('the restore pins another fingerprint for the duplicate than the migration')
// synthetic SAs (one independent id per pair) and fixed synthetic assignment row ids (fixed so the rewritten fingerprints match the fixture rows)
const SYN_SA = [921, 922, 923, 924, 925, 926, 927, 928, 929].map(id)
const SYN_ROW = [2001, 2002, 2003, 2004, 2005, 2006, 2007, 2008, 2009].map(id)
const PAIRS = RAW_PAIRS.map(([s, d], i) => [s, d, SYN_SA[i], SYN_ROW[i]])   // [store, detachment, synthetic SA, synthetic assignment row id]
const DUP_SA = id(904), DUP_ROW = id(2010)
// the migration / restore text with every pinned fingerprint replaced by the fingerprint of its synthetic SA
const synth = (text) => {
  for (const [i, [s, , fp]] of RAW_PAIRS.entries()) {
    if (!text.includes(`'${fp}'`)) throw new Error(`fingerprint of store ${s} not found in the text`)
    text = text.split(`'${fp}'`).join(`'${md5(`${s}:${SYN_ROW[i]}:${SYN_SA[i]}`)}'`)
  }
  if (!text.includes(`'${DUP_FP}'`)) throw new Error('duplicate fingerprint not found in the text')
  return text.split(`'${DUP_FP}'`).join(`'${md5(`${DUP}:${DUP_ROW}:${DUP_SA}`)}'`)
}
const MIG = synth(MIG_RAW)
const RESTORE = synth(slice(RESTORE_FILE, 'do $r$', '$r$;'))
const BLOCKS = MIG.split(/^(?=do \$b\$)/m)   // [0] header, [1] links, [2] duplicate
if (BLOCKS.length !== 3) throw new Error(`expected 2 DO blocks in ${MIG_FILE}, found ${BLOCKS.length - 1}`)
const [, B1, B2] = BLOCKS
const REAL_DET = 'cf0d1ffa-6d36-440c-8e60-2dee7040df1f'
const CAMARIN = '775473c0-0000-4000-8000-000000000001'   // the separate store 'Camarin' (id prefix as named by the owner; the rest synthetic)

const C1 = id(1001), C2 = id(1002)
// synthetic SAs: X is pair 1's pinned SA, SA_A the duplicate's; Y and SA_B are other people
const X = PAIRS[0][2], Y = id(903), SA_A = DUP_SA, SA_B = id(905)
const FOREIGN_STORE = id(714), FOREIGN_DET = id(724)
const q = (s) => `'${String(s).replace(/'/g, "''")}'`

const fixture = `
CREATE TABLE public.detachments (id uuid PRIMARY KEY, name text NOT NULL, client_id uuid);
CREATE TABLE public.stores (id uuid PRIMARY KEY, name text NOT NULL, client_id uuid, status text NOT NULL DEFAULT 'active', detachment_id uuid,
  created_at timestamptz NOT NULL DEFAULT now());
CREATE TABLE public.sa_store_assignments (id uuid PRIMARY KEY DEFAULT gen_random_uuid(), sa_id uuid NOT NULL, store_id uuid NOT NULL REFERENCES public.stores(id) ON DELETE CASCADE,
  created_at timestamptz NOT NULL DEFAULT now(), UNIQUE (sa_id, store_id));
CREATE TABLE public.detachment_supervisors (id uuid PRIMARY KEY DEFAULT gen_random_uuid(), detachment_id uuid NOT NULL, employee_id uuid NOT NULL, position text);
-- two of the real tables that reference stores (the migration finds them from pg_constraint, it does not name them)
CREATE TABLE public.dtr_entries (id uuid PRIMARY KEY DEFAULT gen_random_uuid(), store_id uuid REFERENCES public.stores(id), work_date date NOT NULL DEFAULT '2026-11-01');
CREATE TABLE public.guard_uirs (id uuid PRIMARY KEY DEFAULT gen_random_uuid(), store_id uuid REFERENCES public.stores(id) ON DELETE SET NULL);
CREATE TABLE public.pairs (store_id uuid PRIMARY KEY, det_id uuid NOT NULL, sa_id uuid NOT NULL, row_id uuid NOT NULL);   -- arm bookkeeping
CREATE TABLE public.snap (k text PRIMARY KEY, v text NOT NULL);

CREATE FUNCTION public.sync_sa_store_assignments_on_store_change() RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path TO 'public' AS $fn$
BEGIN
  IF (TG_OP = 'INSERT') THEN
    IF NEW.detachment_id IS NOT NULL THEN
      INSERT INTO public.sa_store_assignments (sa_id, store_id)
      SELECT ds.employee_id, NEW.id FROM public.detachment_supervisors ds
      WHERE ds.detachment_id = NEW.detachment_id AND ds.position = 'Security Assistant'
      ON CONFLICT (sa_id, store_id) DO NOTHING;
    END IF;
    RETURN NEW;
  ELSIF (TG_OP = 'UPDATE') THEN
    IF OLD.detachment_id IS DISTINCT FROM NEW.detachment_id THEN
      IF OLD.detachment_id IS NOT NULL THEN
        DELETE FROM public.sa_store_assignments WHERE store_id = NEW.id AND sa_id IN (
          SELECT employee_id FROM public.detachment_supervisors WHERE detachment_id = OLD.detachment_id AND position = 'Security Assistant');
      END IF;
      IF NEW.detachment_id IS NOT NULL THEN
        INSERT INTO public.sa_store_assignments (sa_id, store_id)
        SELECT ds.employee_id, NEW.id FROM public.detachment_supervisors ds
        WHERE ds.detachment_id = NEW.detachment_id AND ds.position = 'Security Assistant'
        ON CONFLICT (sa_id, store_id) DO NOTHING;
      END IF;
    END IF;
    RETURN NEW;
  END IF;
  RETURN NULL;
END $fn$;
CREATE TRIGGER trg_sync_sa_store_assignments_store AFTER INSERT OR UPDATE OF detachment_id ON public.stores
  FOR EACH ROW EXECUTE FUNCTION public.sync_sa_store_assignments_on_store_change();

-- whole-world fingerprint (ids included): the "nothing changed" check of every abort and rerun arm
CREATE FUNCTION public.full_fp() RETURNS text LANGUAGE sql STABLE AS $$
  SELECT md5(concat_ws('#',
    (SELECT coalesce(string_agg(t::text, ',' ORDER BY t::text), '') FROM public.stores t),
    (SELECT coalesce(string_agg(t::text, ',' ORDER BY t::text), '') FROM public.sa_store_assignments t),
    (SELECT coalesce(string_agg(t::text, ',' ORDER BY t::text), '') FROM public.dtr_entries t),
    (SELECT coalesce(string_agg(t::text, ',' ORDER BY t::text), '') FROM public.guard_uirs t),
    (SELECT coalesce(string_agg(t::text, ',' ORDER BY t::text), '') FROM public.detachments t))) $$;
-- fingerprint of the stores the migration must never touch: the real store, 'Camarin', and every store outside the 9 and the duplicate
CREATE FUNCTION public.untouched_fp() RETURNS text LANGUAGE sql STABLE AS $$
  SELECT md5(concat_ws('#',
    (SELECT coalesce(string_agg(t::text, ',' ORDER BY t::text), '') FROM public.stores t
      WHERE t.id <> '${DUP}' AND t.id NOT IN (SELECT store_id FROM public.pairs)),
    (SELECT coalesce(string_agg(t::text, ',' ORDER BY t::text), '') FROM public.sa_store_assignments t
      WHERE t.store_id <> '${DUP}' AND t.store_id NOT IN (SELECT store_id FROM public.pairs)))) $$;

-- the 9 approved pairs (store unlinked, detachment exists, same client)
INSERT INTO public.pairs (store_id, det_id, sa_id, row_id) VALUES ${PAIRS.map(([s, d, a, r]) => `('${s}', '${d}', '${a}', '${r}')`).join(', ')};
INSERT INTO public.detachments (id, name, client_id)
  SELECT det_id, 'Pair detachment ' || row_number() OVER (ORDER BY store_id), '${C1}' FROM public.pairs;
INSERT INTO public.stores (id, name, client_id, detachment_id)
  SELECT store_id, 'Pair store ' || row_number() OVER (ORDER BY store_id), '${C1}', NULL FROM public.pairs;
-- every approved store has exactly ONE assignment, its pinned SA; pair 1's pinned SA is X, who supervises its detachment; Y supervises that detachment only
INSERT INTO public.sa_store_assignments (id, sa_id, store_id) SELECT row_id, sa_id, store_id FROM public.pairs;
INSERT INTO public.detachment_supervisors (detachment_id, employee_id, position) VALUES
  ('${PAIRS[0][1]}', '${X}', 'Security Assistant'), ('${PAIRS[0][1]}', '${Y}', 'Security Assistant');
-- a store outside the list, linked elsewhere (decoy)
INSERT INTO public.detachments (id, name, client_id) VALUES ('${FOREIGN_DET}', 'Foreign detachment', '${C1}'), ('${REAL_DET}', 'McDo Primark Camarin', '${C2}');
INSERT INTO public.stores (id, name, client_id, detachment_id) VALUES ('${FOREIGN_STORE}', 'Store linked elsewhere', '${C1}', '${FOREIGN_DET}');

-- the Camarin world: the REAL store (linked), the DUPLICATE (unlinked, same client, 1 SA that is also on the real store), the separate 'Camarin' store
INSERT INTO public.stores (id, name, client_id, detachment_id) VALUES
  ('${REAL}', 'McDo Primark Camarin', '${C2}', '${REAL_DET}'),
  ('${DUP}', 'Primark Camarin', '${C2}', NULL),
  ('${CAMARIN}', 'Camarin', '${C2}', NULL);
INSERT INTO public.sa_store_assignments (id, sa_id, store_id) VALUES (gen_random_uuid(), '${SA_A}', '${REAL}'), (gen_random_uuid(), '${SA_B}', '${REAL}'), ('${DUP_ROW}', '${SA_A}', '${DUP}'), (gen_random_uuid(), '${SA_A}', '${CAMARIN}');
INSERT INTO public.dtr_entries (store_id) VALUES ('${REAL}'), ('${CAMARIN}');   -- rows that belong to the stores that must stay
INSERT INTO public.guard_uirs (store_id) VALUES ('${REAL}');
`

// ---- helpers ----
const snap = `DELETE FROM public.snap; INSERT INTO public.snap VALUES ('full', public.full_fp()), ('untouched', public.untouched_fp());`
const abort = (block, needle) => `DO $w$ BEGIN
  BEGIN
    EXECUTE $mig$${block}$mig$;
    RAISE EXCEPTION 'SQLARMS: the block did not abort';
  EXCEPTION WHEN OTHERS THEN
    IF SQLERRM NOT LIKE '%${needle}%' THEN RAISE; END IF;
  END;
END $w$;`
const unchanged = (label) => assert(`public.full_fp() = (SELECT v FROM public.snap WHERE k = 'full')`, `${label}: the world changed although the block aborted`)
const count = (sql) => `(SELECT count(*) FROM ${sql})`

const linkedAll = assert(`${count('public.stores s JOIN public.pairs p ON p.store_id = s.id AND s.detachment_id = p.det_id')} = 9`, 'not all 9 stores linked')
const dupGone = assert(`${count(`public.stores WHERE id = '${DUP}'`)} = 0`, 'the duplicate store is still there')
  + assert(`${count(`public.sa_store_assignments WHERE store_id = '${DUP}'`)} = 0`, 'the duplicate SA row is still there')
const realUntouched = assert(`public.untouched_fp() = (SELECT v FROM public.snap WHERE k = 'untouched')`, 'the real store / Camarin / a decoy changed')
  + assert(`${count(`public.stores WHERE id IN ('${REAL}', '${CAMARIN}')`)} = 2`, 'the real store or Camarin is gone')
  + assert(`${count(`public.sa_store_assignments WHERE store_id = '${REAL}'`)} = 2`, 'the real store lost an SA')

const arm = (name, o) => ({ name, ...o, setup: (o.setup ?? '') + '\n' + snap })
const APPLY = MIG

// the pre-apply snapshot the restore consumes (what the controller exports read-only before the apply)
const manifestSetup = `CREATE TABLE public.snap_assign AS SELECT id, sa_id, store_id FROM public.sa_store_assignments WHERE store_id IN (SELECT store_id FROM public.pairs);
  CREATE TABLE public.snap_dup AS SELECT to_jsonb(s)::text AS j FROM public.stores s WHERE id = '${DUP}';
  SELECT set_config('app.sa_links_manifest', jsonb_build_object(
    'sa_store_assignments', (SELECT jsonb_agg(to_jsonb(a)) FROM public.sa_store_assignments a WHERE a.store_id IN (SELECT store_id FROM public.pairs)),
    'duplicate_store', (SELECT to_jsonb(s) FROM public.stores s WHERE s.id = '${DUP}'),
    'duplicate_assignments', (SELECT jsonb_agg(to_jsonb(a)) FROM public.sa_store_assignments a WHERE a.store_id = '${DUP}'))::text, false);`

// rewrite the manifest session setting: `expr` is evaluated with m = the current manifest
const tamper = (expr) => `DO $t$ DECLARE m jsonb := current_setting('app.sa_links_manifest')::jsonb; BEGIN PERFORM set_config('app.sa_links_manifest', (${expr})::text, false); END $t$;`

export default {
  fixture,
  payload: APPLY,
  arms: [
    // =========================== fresh apply / rerun ===========================
    arm('FRESH: 9 stores linked, the duplicate store and its SA row gone, real store / Camarin / decoys byte-identical', {
      check: linkedAll + dupGone + realUntouched
        + assert(`(SELECT detachment_id FROM public.stores WHERE id = '${FOREIGN_STORE}') = '${FOREIGN_DET}'`, 'the foreign-linked store changed'), expect: 'pass' }),
    arm('FRESH: the link trigger gave SA Y pair 1\'s store, X kept (the assignment widening the header describes)', {
      check: assert(`${count(`public.sa_store_assignments WHERE store_id = '${PAIRS[0][0]}' AND sa_id IN ('${X}', '${Y}')`)} = 2 AND ${count(`public.sa_store_assignments WHERE store_id = '${PAIRS[0][0]}'`)} = 2`, 'assignment set of pair 1 is not {X, Y}'), expect: 'pass' }),
    arm('RERUN: the whole migration applied twice changes nothing on the second run', {
      setup: `${APPLY}\n${linkedAll}${dupGone}`,
      check: unchanged('rerun') + linkedAll + dupGone, expect: 'pass' }),
    arm('RERUN of block 2 after the duplicate is gone is a no-op even when the real store has since changed', {
      setup: `${B2}\nUPDATE public.stores SET name = 'McDo Primark Camarin (renamed)' WHERE id = '${REAL}';`,
      payload: B2, check: unchanged('block 2 rerun') + dupGone, expect: 'pass' }),

    // =========================== block 1 aborts ===========================
    arm('1 PARTIALLY LINKED (one store pre-linked to its own detachment) aborts, nothing changed', {
      setup: `UPDATE public.stores SET detachment_id = '${PAIRS[5][1]}' WHERE id = '${PAIRS[5][0]}';`,
      payload: abort(B1, 'mixed or conflicting state'), check: unchanged('1 partial'), expect: 'pass' }),
    arm('1 CONFLICT: one approved store is linked to ANOTHER detachment aborts', {
      setup: `UPDATE public.stores SET detachment_id = '${FOREIGN_DET}' WHERE id = '${PAIRS[7][0]}';`,
      payload: abort(B1, 'mixed or conflicting state'), check: unchanged('1 other detachment'), expect: 'pass' }),
    arm('1 ONE STORE PER DETACHMENT: a store OUTSIDE the list already linked to a target detachment aborts', {
      setup: `UPDATE public.stores SET detachment_id = '${PAIRS[3][1]}' WHERE id = '${FOREIGN_STORE}';`,
      payload: abort(B1, 'outside the approved list is already linked'), check: unchanged('1 foreign link'), expect: 'pass' }),
    arm('1 CLIENT MISMATCH (both clients known, different) aborts', {
      setup: `UPDATE public.stores SET client_id = '${C2}' WHERE id = '${PAIRS[2][0]}';`,
      payload: abort(B1, 'client mismatch'), check: unchanged('1 client mismatch'), expect: 'pass' }),
    arm('1 an INACTIVE store aborts', {
      setup: `UPDATE public.stores SET status = 'inactive' WHERE id = '${PAIRS[4][0]}';`,
      payload: abort(B1, 'is not active'), check: unchanged('1 inactive'), expect: 'pass' }),
    arm('1 an approved store with NO SA assignment aborts on the ORIGINAL path (an apply the restore could not undo)', {
      setup: `DELETE FROM public.sa_store_assignments WHERE store_id = '${PAIRS[6][0]}';`,
      payload: abort(B1, 'does not hold exactly its expected SA'), check: unchanged('1 store without sa'), expect: 'pass' }),
    arm('1 an approved store with TWO SA rows aborts (the unlink trigger would delete a row nobody exported)', {
      setup: `INSERT INTO public.sa_store_assignments (sa_id, store_id) VALUES ('${SA_B}', '${PAIRS[6][0]}');`,
      payload: abort(B1, 'does not hold exactly its expected SA'), check: unchanged('1 store with two sa'), expect: 'pass' }),
    arm('1 an approved store whose SINGLE SA is another person (X -> Y swap after the snapshot, both supervise the target) aborts: a count of one cannot tell', {
      setup: `UPDATE public.sa_store_assignments SET sa_id = '${Y}' WHERE store_id = '${PAIRS[0][0]}';`,
      payload: abort(B1, 'does not hold exactly its expected SA'), check: unchanged('1 swapped sa'), expect: 'pass' }),
    arm('1 a missing approved store aborts (partial presence is never half-applied)', {
      setup: `DELETE FROM public.stores WHERE id = '${PAIRS[1][0]}';`,
      payload: abort(B1, 'approved stores exist'), check: unchanged('1 missing store'), expect: 'pass' }),

    // =========================== block 2 aborts ===========================
    arm('2 the duplicate has a DTR row: aborts, the store and the row stay (a delete would orphan real data)', {
      setup: `INSERT INTO public.dtr_entries (store_id) VALUES ('${DUP}');`,
      payload: abort(B2, 'references the duplicate store'), check: unchanged('2 dtr row'), expect: 'pass' }),
    arm('2 the duplicate has a guard_uirs row (FK is ON DELETE SET NULL, which would silently null it): aborts', {
      setup: `INSERT INTO public.guard_uirs (store_id) VALUES ('${DUP}');`,
      payload: abort(B2, 'references the duplicate store'), check: unchanged('2 uir row'), expect: 'pass' }),
    arm('2 a table ADDED LATER that references stores and holds a row for the duplicate aborts (FKs come from pg_constraint, not a list)', {
      setup: `CREATE TABLE public.later_tbl (id serial PRIMARY KEY, store_id uuid REFERENCES public.stores(id)); INSERT INTO public.later_tbl (store_id) VALUES ('${DUP}');`,
      payload: abort(B2, 'later_tbl'), check: unchanged('2 later table'), expect: 'pass' }),
    arm('2 a COMPOSITE foreign key to stores aborts (cannot be judged column by column)', {
      setup: `ALTER TABLE public.stores ADD UNIQUE (id, client_id);
        CREATE TABLE public.comp_tbl (a uuid, b uuid, FOREIGN KEY (a, b) REFERENCES public.stores (id, client_id));`,
      payload: abort(B2, 'composite foreign key'), check: unchanged('2 composite'), expect: 'pass' }),
    arm('2 the duplicate\'s pinned SA is NOT on the real store aborts (deleting would drop that SA\'s only access)', {
      setup: `DELETE FROM public.sa_store_assignments WHERE store_id = '${REAL}' AND sa_id = '${SA_A}';`,   // the duplicate still holds exactly its pinned SA
      payload: abort(B2, 'is not on the real store'), check: unchanged('2 extra sa'), expect: 'pass' }),
    arm('2 the duplicate\'s SINGLE SA is another person who is ALSO on the real store aborts (a count of one and the real-store check both pass)', {
      setup: `INSERT INTO public.sa_store_assignments (sa_id, store_id) VALUES ('${Y}', '${REAL}'); UPDATE public.sa_store_assignments SET sa_id = '${Y}' WHERE store_id = '${DUP}';`,
      payload: abort(B2, 'does not hold exactly its expected SA'), check: unchanged('2 swapped dup sa'), expect: 'pass' }),
    arm('2 the duplicate is linked to a detachment aborts', {
      setup: `UPDATE public.stores SET detachment_id = '${FOREIGN_DET}' WHERE id = '${DUP}';`,
      payload: abort(B2, 'linked to a detachment'), check: unchanged('2 linked dup'), expect: 'pass' }),
    arm('2 the duplicate exists but the REAL store is gone aborts', {
      setup: `DELETE FROM public.guard_uirs; DELETE FROM public.dtr_entries; DELETE FROM public.sa_store_assignments WHERE store_id = '${REAL}'; DELETE FROM public.stores WHERE id = '${REAL}';`,
      payload: abort(B2, 'the real store does not exist'), check: unchanged('2 real missing'), expect: 'pass' }),
    arm('2 the duplicate was repurposed for ANOTHER client (still unlinked, same name, its SA kept) aborts: the delete never runs on an unverified row', {
      setup: `UPDATE public.stores SET client_id = '${C1}' WHERE id = '${DUP}';`,
      payload: abort(B2, 'is not the approved duplicate'), check: unchanged('2 repurposed dup'), expect: 'pass' }),
    arm('2 BOTH Camarin stores have a NULL client (unknown is not "same client") aborts: the delete never runs with the client unverified', {
      setup: `UPDATE public.stores SET client_id = NULL WHERE id IN ('${DUP}', '${REAL}');`,
      payload: abort(B2, 'is not the approved duplicate'), check: unchanged('2 null clients'), expect: 'pass' }),
    arm('2 the duplicate has NO SA row (the restore would refuse its manifest) aborts', {
      setup: `DELETE FROM public.sa_store_assignments WHERE store_id = '${DUP}';`,
      payload: abort(B2, 'does not hold exactly its expected SA'), check: unchanged('2 no dup sa'), expect: 'pass' }),
    arm('2 the duplicate has TWO SA rows (both on the real store) aborts: the second row would be deleted and never restorable', {
      setup: `INSERT INTO public.sa_store_assignments (sa_id, store_id) VALUES ('${SA_B}', '${DUP}');`,
      payload: abort(B2, 'does not hold exactly its expected SA'), check: unchanged('2 two dup sa'), expect: 'pass' }),
    arm('2 pre-fix: without the migration the duplicate is still there (the fixture is faithful to the bug)', {
      payload: '', check: dupGone, expectError: 'the duplicate store is still there' }),
    arm('1 pre-fix: without the migration no store is linked (fixture is faithful)', {
      payload: '', check: linkedAll, expectError: 'not all 9 stores linked' }),

    // =========================== RESTORE ===========================
    arm('RESTORE: apply, run the committed restore: 9 stores unlinked, X kept, Y removed, assignment set = snapshot, duplicate row + SA row back as captured; 2nd run changes nothing; a re-apply of the migration on the restored database succeeds', {
      setup: manifestSetup,
      inject: `${linkedAll}${dupGone}
        ${assert(`${count(`public.sa_store_assignments WHERE sa_id = '${Y}'`)} = 1`, 'precondition: Y did not gain pair 1')}
        ${RESTORE}`,
      check: `${assert(`${count('public.stores s JOIN public.pairs p ON p.store_id = s.id WHERE s.detachment_id IS NULL')} = 9`, 'a store is still linked after the restore')}
        ${assert(`${count(`public.sa_store_assignments WHERE sa_id = '${X}' AND store_id = '${PAIRS[0][0]}'`)} = 1`, 'X lost the pre-apply assignment the unlink trigger deleted')}
        ${assert(`${count(`public.sa_store_assignments WHERE sa_id = '${Y}'`)} = 0`, 'Y still holds the assignment the link added')}
        ${assert(`NOT EXISTS (SELECT sa_id, store_id FROM public.sa_store_assignments WHERE store_id IN (SELECT store_id FROM public.pairs) EXCEPT SELECT sa_id, store_id FROM public.snap_assign)
                  AND NOT EXISTS (SELECT sa_id, store_id FROM public.snap_assign EXCEPT SELECT sa_id, store_id FROM public.sa_store_assignments)`, 'assignment set differs from the pre-apply snapshot')}
        ${assert(`(SELECT to_jsonb(s)::text FROM public.stores s WHERE s.id = '${DUP}') = (SELECT j FROM public.snap_dup)`, 'the duplicate store row is not back as captured')}
        ${assert(`${count(`public.sa_store_assignments WHERE store_id = '${DUP}' AND sa_id = '${SA_A}'`)} = 1`, 'the duplicate SA row is not back')}
        ${assert(`NOT EXISTS (SELECT id FROM public.sa_store_assignments WHERE store_id IN (SELECT store_id FROM public.pairs) EXCEPT SELECT id FROM public.snap_assign)
                  AND NOT EXISTS (SELECT id FROM public.snap_assign EXCEPT SELECT id FROM public.sa_store_assignments)`, 'a restored assignment row has another id than before the apply')}
        ${realUntouched}
        SELECT set_config('x.fp', public.full_fp(), false);
        ${RESTORE}
        ${assert(`public.full_fp() = current_setting('x.fp')`, 'a SECOND restore run changed something')}
        ${APPLY}
        ${linkedAll}${dupGone}`,
      expect: 'pass' }),
    arm('RESTORE control: a BARE unlink loses X\'s pre-apply assignment (why the script exists)', {
      inject: `UPDATE public.stores SET detachment_id = NULL WHERE id = '${PAIRS[0][0]}';`,
      check: assert(`${count(`public.sa_store_assignments WHERE sa_id = '${X}' AND store_id = '${PAIRS[0][0]}'`)} = 1`, 'X lost its assignment'),
      expectError: 'X lost its assignment' }),
    arm('RESTORE leaves a store that has since moved to another detachment alone', {
      setup: manifestSetup,
      inject: `UPDATE public.stores SET detachment_id = '${FOREIGN_DET}' WHERE id = '${PAIRS[2][0]}';\n${RESTORE}`,
      check: assert(`(SELECT detachment_id FROM public.stores WHERE id = '${PAIRS[2][0]}') = '${FOREIGN_DET}'`, 'the restore touched a store linked elsewhere'), expect: 'pass' }),
    arm('RESTORE refuses a missing manifest and changes nothing', {
      payload: '', inject: '',
      check: abort(RESTORE, 'manifest setting app.sa_links_manifest is missing') + unchanged('restore no manifest'), expect: 'pass' }),

    arm('RESTORE refuses a truncated manifest (a store of the 9 without any assignment) and changes nothing (it would strip that store of every SA)', {
      setup: manifestSetup,
      inject: `${tamper(`jsonb_set(m, '{sa_store_assignments}', coalesce((SELECT jsonb_agg(e) FROM jsonb_array_elements(m -> 'sa_store_assignments') e WHERE e ->> 'store_id' <> '${PAIRS[4][0]}'), '[]'::jsonb))`)}
        SELECT set_config('x.fp', public.full_fp(), false);`,
      check: abort(RESTORE, 'exactly one assignment for each of the 9 stores') + assert(`public.full_fp() = current_setting('x.fp')`, 'truncated manifest: the world changed'), expect: 'pass' }),
    arm('RESTORE refuses a duplicate_assignments row on ANOTHER store (it would grant that SA a store the duplicate never had) and changes nothing', {
      setup: manifestSetup,
      inject: `${tamper(`jsonb_set(m, '{duplicate_assignments,0,store_id}', to_jsonb('${FOREIGN_STORE}'::text))`)}
        SELECT set_config('x.fp', public.full_fp(), false);`,
      check: abort(RESTORE, 'is not on the duplicate store') + assert(`public.full_fp() = current_setting('x.fp')`, 'wrong-store duplicate row: the world changed'), expect: 'pass' }),
    arm('RESTORE refuses an EMPTY duplicate_assignments (it would recreate the duplicate without its SA) and changes nothing', {
      setup: manifestSetup,
      inject: `${tamper(`jsonb_set(m, '{duplicate_assignments}', '[]'::jsonb)`)}
        SELECT set_config('x.fp', public.full_fp(), false);`,
      check: abort(RESTORE, 'duplicate_assignments does not have exactly one row') + assert(`public.full_fp() = current_setting('x.fp')`, 'empty duplicate_assignments: the world changed'), expect: 'pass' }),
    arm('RESTORE refuses TWO duplicate_assignments rows (one the migration never lets through) and changes nothing', {
      setup: manifestSetup,
      inject: `${tamper(`jsonb_set(m, '{duplicate_assignments}', (m -> 'duplicate_assignments') || (m -> 'duplicate_assignments'))`)}
        SELECT set_config('x.fp', public.full_fp(), false);`,
      check: abort(RESTORE, 'duplicate_assignments does not have exactly one row') + assert(`public.full_fp() = current_setting('x.fp')`, 'two duplicate_assignments rows: the world changed'), expect: 'pass' }),
    arm('RESTORE refuses TWO manifest rows for one store (a padded export) and changes nothing', {
      setup: manifestSetup,
      inject: `${tamper(`jsonb_set(m, '{sa_store_assignments}', (m -> 'sa_store_assignments') || jsonb_build_array(jsonb_set(m -> 'sa_store_assignments' -> 0, '{sa_id}', to_jsonb('${SA_B}'::text))))`)}
        SELECT set_config('x.fp', public.full_fp(), false);`,
      check: abort(RESTORE, 'exactly one assignment for each of the 9 stores') + assert(`public.full_fp() = current_setting('x.fp')`, 'two rows for a store: the world changed'), expect: 'pass' }),
    arm('RESTORE refuses a manifest row whose SA is not the pinned one (a snapshot of Y for pair 1\'s store) and changes nothing', {
      setup: manifestSetup,
      inject: `${tamper(`jsonb_set(m, '{sa_store_assignments}', (SELECT jsonb_agg(CASE WHEN e ->> 'store_id' = '${PAIRS[0][0]}' THEN jsonb_set(e, '{sa_id}', to_jsonb('${Y}'::text)) ELSE e END) FROM jsonb_array_elements(m -> 'sa_store_assignments') e))`)}
        SELECT set_config('x.fp', public.full_fp(), false);`,
      check: abort(RESTORE, 'is not the expected SA of its store') + assert(`public.full_fp() = current_setting('x.fp')`, 'unpinned manifest SA: the world changed'), expect: 'pass' }),
    arm('RESTORE refuses a duplicate_assignments row for another SA than the pinned one and changes nothing', {
      setup: manifestSetup,
      inject: `${tamper(`jsonb_set(m, '{duplicate_assignments,0,sa_id}', to_jsonb('${Y}'::text))`)}
        SELECT set_config('x.fp', public.full_fp(), false);`,
      check: abort(RESTORE, 'is not the expected SA of the duplicate') + assert(`public.full_fp() = current_setting('x.fp')`, 'unpinned duplicate SA: the world changed'), expect: 'pass' }),
    arm('RESTORE refuses to re-grant an assignment revoked since the apply (supervisor X removed, mirror trigger revoked X on pair 1) and changes nothing', {
      setup: manifestSetup,
      inject: `DELETE FROM public.detachment_supervisors WHERE employee_id = '${X}';
        DELETE FROM public.sa_store_assignments WHERE sa_id = '${X}' AND store_id = '${PAIRS[0][0]}';
        SELECT set_config('x.fp', public.full_fp(), false);`,
      check: abort(RESTORE, 'reconcile first') + assert(`public.full_fp() = current_setting('x.fp')`, 'drift: the world changed'), expect: 'pass' }),

    // =========================== off production ===========================
    arm('OFF-PROD: an empty database skips both blocks (no error, nothing created)', {
      setup: `TRUNCATE public.guard_uirs, public.dtr_entries, public.sa_store_assignments, public.detachment_supervisors, public.stores, public.detachments, public.pairs;`,
      check: assert(`${count('public.stores')} = 0`, 'off-prod: rows appeared'), expect: 'pass' }),
  ],
}
