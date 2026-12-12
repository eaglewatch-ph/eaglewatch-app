// replay-ok: Disposable SQL test fixture with synthetic rows (the real migration's prod-keyed UUIDs name rows that exist only in this throwaway database).
// Arms for PR B migration B (supabase/migrations/20261219100100_mcdo_guiguinto_retag_and_store_links.sql, plan Task 9 + Revision 3 #2, #3, #7, #9):
//   item 23  McDo Guiguinto retag      ORIGINAL -> repaired (counts 62/32, decoys byte-identical), ORIGINAL + growth (64/33), COMPLETED rerun = no write,
//                                      COMPLETED-then-damaged -> abort, extra earlier key / confirmed / manually edited / third detachment / partial -> abort,
//                                      closed period (target batch or wrong batch) and DAR-owned dates -> abort, DTR re-derivation that leaves a key behind ->
//                                      the date-keyed fallback repairs it, a side effect on a cell outside the manifest -> abort.
//   item 24  33 store links            ORIGINAL -> linked (the 3 (Unguarded) stores stay unlinked), COMPLETED = no-op, mixed / foreign link / duplicate
//                                      detachment / client mismatch / inactive store / (Unguarded) marker -> abort, and the committed RESTORE script
//                                      (docs/runbooks/2026-12-19-pr-b-store-links-restore.sql) on the overlapping-SA fixture.
//   item 9c  4 slot + 13 history rows  phone typed into the name -> moved as typed, name NULL; COMPLETED no-op; mixed / changed -> abort.
//   off-prod an empty database skips every block.
// THE FIXTURE is the PRE-migration world on a SYNTHETIC mini-schema (only the columns the migration touches). The two triggers the plan names are modelled:
//   - model_rederive (AFTER UPDATE on guard_soundoffs): like rederive_dtr_cell it deletes the guard's source='soundoff', not-manually-edited cell of the date and
//     re-creates it from the live sound-offs (so cell ids change and a confirmed cell would be re-created unconfirmed);
//   - sync_sa_store_assignments_on_store_change: the REAL body (20260513004000), retyped.
// The migration's embedded ids, dates and pairs are PARSED out of the real file (so the arm cannot drift from it); the transcription against the production
// lists was checked separately (plan Task 9 hand-off). ABORT arms run the block inside a savepoint (`abort()`), so the check after it can prove "nothing changed".
import fs from 'node:fs'
import { id, asPostgres, assert, slice } from './lib/kit.mjs'

const MIG_FILE = 'supabase/migrations/20261219100100_mcdo_guiguinto_retag_and_store_links.sql'
const RESTORE_FILE = 'docs/runbooks/2026-12-19-pr-b-store-links-restore.sql'
const MIG = fs.readFileSync(MIG_FILE, 'utf8')
// the executable part of the restore script (its header comments stay out of the arm's SQL); kit.slice reads it at import, which the arms trace needs
const RESTORE = slice(RESTORE_FILE, 'do $r$', '$r$;')
const BLOCKS = MIG.split(/^(?=do \$b\$)/m)   // [0] header, [1] item 23, [2] item 24, [3] slots, [4] history
if (BLOCKS.length !== 5) throw new Error(`expected 4 DO blocks in ${MIG_FILE}, found ${BLOCKS.length - 1}`)
const [, B23, B24, B_SLOTS, B_HIST] = BLOCKS

const uuidConst = (name) => {
  const m = B23.match(new RegExp(`${name}\\s+constant uuid := '([0-9a-f-]{36})'`))
  if (!m) throw new Error(`constant ${name} not found in block 1`)
  return m[1]
}
const G = uuidConst('c_guard'), S = uuidConst('c_store'), T = uuidConst('c_target'), W1 = uuidConst('c_wrong1'), W2 = uuidConst('c_wrong2')
const KEYS = [...B23.slice(B23.indexOf('c_keys constant'), B23.indexOf(']::date[]')).matchAll(/'(\d{4}-\d{2}-\d{2})'/g)].map((m) => m[1])
if (KEYS.length !== 32) throw new Error(`expected 32 embedded keys, found ${KEYS.length}`)
const KEYS_W1 = KEYS.slice(0, 12), KEYS_W2 = KEYS.slice(12)
const PAIRS = [...B24.matchAll(/\('([0-9a-f-]{36})', '([0-9a-f-]{36})'\)/g)].map((m) => [m[1], m[2]])
if (PAIRS.length !== 33) throw new Error(`expected 33 store pairs, found ${PAIRS.length}`)
const rowsOf = (blk) => [...blk.matchAll(/\('([0-9a-f-]{36})', '(\d{4})', (\d+)\)/g)].map((m) => ({ id: m[1], last4: m[2], nd: Number(m[3]) }))
const SLOTS = rowsOf(B_SLOTS), HIST = rowsOf(B_HIST)
if (SLOTS.length !== 4 || HIST.length !== 13) throw new Error('expected 4 slot rows and 13 history rows')

// ---- ids of everything that is NOT in the migration ----
const D3 = id(701)              // an unrelated third detachment
const S2 = id(702)              // another store of the same guard
const G2 = id(703)              // a second guard at the same store
const X = id(902), Y = id(903), SA1 = id(901)   // SAs: X assigned to pair 1's store AND supervises its detachment; Y supervises that detachment only
const UNG = [id(711), id(712), id(713)], UNG_DET = [id(721), id(722), id(723)]   // the three (Unguarded) stores: NOT in the approved list
const FOREIGN_STORE = id(714), FOREIGN_DET = id(724)
const BATCH_W2 = id(801), BATCH_T = id(802), BATCH_W1 = id(803)
const C1 = id(1001), C2 = id(1002), C3 = id(1003)

