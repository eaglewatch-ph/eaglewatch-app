// Managed option lists (20261006160000). Proves:
//   (1) seed: one entry per normalised value, most-used spelling wins, code suggestions only break no ties;
//   (2) normalisation: every case in lib/option-lists/normalisation-cases.json (shared with the TS test);
//   (3) usage counts every cascade target (soundoff arrays once per row);
//   (4) rename rewrites every target, flags non-manual pins, leaves manual ones; case-only rename flags nothing;
//   (5) rename into an existing entry MERGES; soundoff arrays become normalised SETS keeping first position
//       and the canonical spelling (incl. a pre-existing target variant);
//   (6) write triggers: a new value joins the list; a case variant is stored canonically; a STALE save of a
//       renamed/merged spelling is rewritten through the alias; writers take the shared advisory lock;
//   (7) delete refused while in use, allowed when unused; every rename/merge/delete is journalled with ids;
//   (8) ensure is idempotent, case-insensitive, resolves aliases, rejects empty / over-long labels;
//   (9) RPCs closed to anon/authenticated; table: authenticated reads CITY rows only (no offense text);
//  (10) NCT system labels cannot be renamed, merged away or deleted; case-insensitive label uniqueness;
//  (11) store types: in-use delete refused by the FK; case-insensitive name uniqueness; merges move FKs;
//  (12) option_list_undo restores exact legacy values and array duplicates, skips rows edited since,
//       re-creates merged-away entries under their original ids, refuses a second undo / a moved-on dictionary;
//  (13) undo eligibility: an older change is refused while a newer one touching its entries stands
//       (refusal changes nothing); undoing newest-first works through a chain; a deleted entry's old
//       spellings come back with it (refused if one now belongs to another entry, or if its OWN name is
//       now another entry's old spelling); an FK merge whose target is gone is refused; undo reports
//       restored ids per table; both FK merges hold the ONE exclusive list lock (rev 3.3);
//  (13b) M-1: the exclusive list lock gives up after 5s (SQLSTATE 55P03 'lock timeout') instead of queueing
//       every covered write behind it; the timeout is set only around the acquisition and restored;
//  (14) every journalled RPC returns its change_id (null for a no-op / blocked call);
//       option_list_recent_changes: newest first, actor names, totals, undone/undo rows, blocked_by, limit clamp;
//  (15) C-1 (Codex P2): an entry's records are those holding its label OR any old spelling (alias). After a rename is
//       undone, a record saved under the renamed-to name counts as use (usage, soundoff rows once per entry), blocks
//       delete, follows the next rename (journalled with its exact prior value), and a non-manual detachment pin on
//       an old-spelling row is flagged stale PER ROW (a case-only rename flags only the row whose name really moved);
//  (16) C-2 (Codex P2): a stale detachment form submitting an old city spelling gets the alias-resolved city AND
//       geocode_stale = true (non-manual pins only; a case/space-only variant of the current label flags nothing).
// replay-ok: Disposable SQL test fixture with synthetic rows, not a migration generator.
import { readFileSync } from 'node:fs'

const cases = JSON.parse(readFileSync('lib/option-lists/normalisation-cases.json', 'utf8'))
// Any JS string as a Postgres E'' literal: quotes/backslashes escaped, every
// non-printable or non-ASCII code point as \uXXXX / \UXXXXXXXX.
const sqlE = (s) => "E'" + [...s].map((c) => {
  const cp = c.codePointAt(0)
  if (c === "'") return "''"
  if (c === '\\') return '\\\\'
  if (cp < 0x20 || cp > 0x7e) return cp > 0xffff ? '\\U' + cp.toString(16).padStart(8, '0') : '\\u' + cp.toString(16).padStart(4, '0')
  return c
}).join('') + "'"

const id = (n) => `00000000-0000-0000-0000-${String(n).padStart(12, '0')}`

const fixture = `
CREATE SCHEMA auth;
CREATE FUNCTION auth.uid() RETURNS uuid LANGUAGE sql STABLE
  AS $$ SELECT (nullif(current_setting('request.jwt.claims', true), '')::jsonb->>'sub')::uuid $$;
GRANT USAGE ON SCHEMA auth TO authenticated, anon;
CREATE FUNCTION public.is_active_user() RETURNS boolean LANGUAGE sql STABLE AS $$ SELECT true $$;
GRANT EXECUTE ON FUNCTION public.is_active_user() TO authenticated;
CREATE TABLE public.detachments (id uuid PRIMARY KEY, city text, uniform_type text,
  geocode_source text, geocode_stale boolean NOT NULL DEFAULT false);
CREATE TABLE public.employees (id uuid PRIMARY KEY, city text, religion text);
CREATE TABLE public.accessibility_reports (id uuid PRIMARY KEY, city text);
CREATE TABLE public.sa_soundoffs (id uuid PRIMARY KEY, cities text[]);
CREATE TABLE public.employee_offenses (id uuid PRIMARY KEY, deviation text NOT NULL);
CREATE TABLE public.uniform_releases (id uuid PRIMARY KEY, item_name text NOT NULL);
CREATE TABLE public.non_conforming_tag_labels (id uuid PRIMARY KEY DEFAULT gen_random_uuid(), label text NOT NULL UNIQUE,
  sort_order int NOT NULL DEFAULT 0, active boolean NOT NULL DEFAULT true);
CREATE TABLE public.non_conforming_tags (id uuid PRIMARY KEY, label_id uuid NOT NULL REFERENCES public.non_conforming_tag_labels(id));
CREATE TABLE public.store_types (id uuid PRIMARY KEY DEFAULT gen_random_uuid(), name text NOT NULL, client_id uuid);
CREATE TABLE public.stores (id uuid PRIMARY KEY, store_type_id uuid,
  CONSTRAINT stores_store_type_id_fkey FOREIGN KEY (store_type_id) REFERENCES public.store_types(id) ON DELETE SET NULL);
CREATE TABLE public.profiles (id uuid PRIMARY KEY, full_name text);
INSERT INTO public.profiles VALUES ('${id(1)}', 'Test Admin');
INSERT INTO public.detachments VALUES
  ('${id(1)}', 'Makati', 'Type A', 'google', false),
  ('${id(2)}', 'Makati', NULL, 'manual', false),
  ('${id(3)}', 'MAKATI', NULL, NULL, false),
  ('${id(4)}', E'\\tPasig \\n City\\u00a0', NULL, 'google', false),
  ('${id(5)}', 'Paranaque', NULL, 'google', false),
  ('${id(6)}', 'Parañaque', NULL, 'google', false),
  ('${id(7)}', 'Parañaque', NULL, 'google', false);
INSERT INTO public.employees VALUES
  ('${id(11)}', 'Pasig City', 'Roman Catholic'), ('${id(12)}', 'Quezon City', 'roman catholic'),
  ('${id(13)}', NULL, NULL), ('${id(14)}', '', 'Islam');
INSERT INTO public.accessibility_reports VALUES ('${id(21)}', 'pasig city'), ('${id(22)}', 'Paranaque');
INSERT INTO public.sa_soundoffs VALUES
  ('${id(31)}', ARRAY['Paranaque','Parañaque','Makati']),
  ('${id(32)}', ARRAY['Paranaque','paranaque']),
  ('${id(33)}', NULL),
  ('${id(34)}', ARRAY['PARAÑAQUE','Makati','Paranaque']);
INSERT INTO public.employee_offenses VALUES ('${id(41)}', 'Awol'), ('${id(42)}', 'Awol'), ('${id(43)}', 'AWOL'), ('${id(44)}', 'Sleeping on post');
INSERT INTO public.non_conforming_tag_labels (id, label) VALUES
  ('${id(51)}', 'Late'), ('${id(52)}', 'Tardy'), ('${id(53)}', 'Rehire clearance — prior permanent AWOL'), ('${id(54)}', 'Pending Resignation');
INSERT INTO public.non_conforming_tags VALUES ('${id(61)}', '${id(51)}'), ('${id(62)}', '${id(51)}'), ('${id(63)}', '${id(53)}');
INSERT INTO public.store_types (id, name) VALUES ('${id(71)}', 'Mall'), ('${id(72)}', 'Mall Branch'), ('${id(73)}', 'Kiosk');
INSERT INTO public.stores VALUES ('${id(81)}', '${id(72)}'), ('${id(82)}', '${id(71)}');
`