// ---- synthetic phone-in-name values: digits are '9' + zeros + the real last 4 (never a real number) ----
const digitsOf = (r) => '9'.padEnd(r.nd - 4, '0') + r.last4
const typed = (r, i) => (i === 0 ? `${digitsOf(r).slice(0, 4)} ${digitsOf(r).slice(4, 7)} ${digitsOf(r).slice(7)}` : digitsOf(r))   // row 0 is typed with spaces
const q = (s) => `'${String(s).replace(/'/g, "''")}'`

const soundoffRows = []
const so = (guard, store, det, d, type, hhmm) => soundoffRows.push(`('${guard}', '${store}', '${det}', '${type}', '${d} ${hhmm}+08')`)
KEYS_W1.forEach((d) => { so(G, S, W1, d, 'start', '08:00:00'); so(G, S, W1, d, 'end', '17:00:00') })                       // 24
KEYS_W2.forEach((d, i) => { so(G, S, W2, d, 'start', '08:00:00'); if (i >= 2) so(G, S, W2, d, 'end', '17:00:00') })          // 38
const cellRows = [...KEYS_W1.map((d) => `('${G}', '${S}', '${d}', '${W1}')`), ...KEYS_W2.map((d) => `('${G}', '${S}', '${d}', '${W2}')`)]

const fixture = `
CREATE TABLE public.detachments (id uuid PRIMARY KEY, name text NOT NULL, client_id uuid, batch_id uuid);
CREATE TABLE public.employees (id uuid PRIMARY KEY, detachment_id uuid);
CREATE TABLE public.stores (id uuid PRIMARY KEY, name text NOT NULL, client_id uuid, status text NOT NULL DEFAULT 'active', detachment_id uuid);
CREATE TABLE public.guard_soundoffs (id uuid PRIMARY KEY DEFAULT gen_random_uuid(), guard_id uuid NOT NULL, store_id uuid, detachment_id uuid,
  type text NOT NULL, submitted_at timestamptz NOT NULL, deleted_at timestamptz);
CREATE TABLE public.dtr_entries (id uuid PRIMARY KEY DEFAULT gen_random_uuid(), guard_id uuid NOT NULL, store_id uuid, work_date date NOT NULL, detachment_id uuid,
  source text NOT NULL DEFAULT 'soundoff', status text NOT NULL DEFAULT 'present', time_in timestamptz, time_out timestamptz,
  confirmed_at timestamptz, confirmed_by uuid, manually_edited_at timestamptz, UNIQUE (guard_id, work_date));
CREATE TABLE public.payroll_periods (id uuid PRIMARY KEY DEFAULT gen_random_uuid(), batch_id uuid NOT NULL, status text NOT NULL, start_date date NOT NULL, end_date date NOT NULL);
CREATE TABLE public.sa_store_assignments (id uuid PRIMARY KEY DEFAULT gen_random_uuid(), sa_id uuid NOT NULL, store_id uuid NOT NULL, UNIQUE (sa_id, store_id));
CREATE TABLE public.detachment_supervisors (id uuid PRIMARY KEY DEFAULT gen_random_uuid(), detachment_id uuid NOT NULL, employee_id uuid NOT NULL, position text);
CREATE TABLE public.dar_owned (detachment_id uuid NOT NULL, work_date date NOT NULL);   -- stands in for detachments.dar_owns_hours_from + history
CREATE TABLE public.branch_guard_slots (id uuid PRIMARY KEY, detachment_id uuid NOT NULL, slot_number int NOT NULL, guard_name text, guard_phone text, employee_id uuid, updated_at timestamptz);
CREATE TABLE public.guard_slot_history (id uuid PRIMARY KEY, detachment_id uuid NOT NULL, slot_number int NOT NULL, action text NOT NULL DEFAULT 'save',
  old_guard_name text, old_guard_phone text, new_guard_name text, new_guard_phone text);
CREATE TABLE public.pairs (store_id uuid PRIMARY KEY, det_id uuid NOT NULL);   -- arm bookkeeping: the 33 approved pairs
CREATE TABLE public.snap (k text PRIMARY KEY, v text NOT NULL);

CREATE FUNCTION public.dar_owns_hours(p_detachment_id uuid, p_work_date date) RETURNS boolean LANGUAGE sql STABLE
  AS $$ SELECT EXISTS (SELECT 1 FROM public.dar_owned o WHERE o.detachment_id = p_detachment_id AND o.work_date = p_work_date) $$;

-- model of rederive_dtr_cell + apply_soundoff_to_dtr (the real pair deletes the plain soundoff cell of the date and re-creates it from the live sound-offs)
CREATE FUNCTION public.model_rederive() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE d date := (NEW.submitted_at AT TIME ZONE 'Asia/Manila')::date;
BEGIN
  DELETE FROM public.dtr_entries WHERE guard_id = NEW.guard_id AND work_date = d AND source = 'soundoff' AND manually_edited_at IS NULL
     AND NOT public.dar_owns_hours(detachment_id, work_date);
  INSERT INTO public.dtr_entries (guard_id, store_id, work_date, detachment_id, source)
    SELECT g.guard_id, g.store_id, d, g.detachment_id, 'soundoff' FROM public.guard_soundoffs g
     WHERE g.guard_id = NEW.guard_id AND g.deleted_at IS NULL AND (g.submitted_at AT TIME ZONE 'Asia/Manila')::date = d
     ORDER BY g.submitted_at LIMIT 1
    ON CONFLICT (guard_id, work_date) DO NOTHING;
  RETURN NEW;
END $$;
CREATE TRIGGER model_rederive_trg AFTER UPDATE ON public.guard_soundoffs FOR EACH ROW
  WHEN (OLD.detachment_id IS DISTINCT FROM NEW.detachment_id) EXECUTE FUNCTION public.model_rederive();

-- the REAL sync_sa_store_assignments_on_store_change body (20260513004000)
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

-- content fingerprint of one guard's DTR cells outside a set of dates (same columns as the migration's), and a whole-world fingerprint (ids included)
CREATE FUNCTION public.fp(p_guard uuid, p_excl date[]) RETURNS text LANGUAGE sql STABLE AS $$
  SELECT md5(coalesce(string_agg(concat_ws('|', d.work_date::text, coalesce(d.store_id::text, ''), coalesce(d.detachment_id::text, ''), coalesce(d.time_in::text, ''),
    coalesce(d.time_out::text, ''), coalesce(d.confirmed_at::text, ''), coalesce(d.manually_edited_at::text, ''), d.source, d.status), ',' ORDER BY d.work_date), ''))
  FROM public.dtr_entries d WHERE d.guard_id = p_guard AND NOT (d.work_date = ANY (p_excl)) $$;
CREATE FUNCTION public.full_fp() RETURNS text LANGUAGE sql STABLE AS $$
  SELECT md5(concat_ws('#',
    (SELECT coalesce(string_agg(t::text, ',' ORDER BY t::text), '') FROM public.dtr_entries t),
    (SELECT coalesce(string_agg(t::text, ',' ORDER BY t::text), '') FROM public.guard_soundoffs t),
    (SELECT coalesce(string_agg(t::text, ',' ORDER BY t::text), '') FROM public.employees t),
    (SELECT coalesce(string_agg(t::text, ',' ORDER BY t::text), '') FROM public.stores t),
    (SELECT coalesce(string_agg(t::text, ',' ORDER BY t::text), '') FROM public.sa_store_assignments t),
    (SELECT coalesce(string_agg(t::text, ',' ORDER BY t::text), '') FROM public.branch_guard_slots t),
    (SELECT coalesce(string_agg(t::text, ',' ORDER BY t::text), '') FROM public.guard_slot_history t))) $$;
-- taken at the END of each arm's setup (after its own perturbation): the "before" the check compares to
CREATE FUNCTION public.take_snap(p_extra date[] DEFAULT '{}') RETURNS void LANGUAGE plpgsql AS $$
BEGIN
  DELETE FROM public.snap;
  INSERT INTO public.snap VALUES
    ('g_out', public.fp('${G}', ARRAY[${KEYS.map(q).join(',')}]::date[] || p_extra)),
    ('g2', public.fp('${G2}', '{}')),
    ('g2_so', (SELECT md5(coalesce(string_agg(t::text, ',' ORDER BY t::text), '')) FROM public.guard_soundoffs t WHERE t.guard_id = '${G2}')),
    ('full', public.full_fp());
END $$;

-- ===== item 23 world =====
INSERT INTO public.detachments (id, name, client_id, batch_id) VALUES
  ('${T}', 'McDo Guiguinto', '${C2}', NULL), ('${W1}', 'Foot Locker Veranza Gen. San.', '${C1}', NULL),
  ('${W2}', 'Planet Sports Cotabato (KCC Mall)', '${C1}', NULL), ('${D3}', 'Unrelated detachment', '${C1}', NULL);
INSERT INTO public.employees (id, detachment_id) VALUES ('${G}', '${W1}'), ('${G2}', '${W1}');
INSERT INTO public.stores (id, name, client_id, detachment_id) VALUES ('${S}', 'Guiguinto', '${C2}', '${T}'), ('${S2}', 'Elsewhere', '${C1}', '${D3}');
INSERT INTO public.guard_soundoffs (guard_id, store_id, detachment_id, type, submitted_at) VALUES ${soundoffRows.join(',\n  ')};
INSERT INTO public.dtr_entries (guard_id, store_id, work_date, detachment_id) VALUES ${cellRows.join(',\n  ')};
-- decoys of the SAME guard: another store (plain, manually edited, confirmed) and a sound-off at that store; and a second guard at the SAME store
INSERT INTO public.dtr_entries (guard_id, store_id, work_date, detachment_id, manually_edited_at, confirmed_at) VALUES
  ('${G}', '${S2}', '2026-10-01', '${D3}', NULL, NULL),
  ('${G}', '${S2}', '2026-10-02', '${D3}', '2026-10-03 00:00:00+00', NULL),
  ('${G}', '${S2}', '2026-10-03', '${D3}', NULL, '2026-10-04 00:00:00+00');
INSERT INTO public.guard_soundoffs (guard_id, store_id, detachment_id, type, submitted_at) VALUES
  ('${G}', '${S2}', '${D3}', 'start', '2026-10-01 08:00:00+08'),
  ('${G2}', '${S}', '${W1}', 'start', '2026-11-03 08:00:00+08'), ('${G2}', '${S}', '${W1}', 'end', '2026-11-03 17:00:00+08');
INSERT INTO public.dtr_entries (guard_id, store_id, work_date, detachment_id) VALUES ('${G2}', '${S}', '2026-11-03', '${W1}');

-- ===== item 24 world: the 33 approved pairs (store unlinked), 3 (Unguarded) decoys, 1 foreign-linked decoy; SA fixture =====
INSERT INTO public.pairs (store_id, det_id) VALUES ${PAIRS.map(([s, d]) => `('${s}', '${d}')`).join(', ')};
INSERT INTO public.detachments (id, name, client_id)
  SELECT det_id, 'Pair detachment ' || row_number() OVER (ORDER BY store_id),
         CASE WHEN det_id = '${PAIRS[32][1]}' THEN '${C3}'::uuid WHEN det_id = '${PAIRS[31][1]}' THEN '${C3}'::uuid ELSE '${C1}'::uuid END FROM public.pairs
  ON CONFLICT (id) DO NOTHING;   -- pair 26's detachment IS the item-23 wrong detachment a9d1ea36 (already inserted above)
INSERT INTO public.stores (id, name, client_id, detachment_id)
  SELECT store_id, 'Pair store ' || row_number() OVER (ORDER BY store_id),
         CASE WHEN det_id IN ('${PAIRS[32][1]}', '${PAIRS[31][1]}') THEN NULL::uuid ELSE '${C1}'::uuid END, NULL FROM public.pairs;   -- the last two pairs: store has no client
INSERT INTO public.detachments (id, name, client_id) VALUES ${UNG_DET.map((d, i) => `('${d}', 'McDo Unguarded twin ${i}', '${C2}')`).join(', ')}, ('${FOREIGN_DET}', 'Foreign detachment', '${C1}');
INSERT INTO public.stores (id, name, client_id, detachment_id) VALUES
  ${UNG.map((s, i) => `('${s}', 'Store ${i} (Unguarded)', '${C2}', NULL)`).join(',\n  ')}, ('${FOREIGN_STORE}', 'Store linked elsewhere', '${C1}', '${FOREIGN_DET}');
-- every approved store has ONE assignment (SA1); pair 1's store is ALSO assigned to X, who supervises its detachment; Y supervises that detachment only
INSERT INTO public.sa_store_assignments (sa_id, store_id) SELECT '${SA1}', store_id FROM public.pairs;
INSERT INTO public.sa_store_assignments (sa_id, store_id) VALUES ('${X}', '${PAIRS[0][0]}');
INSERT INTO public.detachment_supervisors (detachment_id, employee_id, position) VALUES
  ('${PAIRS[0][1]}', '${X}', 'Security Assistant'), ('${PAIRS[0][1]}', '${Y}', 'Security Assistant');

-- ===== item 9c world =====
INSERT INTO public.branch_guard_slots (id, detachment_id, slot_number, guard_name, guard_phone) VALUES
  ${SLOTS.map((r, i) => `('${r.id}', '${D3}', ${i + 1}, ${q(typed(r, i))}, NULL)`).join(',\n  ')},
  ('${id(731)}', '${D3}', 8, 'Juan Synthetic', '09000000001'),           -- decoy: a real-looking name with its phone
  ('${id(732)}', '${D3}', 9, '9000000000000', NULL);                      -- decoy: digits in the name but NOT in the approved list
INSERT INTO public.guard_slot_history (id, detachment_id, slot_number, old_guard_name, old_guard_phone, new_guard_name, new_guard_phone) VALUES
  ${HIST.map((r) => `('${r.id}', '${D3}', 5, ${q(digitsOf(r))}, NULL, NULL, NULL)`).join(',\n  ')},
  ('${id(733)}', '${D3}', 8, 'Maria Synthetic', '09000000002', 'Pedro Synthetic', '09000000003'),   -- decoy
  ('${id(734)}', '${D3}', 9, '9000000000001', NULL, NULL, NULL);                                       -- decoy: digits not in the approved list
`