// Fails CLOSED: a condition that evaluates to NULL (e.g. `(SELECT … missing row) = x`) is a failure,
// not a silent pass (rev 3.2 — a delete-undo bite came back vacuous through exactly that).
const assert = (cond, msg) => `DO $t$ BEGIN IF NOT coalesce((${cond}), false) THEN RAISE EXCEPTION '${msg}'; END IF; END $t$;`
const optId = (key, label) => `(SELECT id FROM public.option_list_values WHERE list_key = '${key}' AND lower(label) = lower('${label}'))`
const labels = (key) => `(SELECT string_agg(label, '|' ORDER BY lower(label)) FROM public.option_list_values WHERE list_key = '${key}')`
const usage = (key, label) => `(SELECT usage FROM public.option_list_usage('${key}') WHERE lower(label) = lower('${label}'))`
const rename = (key, from, to) => `SELECT public.option_list_rename('${key}', ${optId(key, from)}, '${to}', NULL);`
const as = (uid) => `SET ROLE authenticated; SELECT set_config('request.jwt.claims', '{"sub":"${id(uid)}","role":"authenticated"}', false);`

export default {
  fixture,
  payload: readFileSync('supabase/migrations/20261006160000_option_lists.sql', 'utf8'),
  arms: [
    { name: 'seed: one entry per normalised value, most-used spelling wins',
      check:
        assert(`${labels('city')} = 'Makati|Paranaque|Parañaque|Pasig City|Quezon City'`, 'city seed wrong') +
        assert(`${labels('offense')} LIKE '%Awol%' AND ${labels('offense')} NOT LIKE '%AWOL%'`, 'offense seed: suggestion AWOL beat the most-used Awol') +
        assert(`${labels('offense')} LIKE '%Tardiness%'`, 'offense suggestions missing') +
        assert(`${labels('religion')} LIKE '%Roman Catholic%' AND ${labels('religion')} LIKE '%Iglesia ni Cristo%'`, 'religion seed missing code constants') +
        assert(`${labels('uniform_type')} = 'Type A'`, 'uniform_type seed wrong') +
        assert(`(SELECT count(*) FROM public.option_list_values WHERE list_key = 'uniform_item') = 0`, 'uniform_item should be empty'),
      expect: 'pass' },
    { name: 'normalisation: every shared case (lib/option-lists/normalisation-cases.json)',
      check:
        cases.map((c, i) => assert(`coalesce(public._option_clean_text(${sqlE(c.input)}), '') = ${sqlE(c.expected)}`, `normalisation case ${i} wrong`)).join('') +
        assert(`public._option_norm(E'\\u00a0MAKATI ') = 'makati'`, 'norm wrong'),
      expect: 'pass' },
    { name: 'usage counts every target; arrays once per row',
      check:
        assert(`${usage('city', 'Pasig City')} = 3`, 'pasig usage wrong (detachment + employee + accessibility)') +
        assert(`${usage('city', 'Paranaque')} = 5`, 'paranaque usage wrong (detachment + report + 3 soundoff rows)') +
        assert(`${usage('city', 'Makati')} = 5`, 'makati usage wrong (3 detachments + 2 soundoffs)') +
        assert(`${usage('offense', 'Awol')} = 3`, 'offense usage should be case-insensitive'),
      expect: 'pass' },
    { name: 'rename rewrites every target, flags non-manual pins, journals ids',
      check:
        rename('city', 'Makati', 'Makati City') +
        assert(`(SELECT count(*) FROM public.detachments WHERE city = 'Makati City') = 3`, 'detachments not renamed (incl. MAKATI variant)') +
        assert(`(SELECT geocode_stale FROM public.detachments WHERE id = '${id(1)}')`, 'google pin not flagged stale') +
        assert(`NOT (SELECT geocode_stale FROM public.detachments WHERE id = '${id(2)}')`, 'manual pin was flagged') +
        assert(`(SELECT cities FROM public.sa_soundoffs WHERE id = '${id(31)}') = ARRAY['Paranaque','Parañaque','Makati City']`, 'soundoff array not renamed in place') +
        assert(`(SELECT action FROM public.option_list_changes ORDER BY id DESC LIMIT 1) = 'rename'`, 'rename not journalled') +
        assert(`(SELECT jsonb_array_length(affected_rows->'detachments') FROM public.option_list_changes ORDER BY id DESC LIMIT 1) = 3`, 'journal ids wrong') +
        assert(`(SELECT r->>'before' FROM public.option_list_changes c, jsonb_array_elements(c.affected_rows->'detachments') r WHERE c.id = (SELECT max(id) FROM public.option_list_changes) AND r->>'id' = '${id(3)}') = 'MAKATI'`, 'journal lost the exact prior spelling') +
        assert(`(SELECT (r->>'stale_before')::boolean FROM public.option_list_changes c, jsonb_array_elements(c.affected_rows->'detachments') r WHERE c.id = (SELECT max(id) FROM public.option_list_changes) AND r->>'id' = '${id(1)}') = false`, 'journal lost the prior geocode_stale') +
        assert(`EXISTS (SELECT 1 FROM public.option_list_aliases WHERE list_key = 'city' AND alias_norm = 'makati')`, 'old spelling not aliased'),
      expect: 'pass' },
    { name: 'case-only rename changes the label, flags nothing, adds no alias',
      check:
        rename('city', 'Pasig City', 'PASIG city') +
        assert(`(SELECT city FROM public.detachments WHERE id = '${id(4)}') = 'PASIG city'`, 'detachment not re-cased') +
        assert(`NOT (SELECT geocode_stale FROM public.detachments WHERE id = '${id(4)}')`, 'case-only rename flagged a pin') +
        assert(`(SELECT count(*) FROM public.option_list_values WHERE list_key = 'city' AND lower(label) = 'pasig city') = 1`, 'duplicate row after case-only rename') +
        assert(`NOT EXISTS (SELECT 1 FROM public.option_list_aliases WHERE alias_norm = 'pasig city')`, 'case-only rename created a self-alias') +
        // accessibility_reports goes through _option_list_apply_col (detachments has its own CTE): its exact prior spelling must be journalled.
        assert(`(SELECT r->>'before' FROM public.option_list_changes c, jsonb_array_elements(c.affected_rows->'accessibility_reports') r WHERE c.id = (SELECT max(id) FROM public.option_list_changes) AND r->>'id' = '${id(21)}') = 'pasig city'`, 'journal lost the exact prior spelling (apply_col)'),
      expect: 'pass' },
    { name: 'renaming into an existing entry merges; arrays become normalised sets',
      check:
        rename('city', 'Paranaque', ' parañaque ') +
        assert(`${optId('city', 'Paranaque')} IS NULL`, 'source row still present') +
        assert(`(SELECT count(*) FROM public.detachments WHERE city = 'Parañaque') = 3`, 'detachments not merged to target spelling') +
        assert(`(SELECT city FROM public.accessibility_reports WHERE id = '${id(22)}') = 'Parañaque'`, 'report not merged') +
        assert(`(SELECT cities FROM public.sa_soundoffs WHERE id = '${id(31)}') = ARRAY['Parañaque','Makati']`, 'array not de-duped in order') +
        assert(`(SELECT cities FROM public.sa_soundoffs WHERE id = '${id(32)}') = ARRAY['Parañaque']`, 'variant duplicates not collapsed') +
        assert(`(SELECT cities FROM public.sa_soundoffs WHERE id = '${id(34)}') = ARRAY['Parañaque','Makati']`, 'pre-existing target variant not canonicalised + de-duped') +
        assert(`(SELECT action FROM public.option_list_changes ORDER BY id DESC LIMIT 1) = 'merge'`, 'merge not journalled') +
        assert(`((SELECT public.option_list_rename('city', ${optId('city', 'Quezon City')}, 'Quezon City', NULL))->>'affected')::int = 0`, 'same-label rename should be a no-op'),
      expect: 'pass' },
    { name: 'write trigger: a new value joins the list; a case variant is stored canonically',
      check:
        `INSERT INTO public.detachments (id, city) VALUES ('${id(91)}', ' taytay,  rizal ');` +
        `INSERT INTO public.detachments (id, city) VALUES ('${id(92)}', 'MAKATI');` +
        assert(`${optId('city', 'taytay, rizal')} IS NOT NULL`, 'new value not added to the list') +
        assert(`(SELECT city FROM public.detachments WHERE id = '${id(91)}') = 'taytay, rizal'`, 'new value not cleaned') +
        assert(`(SELECT city FROM public.detachments WHERE id = '${id(92)}') = 'Makati'`, 'case variant not canonicalised') +
        `UPDATE public.employee_offenses SET deviation = 'sleeping ON post' WHERE id = '${id(41)}';` +
        assert(`(SELECT deviation FROM public.employee_offenses WHERE id = '${id(41)}') = 'Sleeping on post'`, 'offense not canonicalised'),
      expect: 'pass' },
    { name: 'renaming onto ANOTHER entry\'s old spelling is refused (the alias is reserved)',
      check: rename('city', 'Paranaque', 'Parañaque') +
        `SELECT public.option_list_rename('city', ${optId('city', 'Makati')}, ' PARANAQUE ', NULL);`,
      expectError: 'option_label_reserved' },
    { name: 'renaming back to its OWN old spelling is allowed and drops that alias',
      check:
        rename('city', 'Makati', 'Makati City') + rename('city', 'Makati City', 'Makati') +
        assert(`${optId('city', 'Makati')} IS NOT NULL`, 'rename back failed') +
        assert(`NOT EXISTS (SELECT 1 FROM public.option_list_aliases WHERE list_key = 'city' AND alias_norm = 'makati')`, 'own old alias not dropped') +
        assert(`EXISTS (SELECT 1 FROM public.option_list_aliases WHERE list_key = 'city' AND alias_norm = 'makati city')`, 'intermediate spelling not aliased'),
      expect: 'pass' },
    { name: 'a merge journals exact prior arrays, the source id and the moved aliases',
      check:
        rename('city', 'Makati', 'Makati City') + rename('city', 'Makati City', 'Paranaque') +
        assert(`(SELECT action = 'merge' AND source_id IS NOT NULL AND detail->'source_aliases' ? 'makati' FROM public.option_list_changes ORDER BY id DESC LIMIT 1)`, 'merge journal lacks source id / moved aliases') +
        assert(`(SELECT r->'before' FROM public.option_list_changes c, jsonb_array_elements(c.affected_rows->'sa_soundoffs') r WHERE c.id = (SELECT max(id) FROM public.option_list_changes) AND r->>'id' = '${id(31)}') = '["Paranaque","Parañaque","Makati City"]'::jsonb`, 'array before-value not journalled') +
        assert(`(SELECT cities FROM public.sa_soundoffs WHERE id = '${id(31)}') = ARRAY['Paranaque','Parañaque']`, 'array not merged + de-duped'),
      expect: 'pass' },
    { name: 'write trigger: a STALE save of a merged-away spelling resolves through the alias',
      check:
        rename('city', 'Paranaque', 'Parañaque') +
        `UPDATE public.employees SET city = 'paranaque' WHERE id = '${id(11)}';` +
        `INSERT INTO public.sa_soundoffs VALUES ('${id(35)}', ARRAY['Paranaque','Makati','PARANAQUE']);` +
        assert(`(SELECT city FROM public.employees WHERE id = '${id(11)}') = 'Parañaque'`, 'stale spelling not resolved via alias') +
        assert(`(SELECT cities FROM public.sa_soundoffs WHERE id = '${id(35)}') = ARRAY['Parañaque','Makati']`, 'array not resolved/de-duped on insert') +
        assert(`${optId('city', 'Paranaque')} IS NULL`, 'stale save re-created the merged-away option'),
      expect: 'pass' },
    { name: 'writers take the shared advisory lock before rows (statement trigger)',
      check:
        `BEGIN; UPDATE public.detachments SET city = city WHERE false;` +
        assert(`EXISTS (SELECT 1 FROM pg_locks WHERE locktype = 'advisory' AND mode = 'ShareLock' AND pid = pg_backend_pid())`, 'no shared advisory lock taken by a zero-row writer') +
        `COMMIT;`,
      expect: 'pass' },
    // rev 3.3 (Codex P1): the FK merges hold the SAME key undo checks eligibility under. The key is
    // compared exactly (a bigint advisory key shows as classid = high 32 bits, objid = low 32 bits,
    // objsubid = 1), so a merge on any other key fails too. That it comes BEFORE the row locks is
    // pinned by race scenario 6, which an arm cannot observe.
    { name: 'FK merges take the ONE exclusive list lock',
      check:
        `BEGIN; SELECT public.nct_label_merge('${id(51)}', '${id(52)}', NULL);` +
        assert(`EXISTS (SELECT 1 FROM pg_locks WHERE locktype = 'advisory' AND mode = 'ExclusiveLock' AND pid = pg_backend_pid() AND objsubid = 1
                 AND objid::bigint = (hashtext('option_list')::bigint & 4294967295) AND classid::bigint = ((hashtext('option_list')::bigint >> 32) & 4294967295))`,
               'nct_label_merge took no exclusive list lock') +
        `ROLLBACK;` +
        `BEGIN; SELECT public.store_type_merge('${id(72)}', '${id(71)}', NULL);` +
        assert(`EXISTS (SELECT 1 FROM pg_locks WHERE locktype = 'advisory' AND mode = 'ExclusiveLock' AND pid = pg_backend_pid() AND objsubid = 1
                 AND objid::bigint = (hashtext('option_list')::bigint & 4294967295) AND classid::bigint = ((hashtext('option_list')::bigint >> 32) & 4294967295))`,
               'store_type_merge took no exclusive list lock') +
        `ROLLBACK;`,
      expect: 'pass' },
    // M-1: a shared-lock writer (any covered write) sits idle in its transaction for 8s; the exclusive
    // request must give up after ~5s with a lock timeout, not wait for it. Without the lock_timeout s2
    // waits out s1 and SUCCEEDS, which the harness reports as a toothless control.
    { name: 'M-1: a rename waiting on an idle writer gives up with a lock timeout (rename)',
      race: {
        s1: `BEGIN; UPDATE public.detachments SET city = city WHERE false; SELECT pg_sleep(8); COMMIT;`,
        s2: rename('city', 'Makati', 'Makati City'),
      },
      expectError: 'lock timeout' },
    { name: 'M-1: ... and so does an FK merge (nct_label_merge takes the same bounded lock)',
      race: {
        s1: `BEGIN; UPDATE public.detachments SET city = city WHERE false; SELECT pg_sleep(8); COMMIT;`,
        s2: `SELECT public.nct_label_merge('${id(51)}', '${id(52)}', NULL);`,
      },
      expectError: 'lock timeout' },
    { name: 'M-1: the lock_timeout is restored after the lock is taken (it must not shorten later waits)',
      check:
        `BEGIN; SET LOCAL lock_timeout = '17s'; SELECT public._option_list_lock(NULL);` +
        assert(`current_setting('lock_timeout') = '17s'`, 'lock_timeout not restored after the lock') +
        `COMMIT;` +
        `BEGIN; SELECT public._option_list_lock(NULL);` +
        assert(`current_setting('lock_timeout') = '0'`, 'default lock_timeout not restored') +
        `COMMIT;`,
      expect: 'pass' },
    { name: 'delete refused while in use',
      check:
        assert(`((SELECT public.option_list_delete('city', ${optId('city', 'Quezon City')}, NULL))->>'deleted')::boolean = false`, 'delete of a used value succeeded') +
        assert(`${optId('city', 'Quezon City')} IS NOT NULL`, 'row removed despite usage'),
      expect: 'pass' },
    { name: 'delete allowed when unused, journalled',
      check:
        `UPDATE public.employees SET city = NULL WHERE city = 'Quezon City';` +
        assert(`((SELECT public.option_list_delete('city', ${optId('city', 'Quezon City')}, NULL))->>'deleted')::boolean`, 'delete of an unused value refused') +
        assert(`${optId('city', 'Quezon City')} IS NULL`, 'row still present') +
        assert(`(SELECT action FROM public.option_list_changes ORDER BY id DESC LIMIT 1) = 'delete'`, 'delete not journalled'),
      expect: 'pass' },
    { name: 'ensure is idempotent, case-insensitive and resolves aliases',
      check:
        assert(`(SELECT created FROM public.option_list_ensure('city', '  makati  ', NULL)) = false`, 'ensure duplicated an existing value') +
        assert(`(SELECT created FROM public.option_list_ensure('city', E'Cainta,\\t  Rizal', NULL)) = true`, 'ensure did not create') +
        assert(`${optId('city', 'Cainta, Rizal')} IS NOT NULL`, 'ensure did not collapse whitespace') +
        rename('city', 'Paranaque', 'Parañaque') +
        assert(`(SELECT label || ':' || via_alias FROM public.option_list_ensure('city', 'paranaque', NULL)) = 'Parañaque:true'`, 'ensure did not resolve the alias'),
      expect: 'pass' },
    { name: 'ensure rejects an empty label', check: `SELECT * FROM public.option_list_ensure('city', E' \\t ', NULL);`, expectError: 'option_label_empty' },
    { name: 'ensure rejects an over-long label', check: `SELECT * FROM public.option_list_ensure('city', repeat('x', 301), NULL);`, expectError: 'option_label_too_long' },
    { name: 'unknown list key is refused', check: `SELECT * FROM public.option_list_usage('planet');`, expectError: 'option_list_unknown' },
    { name: 'offense rename touches only employee_offenses',
      check:
        rename('offense', 'Awol', 'AWOL (Absent Without Leave)') +
        assert(`(SELECT count(*) FROM public.employee_offenses WHERE deviation = 'AWOL (Absent Without Leave)') = 3`, 'offense rename missed rows') +
        assert(`(SELECT count(*) FROM public.detachments WHERE city = 'Makati') = 2`, 'offense rename touched detachments'),
      expect: 'pass' },
    { name: 'undo a rename: exact legacy values back, pins back, rows edited since are skipped',
      check:
        rename('city', 'Makati', 'Makati City') +
        `UPDATE public.detachments SET city = 'Pasig City' WHERE id = '${id(2)}';` +
        assert(`(SELECT public.option_list_undo((SELECT max(id) FROM public.option_list_changes WHERE action = 'rename'), NULL))->'skipped' @> '[{"table":"detachments","id":"${id(2)}"}]'`, 'edited row not reported as skipped') +
        assert(`(SELECT city FROM public.detachments WHERE id = '${id(3)}') = 'MAKATI'`, 'exact legacy spelling not restored') +
        assert(`(SELECT city || ':' || geocode_stale FROM public.detachments WHERE id = '${id(1)}') = 'Makati:false'`, 'value or pin flag not restored') +
        assert(`(SELECT city FROM public.detachments WHERE id = '${id(2)}') = 'Pasig City'`, 'a row edited since was overwritten') +
        assert(`(SELECT cities FROM public.sa_soundoffs WHERE id = '${id(31)}') = ARRAY['Paranaque','Parañaque','Makati']`, 'array not restored') +
        assert(`${optId('city', 'Makati')} IS NOT NULL AND ${optId('city', 'Makati City')} IS NULL`, 'label not put back') +
        assert(`EXISTS (SELECT 1 FROM public.option_list_aliases WHERE alias_norm = 'makati city')`, 'undone spelling not aliased') +
        assert(`(SELECT count(*) FROM public.option_list_changes WHERE action = 'undo') = 1`, 'undo not journalled'),
      expect: 'pass' },
    { name: 'undo a merge: source re-created under its id, unrelated array variants and duplicates back exactly',
      setup: `INSERT INTO public.sa_soundoffs VALUES ('${id(36)}', ARRAY['Paranaque','MAKATI']);`,
      check:
        `CREATE TEMP TABLE src AS SELECT id FROM public.option_list_values WHERE list_key = 'city' AND label = 'Paranaque';` +
        rename('city', 'Paranaque', 'Parañaque') +
        assert(`(SELECT cities FROM public.sa_soundoffs WHERE id = '${id(36)}') = ARRAY['Parañaque','Makati']`, 'precondition: merge + canonicalisation') +
        `SELECT public.option_list_undo((SELECT max(id) FROM public.option_list_changes WHERE action = 'merge'), NULL);` +
        assert(`(SELECT cities FROM public.sa_soundoffs WHERE id = '${id(36)}') = ARRAY['Paranaque','MAKATI']`, 'unrelated legacy variant not restored exactly') +
        assert(`(SELECT cities FROM public.sa_soundoffs WHERE id = '${id(32)}') = ARRAY['Paranaque','paranaque']`, 'array duplicates not restored') +
        assert(`(SELECT city FROM public.detachments WHERE id = '${id(5)}') = 'Paranaque'`, 'detachment not restored') +
        assert(`${optId('city', 'Paranaque')} = (SELECT id FROM src)`, 'source not re-created under its original id') +
        assert(`NOT EXISTS (SELECT 1 FROM public.option_list_aliases WHERE alias_norm = 'paranaque')`, 'stale alias left behind'),
      expect: 'pass' },
    { name: 'undo refuses a second undo of the same change',
      check: rename('city', 'Makati', 'Makati City') +
        `SELECT public.option_list_undo((SELECT max(id) FROM public.option_list_changes WHERE action = 'rename'), NULL);` +
        `SELECT public.option_list_undo((SELECT min(id) FROM public.option_list_changes WHERE action = 'rename'), NULL);`,
      expectError: 'option_change_already_undone' },
    // rev 3.2: the newest-first rule now catches this before the label check (which stays as a backstop).
    { name: 'undo refuses when the entry was renamed again since (newer change blocks it)',
      check: rename('city', 'Makati', 'Makati City') + rename('city', 'Makati City', 'Makati Metro') +
        `SELECT public.option_list_undo((SELECT min(id) FROM public.option_list_changes WHERE action = 'rename'), NULL);`,
      expectError: 'option_undo_blocked' },
    { name: 'undo an FK merge (store types)',
      check:
        `SELECT public.store_type_merge('${id(72)}', '${id(71)}', NULL);` +
        `SELECT public.option_list_undo((SELECT max(id) FROM public.option_list_changes WHERE list_key = 'store_type'), NULL);` +
        assert(`(SELECT name FROM public.store_types WHERE id = '${id(72)}') = 'Mall Branch'`, 'store type not re-created') +
        assert(`(SELECT store_type_id FROM public.stores WHERE id = '${id(81)}') = '${id(72)}'`, 'store not moved back') +
        assert(`(SELECT store_type_id FROM public.stores WHERE id = '${id(82)}') = '${id(71)}'`, 'target store touched'),
      expect: 'pass' },
    // ── rev 3.2: undo eligibility, delete aliases, change ids, history ──
    { name: 'rename, merge, delete and the FK merges return the change_id they journalled',
      check:
        `CREATE TEMP TABLE r AS SELECT public.option_list_rename('city', ${optId('city', 'Makati')}, 'Makati City', NULL) AS j;` +
        assert(`(SELECT (j->>'change_id')::bigint FROM r) = (SELECT max(id) FROM public.option_list_changes WHERE action = 'rename')`, 'rename change_id wrong') +
        `CREATE TEMP TABLE m AS SELECT public.option_list_rename('city', ${optId('city', 'Paranaque')}, 'Parañaque', NULL) AS j;` +
        assert(`(SELECT (j->>'change_id')::bigint FROM m) = (SELECT max(id) FROM public.option_list_changes WHERE action = 'merge')`, 'merge change_id wrong') +
        `UPDATE public.employees SET city = NULL WHERE city = 'Quezon City';` +
        `CREATE TEMP TABLE d AS SELECT public.option_list_delete('city', ${optId('city', 'Quezon City')}, NULL) AS j;` +
        assert(`(SELECT (j->>'change_id')::bigint FROM d) = (SELECT max(id) FROM public.option_list_changes WHERE action = 'delete')`, 'delete change_id wrong') +
        // Merge FIRST, compare after: inside one expression Postgres may evaluate the max(id) side before the call.
        `CREATE TEMP TABLE sm AS SELECT public.store_type_merge('${id(73)}', '${id(71)}', NULL) AS j;` +
        `CREATE TEMP TABLE nm AS SELECT public.nct_label_merge('${id(51)}', '${id(52)}', NULL) AS j;` +
        assert(`(SELECT (j->>'change_id')::bigint FROM sm) = (SELECT max(id) FROM public.option_list_changes WHERE list_key = 'store_type')`, 'store_type_merge change_id wrong') +
        assert(`(SELECT (j->>'change_id')::bigint FROM nm) = (SELECT max(id) FROM public.option_list_changes WHERE list_key = 'nct_label')`, 'nct_label_merge change_id wrong'),
      expect: 'pass' },
    { name: 'a no-op rename and a blocked delete journal nothing and return a null change_id',
      check:
        // IS NOT DISTINCT FROM, not =: a MISSING key gives SQL NULL, and `IF NOT (NULL)` would pass silently.
        assert(`((SELECT public.option_list_rename('city', ${optId('city', 'Quezon City')}, 'Quezon City', NULL))->'change_id') IS NOT DISTINCT FROM 'null'::jsonb`, 'no-op rename change_id not a JSON null') +
        assert(`((SELECT public.option_list_delete('city', ${optId('city', 'Makati')}, NULL))->'change_id') IS NOT DISTINCT FROM 'null'::jsonb`, 'blocked delete change_id not a JSON null') +
        assert(`(SELECT count(*) FROM public.option_list_changes) = 0`, 'a no-op wrote a journal row'),
      expect: 'pass' },
    { name: 'undo of an older merge is refused while a newer change to its target stands; the refusal changes nothing',
      check:
        rename('city', 'Makati', 'Makati City') +        // alias makati → Makati City
        rename('city', 'Makati City', 'Pasig City') +    // merge #2: Makati City → Pasig City
        rename('city', 'Pasig City', 'Quezon City') +    // merge #3: Pasig City → Quezon City (target of #2 moved on)
        `CREATE TEMP TABLE before_undo AS SELECT (SELECT count(*) FROM public.option_list_aliases) AS aliases,
           (SELECT string_agg(label, '|' ORDER BY label) FROM public.option_list_values WHERE list_key = 'city') AS labels;` +
        // A success re-raises as 'older merge undo was not refused' (caught, SQLERRM differs, re-raised).
        `DO $u$ BEGIN
           PERFORM public.option_list_undo((SELECT min(id) FROM public.option_list_changes WHERE action = 'merge'), NULL);
           RAISE EXCEPTION 'older merge undo was not refused';
         EXCEPTION WHEN OTHERS THEN IF SQLERRM <> 'option_undo_blocked' THEN RAISE; END IF; END $u$;` +
        assert(`(SELECT aliases FROM before_undo) = (SELECT count(*) FROM public.option_list_aliases)`, 'refused undo changed the aliases') +
        assert(`(SELECT labels FROM before_undo) = (SELECT string_agg(label, '|' ORDER BY label) FROM public.option_list_values WHERE list_key = 'city')`, 'refused undo changed the list') +
        assert(`(SELECT bool_and(undone_at IS NULL) FROM public.option_list_changes)`, 'refused undo marked a change undone') +
        assert(`(SELECT option_id FROM public.option_list_aliases WHERE alias_norm = 'makati') = ${optId('city', 'Quezon City')}`, 'precondition: the old alias followed the chain'),
      expect: 'pass' },
    { name: 'undoing the newer merge first unblocks the older one; old spellings land back on the restored entry',
      check:
        rename('city', 'Makati', 'Makati City') + rename('city', 'Makati City', 'Pasig City') + rename('city', 'Pasig City', 'Quezon City') +
        `SELECT public.option_list_undo((SELECT max(id) FROM public.option_list_changes WHERE action = 'merge'), NULL);` +
        `SELECT public.option_list_undo((SELECT min(id) FROM public.option_list_changes WHERE action = 'merge'), NULL);` +
        assert(`${optId('city', 'Makati City')} IS NOT NULL AND ${optId('city', 'Pasig City')} IS NOT NULL`, 'entries not restored') +
        assert(`(SELECT option_id FROM public.option_list_aliases WHERE alias_norm = 'makati') = ${optId('city', 'Makati City')}`, 'old spelling not back on the restored entry') +
        assert(`(SELECT city FROM public.detachments WHERE id = '${id(1)}') = 'Makati City'`, 'records not restored through the chain'),
      expect: 'pass' },
    { name: 'undo of a delete brings back its old spellings',
      check:
        rename('city', 'Quezon City', 'QC') +
        `UPDATE public.employees SET city = NULL WHERE city = 'QC';` +
        `SELECT public.option_list_delete('city', ${optId('city', 'QC')}, NULL);` +
        assert(`NOT EXISTS (SELECT 1 FROM public.option_list_aliases WHERE alias_norm = 'quezon city')`, 'precondition: the delete cascaded the alias') +
        assert(`(SELECT detail->'source_aliases' FROM public.option_list_changes WHERE action = 'delete') = '["quezon city"]'::jsonb`, 'delete did not journal the old spellings') +
        `SELECT public.option_list_undo((SELECT max(id) FROM public.option_list_changes WHERE action = 'delete'), NULL);` +
        assert(`(SELECT option_id FROM public.option_list_aliases WHERE alias_norm = 'quezon city') = ${optId('city', 'QC')}`, 'old spelling not restored with the entry'),
      expect: 'pass' },
    { name: 'undo of a delete is refused when one of its old spellings now names another entry',
      check:
        rename('city', 'Quezon City', 'QC') +
        `UPDATE public.employees SET city = NULL WHERE city = 'QC';` +
        `SELECT public.option_list_delete('city', ${optId('city', 'QC')}, NULL);` +
        `INSERT INTO public.detachments (id, city) VALUES ('${id(94)}', 'quezon city');` +   // a stale form re-creates the old spelling as a new entry
        `SELECT public.option_list_undo((SELECT max(id) FROM public.option_list_changes WHERE action = 'delete'), NULL);`,
      expectError: 'option_undo_conflict' },
    // rev 3.3 (Codex P2): delete A, re-add A, rename it to B → alias "a" → B. Re-creating A would shadow
    // that alias. The deleted entry had NO old spellings, so only the new own-name check can refuse it;
    // the HINT check proves it was that check and not another conflict.
    { name: 'undo of a delete is refused when its OWN name is now another entry\'s old spelling; the refusal changes nothing',
      check:
        `UPDATE public.employees SET city = NULL WHERE city = 'Quezon City';` +
        `SELECT public.option_list_delete('city', ${optId('city', 'Quezon City')}, NULL);` +
        assert(`(SELECT detail->'source_aliases' FROM public.option_list_changes WHERE action = 'delete') = '[]'::jsonb`, 'precondition: the deleted entry had no old spellings') +
        `SELECT * FROM public.option_list_ensure('city', 'Quezon City', NULL);` +      // re-added under a NEW id
        rename('city', 'Quezon City', 'QC') +                                          // alias quezon city → QC
        `CREATE TEMP TABLE before_undo AS SELECT
           (SELECT string_agg(alias_norm || '>' || option_id, '|' ORDER BY alias_norm) FROM public.option_list_aliases) AS aliases,
           ${labels('city')} AS labels, (SELECT count(*) FROM public.option_list_changes) AS changes;` +
        `DO $u$ DECLARE v_hint text; BEGIN
           PERFORM public.option_list_undo((SELECT id FROM public.option_list_changes WHERE action = 'delete'), NULL);
           RAISE EXCEPTION 'delete undo was not refused (its own name is now an old spelling of QC)';
         EXCEPTION WHEN OTHERS THEN
           IF SQLERRM <> 'option_undo_conflict' THEN RAISE; END IF;
           GET STACKED DIAGNOSTICS v_hint = PG_EXCEPTION_HINT;
           IF v_hint NOT LIKE '%QC%' THEN RAISE EXCEPTION 'refused by the wrong check: %', v_hint; END IF;
         END $u$;` +
        assert(`(SELECT aliases FROM before_undo) = (SELECT string_agg(alias_norm || '>' || option_id, '|' ORDER BY alias_norm) FROM public.option_list_aliases)`, 'refused undo changed the aliases') +
        assert(`(SELECT labels FROM before_undo) = ${labels('city')}`, 'refused undo changed the list') +
        assert(`(SELECT changes FROM before_undo) = (SELECT count(*) FROM public.option_list_changes)`, 'refused undo journalled something') +
        assert(`(SELECT bool_and(undone_at IS NULL) FROM public.option_list_changes)`, 'refused undo marked a change undone') +
        assert(`(SELECT option_id FROM public.option_list_aliases WHERE alias_norm = 'quezon city') = ${optId('city', 'QC')}`, 'the alias no longer resolves to QC'),
      expect: 'pass' },
    { name: 'undo of a store-type merge is refused when the target type is gone',
      check:
        `SELECT public.store_type_merge('${id(73)}', '${id(72)}', NULL);` +
        `UPDATE public.stores SET store_type_id = NULL WHERE store_type_id = '${id(72)}';` +
        `DELETE FROM public.store_types WHERE id = '${id(72)}';` +
        `SELECT public.option_list_undo((SELECT max(id) FROM public.option_list_changes WHERE list_key = 'store_type'), NULL);`,
      expectError: 'option_undo_conflict' },
    { name: 'undo reports which records it restored, per table, and the change it undid',
      check:
        rename('city', 'Makati', 'Makati City') +
        `UPDATE public.detachments SET city = 'Pasig City' WHERE id = '${id(2)}';` +
        `CREATE TEMP TABLE u AS SELECT public.option_list_undo((SELECT max(id) FROM public.option_list_changes WHERE action = 'rename'), NULL) AS j;` +
        assert(`(SELECT j->'restored_ids'->'detachments' FROM u) @> '["${id(1)}","${id(3)}"]'::jsonb`, 'restored ids missing') +
        assert(`NOT coalesce((SELECT j->'restored_ids'->'detachments' FROM u) @> '["${id(2)}"]'::jsonb, true)`, 'a skipped row was reported restored') +
        assert(`(SELECT (j->>'list_key') || ':' || (j->>'action') || ':' || (j->>'from_label') || ':' || (j->>'to_label') FROM u) = 'city:rename:Makati:Makati City'`, 'undo result lacks the change identity'),
      expect: 'pass' },
    { name: 'recent changes: newest first, names, totals, undone and undo rows, limit clamp',
      check:
        `SELECT public.option_list_rename('city', ${optId('city', 'Makati')}, 'Makati City', '${id(1)}');` +
        `SELECT public.option_list_rename('city', ${optId('city', 'Makati City')}, 'Makati Metro', '${id(1)}');` +
        `SELECT public.option_list_undo((SELECT max(id) FROM public.option_list_changes WHERE action = 'rename'), '${id(1)}');` +
        `CREATE TEMP TABLE h AS SELECT * FROM public.option_list_recent_changes('city', 20);` +
        assert(`(SELECT array_agg(action ORDER BY id DESC) FROM h) = ARRAY['undo','rename','rename']`, 'order or actions wrong') +
        assert(`(SELECT actor_name FROM h ORDER BY id LIMIT 1) = 'Test Admin'`, 'actor name missing') +
        assert(`(SELECT total_affected FROM h ORDER BY id LIMIT 1) = 5`, 'total wrong (3 detachments + 2 sound-offs)') +
        assert(`(SELECT undone_by_name FROM h WHERE action = 'rename' ORDER BY id DESC LIMIT 1) = 'Test Admin'`, 'undone_by name missing') +
        assert(`(SELECT undo_of FROM h WHERE action = 'undo') = (SELECT max(id) FROM h WHERE action = 'rename')`, 'undo_of wrong') +
        assert(`(SELECT blocked_by FROM h ORDER BY id LIMIT 1) IS NULL`, 'the first rename should be undoable once the second is undone') +
        assert(`(SELECT count(*) FROM public.option_list_recent_changes('city', 1)) = 1`, 'limit not applied') +
        assert(`(SELECT count(*) FROM public.option_list_recent_changes('city', 999)) = 3`, 'limit not clamped'),
      expect: 'pass' },
    { name: 'recent changes marks a change blocked by a newer one',
      check: rename('city', 'Makati', 'Makati City') + rename('city', 'Makati City', 'Makati Metro') +
        assert(`(SELECT blocked_by FROM public.option_list_recent_changes('city', 20) WHERE id = (SELECT min(id) FROM public.option_list_changes)) = (SELECT max(id) FROM public.option_list_changes)`, 'blocked_by missing'),
      expect: 'pass' },
    { name: 'recent changes refuses an unknown list', check: `SELECT * FROM public.option_list_recent_changes('planet', 5);`, expectError: 'option_list_unknown' },
    { name: 'authenticated cannot read recent changes',
      check: as(1) + `SELECT * FROM public.option_list_recent_changes('city', 5);`,
      expectError: 'permission denied for function option_list_recent_changes' },
    { name: 'authenticated cannot call undo',
      check: as(1) + `SELECT public.option_list_undo(1, NULL);`,
      expectError: 'permission denied for function option_list_undo' },
    { name: 'authenticated cannot call the RPCs',
      check: as(1) + `SELECT * FROM public.option_list_usage('city');`,
      expectError: 'permission denied for function option_list_usage' },
    { name: 'anon cannot call rename',
      check: `SET ROLE anon; SELECT public.option_list_rename('city', '${id(1)}', 'x', NULL);`,
      expectError: 'permission denied for function option_list_rename' },
    { name: 'authenticated reads CITY rows only — never offense text',
      check: as(1) +
        assert(`(SELECT count(*) FROM public.option_list_values WHERE list_key = 'city') = 5`, 'authenticated city read wrong') +
        assert(`(SELECT count(*) FROM public.option_list_values WHERE list_key <> 'city') = 0`, 'authenticated can read non-city lists (offense text leak)'),
      expect: 'pass' },
    { name: 'authenticated cannot write the list',
      check: as(1) + `INSERT INTO public.option_list_values (list_key, label) VALUES ('city', 'Hack');`,
      expectError: 'permission denied for table option_list_values' },
    { name: 'authenticated cannot read aliases or the journal',
      check: as(1) + `SELECT * FROM public.option_list_changes;`,
      expectError: 'permission denied for table option_list_changes' },
    { name: 'anon cannot read the list',
      check: `SET ROLE anon; SELECT * FROM public.option_list_values;`,
      expectError: 'permission denied for table option_list_values' },
    { name: 'a guard (authenticated, no table grant) can still save a new city via the definer trigger',
      setup: `GRANT SELECT, INSERT, UPDATE ON public.detachments TO authenticated;`,
      check: as(1) + `INSERT INTO public.detachments (id, city) VALUES ('${id(93)}', 'Binangonan');` + `RESET ROLE;` +
        assert(`${optId('city', 'Binangonan')} IS NOT NULL`, 'trigger could not add for a non-privileged writer'),
      expect: 'pass' },
    { name: 'service_role can call the RPCs',
      check: `SET ROLE service_role;` + assert(`(SELECT count(*) FROM public.option_list_usage('city')) = 5`, 'service_role usage failed'),
      expect: 'pass' },
    { name: 'nct_label_merge moves tags, drops the source, journals',
      check:
        assert(`(public.nct_label_merge('${id(51)}', '${id(52)}', NULL)->>'moved')::int = 2`, 'wrong moved count') +
        assert(`(SELECT count(*) FROM public.non_conforming_tags WHERE label_id = '${id(52)}') = 2`, 'tags not moved') +
        assert(`NOT EXISTS (SELECT 1 FROM public.non_conforming_tag_labels WHERE id = '${id(51)}')`, 'source label not deleted') +
        assert(`(SELECT list_key || ':' || action FROM public.option_list_changes ORDER BY id DESC LIMIT 1) = 'nct_label:merge'`, 'nct merge not journalled'),
      expect: 'pass' },
    { name: 'nct_label_merge refuses source = target', check: `SELECT public.nct_label_merge('${id(51)}', '${id(51)}', NULL);`, expectError: 'merge_same_row' },
    { name: 'system labels are keyed', check:
        assert(`(SELECT system_key FROM public.non_conforming_tag_labels WHERE id = '${id(53)}') = 'rehire_clearance'`, 'rehire label not keyed') +
        assert(`(SELECT system_key FROM public.non_conforming_tag_labels WHERE id = '${id(54)}') = 'demand_pending_resignation'`, 'demand label not keyed'),
      expect: 'pass' },
    { name: 'a system label cannot be renamed', check: `UPDATE public.non_conforming_tag_labels SET label = 'Rehire OK' WHERE id = '${id(53)}';`, expectError: 'nct_label_locked' },
    { name: 'a system label cannot be merged away', check: `SELECT public.nct_label_merge('${id(53)}', '${id(52)}', NULL);`, expectError: 'nct_label_locked' },
    { name: 'a system label can be a merge TARGET',
      check: assert(`(public.nct_label_merge('${id(51)}', '${id(53)}', NULL)->>'moved')::int = 2`, 'merge into a system label refused'), expect: 'pass' },
    { name: 'NCT labels are unique case-insensitively',
      check: `INSERT INTO public.non_conforming_tag_labels (label) VALUES ('  late');`, expectError: 'duplicate key value violates unique constraint' },
    { name: 'store types: in-use delete is refused by the FK',
      check: `DELETE FROM public.store_types WHERE id = '${id(72)}';`, expectError: 'violates foreign key constraint' },
    { name: 'store types: unused delete is allowed',
      check: `DELETE FROM public.store_types WHERE id = '${id(73)}';` + assert(`NOT EXISTS (SELECT 1 FROM public.store_types WHERE id = '${id(73)}')`, 'unused delete failed'),
      expect: 'pass' },
    { name: 'store types are unique case-insensitively',
      check: `INSERT INTO public.store_types (name) VALUES ('MALL ');`, expectError: 'duplicate key value violates unique constraint' },
    { name: 'store_type_merge moves stores, drops the source, journals',
      check:
        assert(`(public.store_type_merge('${id(72)}', '${id(71)}', NULL)->>'moved')::int = 1`, 'wrong moved count') +
        assert(`(SELECT count(*) FROM public.stores WHERE store_type_id = '${id(71)}') = 2`, 'stores not moved') +
        assert(`(SELECT usage FROM public.store_type_usage() WHERE id = '${id(71)}') = 2`, 'store_type_usage wrong') +
        assert(`(SELECT list_key FROM public.option_list_changes ORDER BY id DESC LIMIT 1) = 'store_type'`, 'store merge not journalled'),
      expect: 'pass' },

    // ── C-1 (Codex P2): old spellings are the entry's records too ──
    // rename A→B; a record saved as "B" AFTER the rename is not in the journal; undoing the rename restores A and
    // aliases b → A, so "B" is now A's OLD spelling. It must still count as A's use, block deleting A, and be
    // rewritten (and journalled with before = "B") by the next rename of A.
    { name: 'C-1: a record saved under a renamed-away spelling counts as use, blocks delete, and follows the next rename',
      check:
        rename('city', 'Makati', 'Makati City') +
        `INSERT INTO public.employees VALUES ('${id(15)}', 'Makati City', NULL);` +
        `SELECT public.option_list_undo((SELECT max(id) FROM public.option_list_changes WHERE action = 'rename'), NULL);` +
        assert(`(SELECT city FROM public.employees WHERE id = '${id(15)}') = 'Makati City'`, 'precondition: undo must leave a record saved after the rename alone') +
        assert(`(SELECT option_id FROM public.option_list_aliases WHERE alias_norm = 'makati city') = ${optId('city', 'Makati')}`, 'precondition: "Makati City" is now an old spelling of Makati') +
        assert(`${usage('city', 'Makati')} = 6`, 'usage must count the record under the old spelling (3 detachments + 2 soundoff rows + 1 employee)') +
        assert(`((SELECT public.option_list_delete('city', ${optId('city', 'Makati')}, NULL))->>'deleted')::boolean = false`, 'delete of an entry whose old spelling is still in use succeeded') +
        assert(`${optId('city', 'Makati')} IS NOT NULL`, 'entry removed although a record still uses its old spelling') +
        rename('city', 'Makati', 'Makati Metro') +
        assert(`(SELECT city FROM public.employees WHERE id = '${id(15)}') = 'Makati Metro'`, 'the next rename missed the record under the old spelling') +
        assert(`(SELECT r->>'before' FROM public.option_list_changes c, jsonb_array_elements(c.affected_rows->'employees') r WHERE c.id = (SELECT max(id) FROM public.option_list_changes) AND r->>'id' = '${id(15)}') = 'Makati City'`, 'journal lost the old-spelling prior value'),
      expect: 'pass' },
    // Delete is judged on the old spellings too: here the ONLY record left on the entry holds its old spelling.
    { name: 'C-1: delete is refused when only a record under the entry\'s old spelling still uses it',
      check:
        rename('city', 'Quezon City', 'QC') +
        `INSERT INTO public.employees VALUES ('${id(15)}', 'QC', NULL);` +
        `SELECT public.option_list_undo((SELECT max(id) FROM public.option_list_changes WHERE action = 'rename'), NULL);` +
        `UPDATE public.employees SET city = NULL WHERE id = '${id(12)}';` +
        assert(`(SELECT city FROM public.employees WHERE id = '${id(15)}') = 'QC'`, 'precondition: the record holds the old spelling') +
        assert(`NOT EXISTS (SELECT 1 FROM public.employees WHERE lower(city) = 'quezon city')`, 'precondition: no record holds the entry own spelling') +
        assert(`((SELECT public.option_list_delete('city', ${optId('city', 'Quezon City')}, NULL))->>'deleted')::boolean = false`, 'delete succeeded although a record still holds an old spelling of the entry') +
        assert(`${optId('city', 'Quezon City')} IS NOT NULL`, 'entry removed despite a record under its old spelling'),
      expect: 'pass' },
    // A soundoff row holding both the entry's spelling and its old one counts ONCE under that entry.
    { name: 'C-1: a soundoff row holding both the entry and its old spelling counts once',
      setup: `INSERT INTO public.sa_soundoffs VALUES ('${id(37)}', ARRAY['Makati','Makati City']);`,
      check:
        rename('city', 'Makati', 'Makati City') +
        assert(`(SELECT cities FROM public.sa_soundoffs WHERE id = '${id(37)}') = ARRAY['Makati City']`, 'precondition: the rename collapsed the row') +
        `SELECT public.option_list_undo((SELECT max(id) FROM public.option_list_changes WHERE action = 'rename'), NULL);` +
        assert(`(SELECT cities FROM public.sa_soundoffs WHERE id = '${id(37)}') = ARRAY['Makati','Makati City']`, 'precondition: undo restored the exact legacy array (entry + old spelling in one row)') +
        assert(`${usage('city', 'Makati')} = 6`, 'usage wrong: 3 detachments + soundoff rows 31, 34 and 37, the last counted ONCE although it holds two spellings of the entry'),
      expect: 'pass' },
    // A later rename of A flags the non-manual pin of a row that held an OLD spelling; manual pins stay.
    { name: 'C-1: a later rename flags a non-manual pin on an old-spelling detachment row (manual pins stay)',
      check:
        rename('city', 'Makati', 'Makati City') +
        `INSERT INTO public.detachments (id, city, geocode_source, geocode_stale) VALUES ('${id(95)}', 'Makati City', 'google', false), ('${id(96)}', 'Makati City', 'manual', false);` +
        `SELECT public.option_list_undo((SELECT max(id) FROM public.option_list_changes WHERE action = 'rename'), NULL);` +
        assert(`(SELECT city FROM public.detachments WHERE id = '${id(95)}') = 'Makati City'`, 'precondition: the row holds the old spelling') +
        rename('city', 'Makati', 'Makati Metro') +
        assert(`(SELECT city FROM public.detachments WHERE id = '${id(95)}') = 'Makati Metro'`, 'old-spelling row not rewritten') +
        assert(`(SELECT geocode_stale FROM public.detachments WHERE id = '${id(95)}')`, 'old-spelling google pin not flagged stale') +
        assert(`(SELECT city FROM public.detachments WHERE id = '${id(96)}') = 'Makati Metro'`, 'old-spelling manual row not rewritten') +
        assert(`NOT (SELECT geocode_stale FROM public.detachments WHERE id = '${id(96)}')`, 'manual pin was flagged') +
        assert(`(SELECT (r->>'stale_before')::boolean FROM public.option_list_changes c, jsonb_array_elements(c.affected_rows->'detachments') r WHERE c.id = (SELECT max(id) FROM public.option_list_changes) AND r->>'id' = '${id(95)}') = false`, 'journal lost the prior geocode_stale of the old-spelling row'),
      expect: 'pass' },
    // Staleness is judged PER ROW: a case-only rename moves no label-spelled row's name, but an old-spelling row
    // DOES change name (Makati City → MAKATI), so only it is flagged.
    { name: 'C-1: a case-only rename flags the old-spelling row (its name moved) but not the label-spelled rows',
      check:
        rename('city', 'Makati', 'Makati City') +
        `INSERT INTO public.detachments (id, city, geocode_source, geocode_stale) VALUES ('${id(95)}', 'Makati City', 'google', false);` +
        `SELECT public.option_list_undo((SELECT max(id) FROM public.option_list_changes WHERE action = 'rename'), NULL);` +
        rename('city', 'Makati', 'MAKATI') +
        assert(`(SELECT city FROM public.detachments WHERE id = '${id(95)}') = 'MAKATI'`, 'old-spelling row not rewritten by the case-only rename') +
        assert(`(SELECT geocode_stale FROM public.detachments WHERE id = '${id(95)}')`, 'the old-spelling row changed name but was not flagged stale') +
        assert(`(SELECT city FROM public.detachments WHERE id = '${id(1)}') = 'MAKATI'`, 'label-spelled row not re-cased') +
        assert(`NOT (SELECT geocode_stale FROM public.detachments WHERE id = '${id(1)}')`, 'a case-only change flagged a label-spelled row'),
      expect: 'pass' },
    // ── C-2 (Codex P2): a stale form saves the old city with its old coordinates marked fresh ──
    { name: 'C-2: a stale save of an old city spelling is resolved through the alias AND flagged stale',
      check:
        rename('city', 'Makati', 'Makati City') +
        `UPDATE public.detachments SET geocode_stale = false WHERE id = '${id(1)}';` +
        `UPDATE public.detachments SET city = 'Makati', geocode_stale = false WHERE id = '${id(1)}';` +
        assert(`(SELECT city FROM public.detachments WHERE id = '${id(1)}') = 'Makati City'`, 'the stale spelling was not resolved through the alias') +
        assert(`(SELECT geocode_stale FROM public.detachments WHERE id = '${id(1)}')`, 'coordinates resolved for the OLD city were saved as fresh'),
      expect: 'pass' },
    { name: 'C-2: ... but a MANUAL pin stays as it was',
      check:
        rename('city', 'Makati', 'Makati City') +
        `UPDATE public.detachments SET city = 'Makati', geocode_stale = false WHERE id = '${id(2)}';` +
        assert(`(SELECT city FROM public.detachments WHERE id = '${id(2)}') = 'Makati City'`, 'the stale spelling was not resolved through the alias (manual row)') +
        assert(`NOT (SELECT geocode_stale FROM public.detachments WHERE id = '${id(2)}')`, 'a manual pin was flagged stale'),
      expect: 'pass' },
    { name: 'C-2: ... and a case/space-only variant of the current label flags nothing',
      check:
        rename('city', 'Makati', 'Makati City') +
        `UPDATE public.detachments SET geocode_stale = false WHERE id = '${id(1)}';` +
        `UPDATE public.detachments SET city = '  makati   city  ', geocode_stale = false WHERE id = '${id(1)}';` +
        assert(`(SELECT city FROM public.detachments WHERE id = '${id(1)}') = 'Makati City'`, 'the variant was not canonicalised') +
        assert(`NOT (SELECT geocode_stale FROM public.detachments WHERE id = '${id(1)}')`, 'a case/space-only canonicalisation flagged the pin stale'),
      expect: 'pass' },
  ],
}