// ---- helpers ----
const snap = (extra = []) => `SELECT public.take_snap(ARRAY[${extra.map(q).join(',')}]::date[]);`
// Run ONE block inside a savepoint: it MUST raise an error containing `needle`; the savepoint rolls the block back so the check can prove nothing changed.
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

// the post-repair state of item 23, for nSo sound-offs and nCells manifest cells (extra = later keys beyond the embedded 32)
const repaired = (nSo, nCells, extra = []) => [
  assert(`(SELECT detachment_id FROM public.employees WHERE id = '${G}') = '${T}'`, 'employee not at target'),
  assert(`${count(`public.guard_soundoffs WHERE guard_id = '${G}' AND store_id = '${S}' AND detachment_id = '${T}'`)} = ${nSo}`, `expected ${nSo} sound-offs at target`),
  assert(`${count(`public.guard_soundoffs WHERE guard_id = '${G}' AND store_id = '${S}' AND detachment_id IS DISTINCT FROM '${T}'`)} = 0`, 'a sound-off is still off target'),
  assert(`${count(`public.dtr_entries WHERE guard_id = '${G}' AND store_id = '${S}' AND detachment_id = '${T}'`)} = ${nCells}`, `expected ${nCells} manifest cells at target`),
  assert(`${count(`public.dtr_entries WHERE guard_id = '${G}' AND detachment_id IN ('${W1}', '${W2}')`)} = 0`, 'a DTR cell is still at a wrong detachment'),
  assert(`public.fp('${G}', ARRAY[${[...KEYS, ...extra].map(q).join(',')}]::date[]) = (SELECT v FROM public.snap WHERE k = 'g_out')`, 'the guard cells outside the manifest changed'),
  assert(`public.fp('${G2}', '{}') = (SELECT v FROM public.snap WHERE k = 'g2')`, 'the second guard DTR changed'),
  assert(`(SELECT md5(coalesce(string_agg(t::text, ',' ORDER BY t::text), '')) FROM public.guard_soundoffs t WHERE t.guard_id = '${G2}') = (SELECT v FROM public.snap WHERE k = 'g2_so')`, 'the second guard sound-offs changed'),
  assert(`${count(`public.dtr_entries WHERE guard_id = '${G}' AND store_id = '${S2}' AND detachment_id = '${D3}'`)} = 3`, 'the other-store cells (plain/edited/confirmed) changed'),
].join('\n')

const linkedAll = assert(`${count('public.stores s JOIN public.pairs p ON p.store_id = s.id AND s.detachment_id = p.det_id')} = 33`, 'not all 33 stores linked')
const ungUnlinked = assert(`${count(`public.stores WHERE id IN (${UNG.map(q).join(',')}) AND detachment_id IS NULL`)} = 3`, 'an (Unguarded) store got linked')
  + assert(`(SELECT detachment_id FROM public.stores WHERE id = '${FOREIGN_STORE}') = '${FOREIGN_DET}'`, 'the foreign-linked store changed')

const slotsMoved = [
  ...SLOTS.map((r, i) => assert(`(SELECT guard_name IS NULL AND guard_phone = ${q(typed(r, i))} FROM public.branch_guard_slots WHERE id = '${r.id}')`, `slot ${r.last4}: name/phone not moved as typed`)),
  assert(`(SELECT guard_name = 'Juan Synthetic' AND guard_phone = '09000000001' FROM public.branch_guard_slots WHERE id = '${id(731)}')`, 'slot decoy changed'),
  assert(`(SELECT guard_name = '9000000000000' AND guard_phone IS NULL FROM public.branch_guard_slots WHERE id = '${id(732)}')`, 'slot digit decoy changed'),
].join('\n')
const histMoved = [
  ...HIST.map((r) => assert(`(SELECT old_guard_name IS NULL AND old_guard_phone = ${q(digitsOf(r))} FROM public.guard_slot_history WHERE id = '${r.id}')`, `history ${r.last4}: not moved`)),
  assert(`(SELECT old_guard_name = 'Maria Synthetic' AND old_guard_phone = '09000000002' AND new_guard_name = 'Pedro Synthetic' FROM public.guard_slot_history WHERE id = '${id(733)}')`, 'history decoy changed'),
  assert(`(SELECT old_guard_name = '9000000000001' AND old_guard_phone IS NULL FROM public.guard_slot_history WHERE id = '${id(734)}')`, 'history digit decoy changed'),
].join('\n')

const arm = (name, o) => ({ name, ...o, setup: (o.setup ?? '') + '\n' + (o.snap ?? snap()) })
const run23 = B23, run24 = B24

export default {
  fixture,
  payload: MIG,
  arms: [
    // =========================== item 23 ===========================
    arm('23 ORIGINAL: employee + 62 sound-offs + 32 cells move to McDo Guiguinto, decoys byte-identical', {
      check: repaired(62, 32), expect: 'pass' }),
    arm('23 ORIGINAL: the re-derivation re-created the cells (ids changed): the key is (guard, work_date), never the id', {
      setup: `CREATE TABLE public.ids0 AS SELECT id FROM public.dtr_entries WHERE guard_id = '${G}' AND store_id = '${S}';`,
      check: assert(`${count(`public.dtr_entries d WHERE d.guard_id = '${G}' AND d.store_id = '${S}' AND d.id IN (SELECT id FROM public.ids0)`)} = 0`, 'cells kept their ids (the model trigger did not re-create them)'),
      expect: 'pass' }),
    arm('23 ORIGINAL + growth (2 extra sound-offs, 1 extra LATER key): repaired, counts 64 / 33', {
      setup: `INSERT INTO public.guard_soundoffs (guard_id, store_id, detachment_id, type, submitted_at) VALUES
        ('${G}', '${S}', '${W1}', 'start', '2026-11-16 08:00:00+08'), ('${G}', '${S}', '${W1}', 'end', '2026-11-16 17:00:00+08');
        INSERT INTO public.dtr_entries (guard_id, store_id, work_date, detachment_id) VALUES ('${G}', '${S}', '2026-11-16', '${W1}');`,
      snap: snap(['2026-11-16']),
      check: repaired(64, 33, ['2026-11-16']), expect: 'pass' }),
    arm('23 ORIGINAL: a re-derivation that leaves keys at the wrong detachment is repaired by the date-keyed fallback', {
      setup: `ALTER TABLE public.guard_soundoffs DISABLE TRIGGER model_rederive_trg;`,
      check: repaired(62, 32), expect: 'pass' }),
    arm('23 ORIGINAL with an open payroll period over the dates (and a closed one over other dates) is repaired', {
      setup: `UPDATE public.detachments SET batch_id = '${BATCH_W2}' WHERE id = '${W2}'; UPDATE public.detachments SET batch_id = '${BATCH_T}' WHERE id = '${T}';
        INSERT INTO public.payroll_periods (batch_id, status, start_date, end_date) VALUES ('${BATCH_W2}', 'open', '2026-05-01', '2026-05-31'),
          ('${BATCH_W2}', 'closed', '2026-01-01', '2026-01-31'), ('${BATCH_T}', 'closed', '2026-02-01', '2026-02-28');`,
      check: repaired(62, 32), expect: 'pass' }),
    arm('23 COMPLETED rerun: no error and NO write (every id unchanged), and the embedded keys were really read at the target', {
      setup: `${B23}
        ${assert(`${count(`public.dtr_entries WHERE guard_id = '${G}' AND store_id = '${S}' AND detachment_id = '${T}' AND work_date IN (${KEYS.map(q).join(',')})`)} = 32`, 'fixture: the 32 embedded keys are not at the target after the first apply')}`,
      payload: B23,
      check: unchanged('23 completed rerun') + repaired(62, 32), expect: 'pass' }),
    arm('23 COMPLETED-then-DAMAGED (one embedded key deleted) aborts, nothing changed', {
      setup: `${B23}\nDELETE FROM public.dtr_entries WHERE guard_id = '${G}' AND work_date = '2026-11-05';`,
      payload: abort(B23, 'employee_not_at_expected_wrong_detachment'), check: unchanged('23 damaged deleted'), expect: 'pass' }),
    arm('23 COMPLETED-then-DAMAGED (one embedded key retagged to a third detachment) aborts, nothing changed', {
      setup: `${B23}\nUPDATE public.dtr_entries SET detachment_id = '${D3}' WHERE guard_id = '${G}' AND work_date = '2026-05-10';`,
      payload: abort(B23, 'employee_not_at_expected_wrong_detachment'), check: unchanged('23 damaged third'), expect: 'pass' }),
    arm('23 COMPLETED-then-a-LEFTOVER wrong-detachment row (one embedded key back at the second wrong detachment) is NOT completed: aborts, nothing changed', {
      setup: `${B23}\nUPDATE public.dtr_entries SET detachment_id = '${W2}' WHERE guard_id = '${G}' AND work_date = '2026-11-05';`,
      payload: abort(B23, 'employee_not_at_expected_wrong_detachment'), check: unchanged('23 leftover wrong'), expect: 'pass' }),
    arm('23 ORIGINAL + one extra unconfirmed key EARLIER than the last embedded date aborts (the 11-09 hole)', {
      setup: `INSERT INTO public.dtr_entries (guard_id, store_id, work_date, detachment_id) VALUES ('${G}', '${S}', '2026-11-09', '${W1}');`,
      payload: abort(B23, 'extra_dtr_key_not_after_the_embedded_keys'), check: unchanged('23 earlier extra key'), expect: 'pass' }),
    arm('23 ORIGINAL + an extra later key that is CONFIRMED aborts', {
      setup: `INSERT INTO public.dtr_entries (guard_id, store_id, work_date, detachment_id, confirmed_at) VALUES ('${G}', '${S}', '2026-11-16', '${W1}', now());`,
      payload: abort(B23, 'dtr_cell_at_wrong_detachment_not_plain'), check: unchanged('23 confirmed extra'), expect: 'pass' }),
    arm('23 ORIGINAL + an embedded key that is CONFIRMED aborts', {
      setup: `UPDATE public.dtr_entries SET confirmed_at = now() WHERE guard_id = '${G}' AND work_date = '2026-11-04';`,
      payload: abort(B23, 'embedded_dtr_key_missing_or_not_plain'), check: unchanged('23 confirmed embedded'), expect: 'pass' }),
    arm('23 ORIGINAL + an embedded key that is MANUALLY EDITED aborts', {
      setup: `UPDATE public.dtr_entries SET manually_edited_at = now() WHERE guard_id = '${G}' AND work_date = '2026-05-20';`,
      payload: abort(B23, 'embedded_dtr_key_missing_or_not_plain'), check: unchanged('23 edited embedded'), expect: 'pass' }),
    arm('23 ORIGINAL + a sound-off at a THIRD detachment aborts', {
      setup: `INSERT INTO public.guard_soundoffs (guard_id, store_id, detachment_id, type, submitted_at) VALUES ('${G}', '${S}', '${D3}', 'start', '2026-11-16 08:00:00+08');`,
      payload: abort(B23, 'soundoff_at_third_detachment'), check: unchanged('23 third detachment'), expect: 'pass' }),
    arm('23 PARTIALLY CHANGED (employee already at target, sound-offs still wrong) aborts', {
      setup: `UPDATE public.employees SET detachment_id = '${T}' WHERE id = '${G}';`,
      payload: abort(B23, 'employee_not_at_expected_wrong_detachment'), check: unchanged('23 partial'), expect: 'pass' }),
    arm('23 sound-off count BELOW 62 (drift) aborts', {
      setup: `DELETE FROM public.guard_soundoffs WHERE id IN (SELECT id FROM public.guard_soundoffs WHERE guard_id = '${G}' AND store_id = '${S}' AND detachment_id = '${W2}' LIMIT 2);`,
      payload: abort(B23, 'soundoff_count_below_expected'), check: unchanged('23 count drift'), expect: 'pass' }),
    arm('23 a CLOSED period of a wrong detachment batch over one key aborts (retag_period_closed)', {
      setup: `UPDATE public.detachments SET batch_id = '${BATCH_W2}' WHERE id = '${W2}';
        INSERT INTO public.payroll_periods (batch_id, status, start_date, end_date) VALUES ('${BATCH_W2}', 'closed', '2026-05-10', '2026-05-12');`,
      payload: abort(B23, 'retag_period_closed'), check: unchanged('23 closed wrong batch'), expect: 'pass' }),
    arm('23 a CLOSED period of the TARGET batch over one key aborts (retag_period_closed)', {
      setup: `UPDATE public.detachments SET batch_id = '${BATCH_T}' WHERE id = '${T}';
        INSERT INTO public.payroll_periods (batch_id, status, start_date, end_date) VALUES ('${BATCH_T}', 'closed', '2026-11-05', '2026-11-06');`,
      payload: abort(B23, 'retag_period_closed'), check: unchanged('23 closed target batch'), expect: 'pass' }),
    arm('23 a DAR-owned (target, date) aborts (retag_dar_owns_hours)', {
      setup: `INSERT INTO public.dar_owned VALUES ('${T}', '2026-11-05');`,
      payload: abort(B23, 'retag_dar_owns_hours'), check: unchanged('23 dar owned'), expect: 'pass' }),
    arm('23 a side effect that changes a cell OUTSIDE the manifest aborts (fingerprint by content)', {
      setup: `CREATE FUNCTION public.model_side_effect() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN
          UPDATE public.dtr_entries SET detachment_id = '${W1}' WHERE guard_id = '${G}' AND work_date = '2026-10-01'; RETURN NEW; END $$;
        CREATE TRIGGER model_side_effect_trg AFTER UPDATE ON public.guard_soundoffs FOR EACH ROW EXECUTE FUNCTION public.model_side_effect();`,
      payload: abort(B23, 'outside the manifest changed'), check: unchanged('23 side effect'), expect: 'pass' }),
    // fidelity: the migration NOT applied leaves the world as the bug has it (the "repaired" check must fail)
    arm('23 pre-fix: without the migration the guard is still at the wrong detachment (the fixture is faithful to the bug)', {
      payload: '', check: repaired(62, 32), expectError: 'employee not at target' }),

    // =========================== item 24 ===========================
    arm('24 ORIGINAL: all 33 stores linked, the 3 (Unguarded) stores and the foreign-linked store untouched', {
      check: linkedAll + ungUnlinked, expect: 'pass' }),
    arm('24 ORIGINAL: the link trigger gave the SA Y pair 1\'s store, X kept (the RLS widening the pair list prints)', {
      check: assert(`${count(`public.sa_store_assignments WHERE store_id = '${PAIRS[0][0]}' AND sa_id IN ('${X}', '${Y}', '${SA1}')`)} = 3`, 'assignment set of pair 1 after B is not {SA1, X, Y}'), expect: 'pass' }),
    arm('24 COMPLETED rerun: no error and NO write', {
      setup: `${B24}\n${linkedAll}`,
      payload: B24, check: unchanged('24 completed rerun') + linkedAll, expect: 'pass' }),
    arm('24 COMPLETED rerun is a clean no-op even after a store OUTSIDE the list linked to a target detachment since (the completed return comes first)', {
      setup: `${B24}\n${linkedAll}\nUPDATE public.stores SET detachment_id = '${PAIRS[3][1]}' WHERE id = '${FOREIGN_STORE}';`,
      payload: B24, check: unchanged('24 completed rerun after a later foreign link') + linkedAll, expect: 'pass' }),
    arm('24 PARTIALLY LINKED (one store pre-linked to its own detachment) aborts, nothing changed', {
      setup: `UPDATE public.stores SET detachment_id = '${PAIRS[5][1]}' WHERE id = '${PAIRS[5][0]}';`,
      payload: abort(B24, 'mixed or conflicting state'), check: unchanged('24 partial'), expect: 'pass' }),
    arm('24 CONFLICT: one approved store is linked to ANOTHER detachment aborts', {
      setup: `UPDATE public.stores SET detachment_id = '${FOREIGN_DET}' WHERE id = '${PAIRS[7][0]}';`,
      payload: abort(B24, 'mixed or conflicting state'), check: unchanged('24 other detachment'), expect: 'pass' }),
    arm('24 CONFLICT: a store OUTSIDE the list is already linked to a target detachment aborts', {
      setup: `UPDATE public.stores SET detachment_id = '${PAIRS[3][1]}' WHERE id = '${FOREIGN_STORE}';`,
      payload: abort(B24, 'outside the approved list is already linked'), check: unchanged('24 foreign link'), expect: 'pass' }),
    arm('24 CONFLICT: a duplicate target detachment in the list aborts', {
      payload: abort(B24.replace(PAIRS[10][1], () => PAIRS[11][1]), 'appears twice'), check: unchanged('24 duplicate'), expect: 'pass' }),
    arm('24 CLIENT MISMATCH (both clients known, different) aborts', {
      setup: `UPDATE public.stores SET client_id = '${C2}' WHERE id = '${PAIRS[2][0]}';`,
      payload: abort(B24, 'client mismatch'), check: unchanged('24 client mismatch'), expect: 'pass' }),
    arm('24 an INACTIVE store aborts', {
      setup: `UPDATE public.stores SET status = 'inactive' WHERE id = '${PAIRS[4][0]}';`,
      payload: abort(B24, 'is not active'), check: unchanged('24 inactive'), expect: 'pass' }),
    arm('24 a target detachment named (Unguarded) aborts', {
      setup: `UPDATE public.detachments SET name = 'McDo X (Unguarded)' WHERE id = '${PAIRS[6][1]}';`,
      payload: abort(B24, 'Unguarded'), check: unchanged('24 marker'), expect: 'pass' }),
    arm('24 pre-fix: without the migration no store is linked (fixture is faithful)', {
      payload: '', check: linkedAll, expectError: 'not all 33 stores linked' }),
    // RESTORE
    arm('24 RESTORE: apply B, run the committed restore script: stores unlinked, X kept, Y removed, assignment set equals the pre-B snapshot', {
      setup: `CREATE TABLE public.snap_assign AS SELECT sa_id, store_id FROM public.sa_store_assignments;
        SELECT set_config('app.pr_b_manifest', jsonb_build_object(
          'stores', (SELECT jsonb_agg(jsonb_build_object('id', p.store_id, 'detachment_id', s.detachment_id)) FROM public.pairs p JOIN public.stores s ON s.id = p.store_id),
          'sa_store_assignments', (SELECT jsonb_agg(jsonb_build_object('sa_id', a.sa_id, 'store_id', a.store_id)) FROM public.sa_store_assignments a JOIN public.pairs p ON p.store_id = a.store_id),
          'detachment_supervisors', (SELECT jsonb_agg(jsonb_build_object('employee_id', d.employee_id, 'detachment_id', d.detachment_id, 'position', d.position)) FROM public.detachment_supervisors d))::text, false);`,
      inject: `${assert(`${count(`public.stores s JOIN public.pairs p ON p.store_id = s.id AND s.detachment_id = p.det_id`)} = 33`, 'precondition: B did not link')}
        ${assert(`${count(`public.sa_store_assignments WHERE sa_id = '${Y}'`)} = 1`, 'precondition: Y did not gain pair 1')}
        ${RESTORE}`,
      check: `${assert(`${count('public.stores s JOIN public.pairs p ON p.store_id = s.id WHERE s.detachment_id IS NULL')} = 33`, 'a store is still linked after the restore')}
        ${assert(`${count(`public.sa_store_assignments WHERE sa_id = '${X}' AND store_id = '${PAIRS[0][0]}'`)} = 1`, 'X lost the pre-B assignment the unlink trigger deleted')}
        ${assert(`${count(`public.sa_store_assignments WHERE sa_id = '${Y}'`)} = 0`, 'Y still holds the assignment B added')}
        ${assert(`NOT EXISTS (SELECT sa_id, store_id FROM public.sa_store_assignments EXCEPT SELECT sa_id, store_id FROM public.snap_assign)
                  AND NOT EXISTS (SELECT sa_id, store_id FROM public.snap_assign EXCEPT SELECT sa_id, store_id FROM public.sa_store_assignments)`, 'assignment set differs from the pre-B snapshot')}
        ${ungUnlinked}
        SELECT set_config('x.fp', public.full_fp(), false);
        ${RESTORE}
        ${assert(`public.full_fp() = current_setting('x.fp')`, 'a SECOND restore run changed something')}`,
      expect: 'pass' }),
    arm('24 RESTORE control: a BARE unlink loses X\'s pre-B assignment (why the script exists)', {
      inject: `UPDATE public.stores SET detachment_id = NULL WHERE id = '${PAIRS[0][0]}';`,
      check: assert(`${count(`public.sa_store_assignments WHERE sa_id = '${X}' AND store_id = '${PAIRS[0][0]}'`)} = 1`, 'X lost its assignment'),
      expectError: 'X lost its assignment' }),
    arm('24 RESTORE refuses a missing manifest and changes nothing', {
      payload: '', inject: '',
      check: abort(RESTORE, 'manifest setting app.pr_b_manifest is missing') + unchanged('24 restore no manifest'), expect: 'pass' }),

    // =========================== item 9c ===========================
    arm('9c ORIGINAL: 4 slot numbers moved as typed (name NULL), decoys untouched', { check: slotsMoved, expect: 'pass' }),
    arm('9c ORIGINAL: 13 history numbers moved (old_guard_name NULL, old_guard_phone set), decoys untouched', { check: histMoved, expect: 'pass' }),
    arm('9c COMPLETED rerun: no write', {
      setup: `${B_SLOTS}\n${B_HIST}\n${slotsMoved}\n${histMoved}`,
      payload: B_SLOTS + '\n' + B_HIST, check: unchanged('9c completed rerun') + slotsMoved + histMoved, expect: 'pass' }),
    arm('9c MIXED (one slot already moved) aborts, nothing changed', {
      setup: `UPDATE public.branch_guard_slots SET guard_phone = guard_name, guard_name = NULL WHERE id = '${SLOTS[1].id}';`,
      payload: abort(B_SLOTS, 'mixed or changed state'), check: unchanged('9c slots mixed'), expect: 'pass' }),
    arm('9c CHANGED (a history row got a phone meanwhile) aborts, nothing changed', {
      setup: `UPDATE public.guard_slot_history SET old_guard_phone = '09000000009' WHERE id = '${HIST[3].id}';`,
      payload: abort(B_HIST, 'mixed or changed state'), check: unchanged('9c history changed'), expect: 'pass' }),
    arm('9c DRIFT (a slot name no longer carries the embedded last 4) aborts', {
      setup: `UPDATE public.branch_guard_slots SET guard_name = '9000000000' WHERE id = '${SLOTS[2].id}';`,
      payload: abort(B_SLOTS, 'mixed or changed state'), check: unchanged('9c slots drift'), expect: 'pass' }),
    arm('9c a missing embedded row aborts', {
      setup: `DELETE FROM public.guard_slot_history WHERE id = '${HIST[0].id}';`,
      payload: abort(B_HIST, 'rows exist'), check: unchanged('9c history missing'), expect: 'pass' }),
    arm('9c pre-fix: without the migration the numbers stay in the names (fixture is faithful)', {
      payload: '', check: slotsMoved, expectError: 'name/phone not moved as typed' }),

    // =========================== off production ===========================
    arm('OFF-PROD: an empty database skips every block (no error, nothing created)', {
      setup: `TRUNCATE public.dtr_entries, public.guard_soundoffs, public.employees, public.stores, public.detachments, public.sa_store_assignments,
        public.detachment_supervisors, public.branch_guard_slots, public.guard_slot_history, public.pairs;`,
      check: assert(`${count('public.stores')} = 0 AND ${count('public.guard_slot_history')} = 0`, 'off-prod: rows appeared'), expect: 'pass' }),
  ],
}
