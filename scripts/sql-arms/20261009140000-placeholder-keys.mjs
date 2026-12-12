// replay-ok: disposable-container fixture for 20261009140000 (never runs against a real database)
// Arms for PR F: the placeholder-key trigger (F1) and the renewal sweep backlog (F2).
// Spec: docs/superpowers/specs/2026-10-08-error-text-and-inbox-design.md (PR F)
import fs from 'node:fs'

const MIG = 'supabase/migrations/20261009140000_placeholder_keys.sql'
const payload = fs.readFileSync(MIG, 'utf8')
const PRD = fs.readFileSync('supabase/migrations/20261006200000_render_followups_additive.sql', 'utf8')
const SYNC = fs.readFileSync('supabase/migrations/20260604170000_employee_fullname_canonical_trigger.sql', 'utf8')

const between = (txt, from, to) => {
  const a = txt.indexOf(from)
  const b = a < 0 ? -1 : txt.indexOf(to, a + from.length)
  if (a < 0 || b < 0) throw new Error(`fixture slice not found: ${from.slice(0, 50)} … ${to.slice(0, 50)}`)
  return txt.slice(a, b)
}
// PR D's claim RPC + open/name key columns + indexes: the world PR F's trigger lands in.
const CLAIM_SQL = between(PRD, '-- ── (b) DMC same-name placeholder', '-- ── (d) manhour archive')
// PR D's sweeper exactly as it was BEFORE PR F; the equivalence arm compares the refactor against this copy.
const SWEEP_OLD_SQL = between(PRD, '-- ── (g) renewal orphan-scan sweeper', '-- A renewal submission may only reference')
const OLD_COPY = SWEEP_OLD_SQL.split('public.get_orphan_renewal_scans').join('public.zz_old_orphans')

const FIXTURE = `
CREATE SCHEMA IF NOT EXISTS storage;
CREATE TABLE storage.objects (id uuid PRIMARY KEY DEFAULT gen_random_uuid(), bucket_id text, name text, created_at timestamptz DEFAULT now());
CREATE TABLE public.employees (id uuid PRIMARY KEY DEFAULT gen_random_uuid(), tag text, detachment_id uuid, full_name text,
  first_name text, middle_name text, last_name text, suffix text,
  employee_type text DEFAULT 'guard', is_placeholder boolean DEFAULT false, guard_code text, status text,
  created_at timestamptz DEFAULT now());
CREATE TABLE public.dmc_added_guards (detachment_id uuid, guard_id uuid REFERENCES public.employees(id), period_start date, period_end date,
  added_by uuid, UNIQUE (detachment_id, guard_id, period_start, period_end));
CREATE TABLE public.dtr_entries (guard_id uuid REFERENCES public.employees(id), work_date date);
CREATE TABLE public.claim_log (tag text, guard_id uuid, outcome text);
CREATE TABLE public.doc201_renewal_submissions (id uuid PRIMARY KEY DEFAULT gen_random_uuid(), status text DEFAULT 'pending', file_path text NOT NULL,
  updated_at timestamptz NOT NULL DEFAULT now());
CREATE TABLE public.employee_document_records (id uuid PRIMARY KEY DEFAULT gen_random_uuid(), file_path text);
${SYNC}
${CLAIM_SQL}
${OLD_COPY}
GRANT ALL ON ALL TABLES IN SCHEMA public TO service_role;   -- the runner's roles are plain roles: no implicit access
`

// ── helpers ─────────────────────────────────────────────────────────────────────────────────
const A = "'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa'"
const B = "'bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb'"
const U = "'cccccccc-cccc-cccc-cccc-cccccccccccc'"
const P = ['2026-10-01', '2026-10-15']
const PAIRS = "ARRAY['dmc_added_guards.guard_id','dtr_entries.guard_id']"
// coalesce: a NULL comparison must FAIL the assertion, not slip past IF NOT
const assert = (cond, msg) => `DO $t$ BEGIN IF NOT coalesce((${cond}), false) THEN RAISE EXCEPTION '${msg}'; END IF; END $t$;`

const arms = []
const arm = (a) => { arms.push(a); return a }
// A CONTROL = an existing arm re-run against a MUTATED payload; it must go red with `msg`.
const control = (armName, mutantPayload, msg, extra = {}) => {
  const base = arms.find((a) => a.name === armName)
  if (!base) throw new Error(`control: no arm named "${armName}"`)
  const { expect, ...rest } = base   // eslint-disable-line no-unused-vars
  const n = arms.filter((a) => a.name.startsWith(`CONTROL ${armName}`)).length
  arms.push({ ...rest, ...extra, name: n ? `CONTROL ${armName} (#${n + 1})` : `CONTROL ${armName}`, payload: mutantPayload, expectError: msg })
}
// Replace the ONE line of the migration that carries `marker`. 0 or 2 matches is a hard error (a vacuous control).
const mut = (marker, fn) => {
  const lines = payload.split('\n')
  const hits = lines.flatMap((l, i) => (l.includes(marker) ? [i] : []))
  if (hits.length !== 1) throw new Error(`mutant ${marker}: marker found on ${hits.length} lines — the control would be vacuous`)
  lines[hits[0]] = fn(lines[hits[0]])
  const out = lines.join('\n')
  if (out === payload) throw new Error(`mutant ${marker}: the mutation changed nothing`)
  return out
}

// storage / renewal rows
const obj = (name, ageH, bucket = 'employee-documents') =>
  `INSERT INTO storage.objects (bucket_id, name, created_at) VALUES ('${bucket}', '${name}', now() - interval '${ageH} hours');`
const sub = (path, status, ageH) =>
  `INSERT INTO public.doc201_renewal_submissions (file_path, status, updated_at) VALUES ('${path}', '${status}', now() - interval '${ageH} hours');`
const rec = (path) => `INSERT INTO public.employee_document_records (file_path) VALUES ('${path}');`
const backlog = (col) => `(SELECT ${col} FROM public.renewal_sweep_backlog())`

// The backlog world. pending = a, b, d, e, f (no age floor; a withdrawn row of ANY age does not reference) = 5.
// due_now = a, e (48h floor on the object AND on the withdrawal) = 2.
const BACKLOG_WORLD = [
  obj('renewals/a', 72),                                           // orphan: pending + due
  obj('renewals/b', 72), sub('renewals/b', 'withdrawn', 0),        // withdrawn just now: pending, NOT due
  obj('renewals/c', 72), rec('renewals/c'),                        // approved copy references it: neither
  obj('renewals/d', 1),                                            // too young: pending, NOT due
  obj('renewals/e', 72), sub('renewals/e', 'withdrawn', 72),       // withdrawn long ago: pending + due
  obj('renewals/f', 10), sub('renewals/f', 'withdrawn', 100),      // young object, old withdrawal: pending, NOT due
  obj('renewals/h', 72), sub('renewals/h', 'pending', 72),         // live submission: neither
  obj('renewals/r', 72), sub('renewals/r', 'rejected', 72),        // rejected scans are kept: neither
  obj('renewals/z', 72, 'photos'),                                 // other bucket: ignored
  obj('other/y', 72),                                              // other folder: ignored
].join('\n')
// Mixed ages 0..120h with every reference kind, for the "no drift" and equivalence arms.
const AGE_WORLD = `
INSERT INTO storage.objects (bucket_id, name, created_at)
  SELECT 'employee-documents', 'renewals/age' || h, now() - make_interval(hours => h) FROM generate_series(0, 120) h;
INSERT INTO public.doc201_renewal_submissions (file_path, status, updated_at)
  SELECT 'renewals/age' || h, 'withdrawn', now() - make_interval(hours => 2 * h) FROM generate_series(0, 120) h WHERE h % 5 = 0;
INSERT INTO public.doc201_renewal_submissions (file_path, status, updated_at)
  SELECT 'renewals/age' || h, 'pending', now() FROM generate_series(0, 120) h WHERE h % 7 = 0 AND h % 5 <> 0;
INSERT INTO public.doc201_renewal_submissions (file_path, status, updated_at)
  SELECT 'renewals/age' || h, 'rejected', now() FROM generate_series(0, 120) h WHERE h % 13 = 0 AND h % 5 <> 0 AND h % 7 <> 0;
INSERT INTO public.employee_document_records (file_path)
  SELECT 'renewals/age' || h FROM generate_series(0, 120) h WHERE h % 11 = 0;
`
const sameRows = (args) => `
  ${assert(`(SELECT array_agg(name ORDER BY created_at, name) FROM public.get_orphan_renewal_scans(${args}))
            IS NOT DISTINCT FROM (SELECT array_agg(name ORDER BY created_at, name) FROM public.zz_old_orphans(${args}))`,
    `refactor differs from PR D for (${args})`)}`

// ── F2 arms ─────────────────────────────────────────────────────────────────────────────────
arm({ name: 'backlog-empty-world: exactly one row, zeros and a NULL oldest',
  check: assert(`(SELECT count(*) FROM public.renewal_sweep_backlog()) = 1 AND ${backlog('pending')} = 0 AND ${backlog('due_now')} = 0 AND ${backlog('oldest')} IS NULL`,
    'empty backlog shape wrong'),
  expect: 'pass' })
arm({ name: 'backlog-counts: pending has no age floor and any withdrawn row stops referencing; due_now is tonight\'s selection; oldest is the oldest pending object',
  setup: BACKLOG_WORLD,
  check: `${assert(`${backlog('pending')} = 5 AND ${backlog('due_now')} = 2`, 'backlog counts wrong (want pending 5, due 2)')}
    ${assert(`${backlog('oldest')} = (SELECT min(created_at) FROM storage.objects WHERE name IN ('renewals/a','renewals/b','renewals/e'))`, 'backlog oldest wrong')}`,
  expect: 'pass' })
arm({ name: 'backlog-no-drift: due_now equals the sweeper\'s uncapped count over mixed ages and every reference kind',
  setup: AGE_WORLD,
  check: `${assert(`${backlog('due_now')} = (SELECT count(*) FROM public.get_orphan_renewal_scans(48, 1000))`, 'backlog due_now drifted from the sweeper')}
    ${assert(`${backlog('due_now')} > 10`, 'drift world too small: the arm is toothless')}
    ${assert(`${backlog('pending')} > ${backlog('due_now')}`, 'pending must exceed due_now in the drift world')}`,
  expect: 'pass' })
arm({ name: 'sweeper-equivalence: the refactor returns exactly what PR D\'s function returned (names, order, cap, floor)',
  setup: AGE_WORLD,
  check: `${assert(`(SELECT count(*) FROM public.zz_old_orphans(48, 1000)) > 10`, 'equivalence world too small: the arm is toothless')}
    ${sameRows('48, 1000')} ${sameRows('72, 1000')} ${sameRows('0, 5')} ${sameRows('48, 0')} ${sameRows('NULL, NULL')}`,
  expect: 'pass' })
arm({ name: 'sweeper-48h-floor-and-cap: a threshold below 48h is not honoured; limit is capped at 1000',
  setup: `${obj('renewals/a', 72)} ${obj('renewals/d', 1)}
    INSERT INTO storage.objects (bucket_id, name, created_at)
      SELECT 'employee-documents', 'renewals/g' || i, now() - interval '72 hours' FROM generate_series(1, 1100) i;`,
  check: `${assert(`(SELECT count(*) FROM public.get_orphan_renewal_scans(0, 5000)) = 1000`, 'cap or floor changed')}
    ${assert(`NOT EXISTS (SELECT 1 FROM public.get_orphan_renewal_scans(0, 5000) WHERE name = 'renewals/d')`, 'a 1h-old scan was selected')}`,
  expect: 'pass' })
arm({ name: 'backlog-uncapped: 1,300 eligible objects are ALL counted while the sweeper stays capped at 1,000',
  setup: `INSERT INTO storage.objects (bucket_id, name, created_at)
    SELECT 'employee-documents', 'renewals/u' || i, now() - interval '72 hours' FROM generate_series(1, 1300) i;`,
  check: `${assert(`${backlog('pending')} = 1300 AND ${backlog('due_now')} = 1300`, 'backlog is capped or miscounted (want 1300 and 1300)')}
    ${assert(`(SELECT count(*) FROM public.get_orphan_renewal_scans(48, 5000)) = 1000`, 'the sweeper cap changed')}`,
  expect: 'pass' })
arm({ name: 'edr-index: employee_document_records has a file_path index (the predicate runs once per object)',
  check: assert(`EXISTS (SELECT 1 FROM pg_indexes WHERE schemaname = 'public' AND tablename = 'employee_document_records' AND indexdef LIKE '%(file_path)%')`,
    'employee_document_records has no file_path index'),
  expect: 'pass' })
arm({ name: 'f2-grants: sweeper, predicate and backlog are service_role only',
  check: ['public.get_orphan_renewal_scans(integer,integer)', 'public._renewal_scan_unreferenced(text,timestamptz)', 'public.renewal_sweep_backlog()']
    .map((f) => `${assert(`NOT has_function_privilege('anon','${f}','EXECUTE') AND NOT has_function_privilege('authenticated','${f}','EXECUTE') AND has_function_privilege('service_role','${f}','EXECUTE')`, `${f.split('(')[0]} grants wrong`)}`).join('\n'),
  expect: 'pass' })
arm({ name: 'backlog-service-role-callable: the definer body reads storage.objects for service_role, and the predicate works directly',
  setup: BACKLOG_WORLD,
  check: `SET ROLE service_role;
    ${assert(`${backlog('pending')} = 5`, 'service_role did not get the backlog')}
    ${assert(`public._renewal_scan_unreferenced('renewals/a', now()) AND NOT public._renewal_scan_unreferenced('renewals/c', now())`, 'predicate wrong for service_role')}`,
  expect: 'pass' })
arm({ name: 'backlog-authenticated-denied: a signed-in session is refused',
  check: 'SET ROLE authenticated; SELECT * FROM public.renewal_sweep_backlog();',
  expectError: 'permission denied for function renewal_sweep_backlog' })
arm({ name: 'predicate-anon-denied: anon is refused',
  check: "SET ROLE anon; SELECT public._renewal_scan_unreferenced('renewals/a', now());",
  expectError: 'permission denied for function _renewal_scan_unreferenced' })

// ── F2 mutation CONTROLS: each must go red, naming the arm it breaks ────────────────────────
// The predicate stops looking at employee_document_records: an approved copy's scan becomes sweepable.
const M_PRED_NO_RECORDS = mut('@pred-records', () => '     AND true;')
control('backlog-counts: pending has no age floor and any withdrawn row stops referencing; due_now is tonight\'s selection; oldest is the oldest pending object',
  M_PRED_NO_RECORDS, 'backlog counts wrong (want pending 5, due 2)')
control('sweeper-equivalence: the refactor returns exactly what PR D\'s function returned (names, order, cap, floor)',
  M_PRED_NO_RECORDS, 'refactor differs from PR D for (48, 1000)')
// pending gets PR D's 48h cutoff instead of "infinity": a recently withdrawn scan stops counting as pending.
control('backlog-counts: pending has no age floor and any withdrawn row stops referencing; due_now is tonight\'s selection; oldest is the oldest pending object',
  mut('@pending-cutoff', () => "     AND public._renewal_scan_unreferenced(o.name, now() - interval '48 hours');"),
  'backlog counts wrong (want pending 5, due 2)')
// The backlog silently caps itself at the sweeper's 1000 (an easy mistake when copying the sweeper's shape).
control('backlog-uncapped: 1,300 eligible objects are ALL counted while the sweeper stays capped at 1,000',
  mut('@backlog-from', () => '    FROM (SELECT * FROM storage.objects ORDER BY created_at, name LIMIT 1000) o   -- capped for the control arm'),
  'backlog is capped or miscounted')
// The index is dropped.
control('edr-index: employee_document_records has a file_path index (the predicate runs once per object)',
  mut('@edr-index', () => '-- index removed for the control arm'), 'employee_document_records has no file_path index')

// ── F1 helpers ──────────────────────────────────────────────────────────────────────────────
const JUAN = 'juan dela cruz'
const PEDRO = 'pedro santos'
const lit = (v) => (v === null ? 'NULL' : `'${v}'`)
// A placeholder employee row addressed by `tag`. Keys are written only from `inject` (columns exist after PR D's slice).
const E = (tag, det, name, { ph = true, code = null, type = 'guard', open = null, nameKey = null } = {}) =>
  `INSERT INTO public.employees (tag, detachment_id, full_name, employee_type, is_placeholder, guard_code, placeholder_open_key, placeholder_name_key, status)
   VALUES ('${tag}', ${det}, ${name === null ? 'NULL' : `'${name}'`}, '${type}', ${ph}, ${code === null ? 'NULL' : `'${code}'`}, ${lit(open)}, ${lit(nameKey)}, 'on_duty');`
// The usual subject: tag 'h', detachment A, an OPEN holder of 'juan dela cruz'. Override to retire it ({ open: null }).
const H = (o = {}) => E('h', A, 'Juan Dela Cruz', { open: JUAN, nameKey: JUAN, ...o })
const upd = (set, tag = 'h') => `UPDATE public.employees SET ${set} WHERE tag = '${tag}';`
// Exactly one row with that tag, with exactly these keys (NULL-safe). The message prefix `<tag>: expected open=` is matched by the CONTROLs.
const keys = (tag, open, nameKey) => assert(
  `(SELECT count(*) FROM public.employees WHERE tag = '${tag}') = 1 AND
   (SELECT (placeholder_open_key IS NOT DISTINCT FROM ${lit(open)}) AND (placeholder_name_key IS NOT DISTINCT FROM ${lit(nameKey)}) FROM public.employees WHERE tag = '${tag}')`,
  `${tag}: expected open=${open} name=${nameKey}`)
const holdersOf = (k) => `(SELECT count(*) FROM public.employees WHERE detachment_id = ${A} AND placeholder_open_key = '${k}')`
// The claim RPC as service_role, result logged under `tag`.
const logged = (tag, name, per = P, det = A) =>
  `SET ROLE service_role; INSERT INTO public.claim_log SELECT '${tag}', guard_id, outcome FROM public.dmc_claim_free_text_placeholder(${det}, '${name}', '${per[0]}', '${per[1]}', ${U}, ${PAIRS}); RESET ROLE;`
const outcomeIs = (tag, outcome) => assert(`(SELECT count(*) FROM public.claim_log WHERE tag = '${tag}') = 1 AND (SELECT outcome FROM public.claim_log WHERE tag = '${tag}') = '${outcome}'`, `claim ${tag}: expected ${outcome}`)
const claimedId = (tag) => `(SELECT guard_id FROM public.claim_log WHERE tag = '${tag}')`
const idOfTag = (tag) => `(SELECT id FROM public.employees WHERE tag = '${tag}')`

// ── F1 arms: promotion (rule 2) ─────────────────────────────────────────────────────────────
arm({ name: 'promote: guard_code set → open key cleared, name key kept',
  inject: H(), check: `${upd("guard_code = 'G1'")} ${keys('h', null, JUAN)}`, expect: 'pass' })
arm({ name: 'promote: is_placeholder false → open key cleared, name key kept',
  inject: H(), check: `${upd('is_placeholder = false')} ${keys('h', null, JUAN)}`, expect: 'pass' })
arm({ name: 'promote: employee_type reclassified → open key cleared, name key kept',
  inject: H(), check: `${upd("employee_type = 'supervisor'")} ${keys('h', null, JUAN)}`, expect: 'pass' })
arm({ name: 'promote: detachment cleared → open key cleared, name key kept',
  inject: H(), check: `${upd('detachment_id = NULL')} ${keys('h', null, JUAN)}`, expect: 'pass' })
arm({ name: 'SYNTHETIC promote + rename in one UPDATE (not the real reseed path, see the reseed arm) → open key cleared, name key stays the OLD name',
  inject: H(), check: `${upd("guard_code = 'G2', full_name = 'Cruz, Juan', status = 'on_duty'")} ${keys('h', null, JUAN)}`, expect: 'pass' })
arm({ name: 'reseed name-match shape (the REAL path: one set-based UPDATE … FROM with COALESCE(detachment_id)): a moved placeholder is re-keyed, an unmoved one is untouched, a taken name stays taken',
  inject: `${E('m1', A, 'Moving One', { open: 'moving one', nameKey: 'moving one' })} ${E('m2', A, 'Staying Two', { open: 'staying two', nameKey: 'staying two' })}
    ${E('m3', A, 'Moving Three', { open: 'moving three', nameKey: 'moving three' })} ${E('q', B, 'Moving Three', { open: 'moving three', nameKey: 'moving three' })}`,
  check: `UPDATE public.employees e SET status = i.status, detachment_id = COALESCE(i.det, e.detachment_id)
      FROM (VALUES ('m1', ${B}::uuid, 'on_duty'), ('m2', NULL::uuid, 'on_duty'), ('m3', ${B}::uuid, 'on_duty')) AS i(tag, det, status)
     WHERE e.tag = i.tag;
    ${assert(`(SELECT detachment_id FROM public.employees WHERE tag = 'm1') = ${B}`, 'reseed arm: m1 did not move')}
    ${keys('m1', 'moving one', 'moving one')} ${keys('m2', 'staying two', 'staying two')}
    ${keys('m3', null, 'moving three')} ${keys('q', 'moving three', 'moving three')}`, expect: 'pass' })
arm({ name: 'promoted row stays closed after it re-qualifies (guard_code cleared again)',
  inject: H(), check: `${upd("guard_code = 'G1'")} ${upd('guard_code = NULL')} ${keys('h', null, JUAN)}`, expect: 'pass' })
arm({ name: 'promoted real employee renamed later keeps its historical name key (no re-keying of non-placeholders)',
  inject: H(), check: `${upd('is_placeholder = false')} ${upd("full_name = 'Somebody Else'")} ${keys('h', null, JUAN)}`, expect: 'pass' })

// ── rename (rule 3, D3) ─────────────────────────────────────────────────────────────────────
arm({ name: 'rename: open holder → BOTH keys move to the new name',
  inject: H(), check: `${upd("full_name = 'Pedro Santos'")} ${keys('h', PEDRO, PEDRO)}`, expect: 'pass' })
arm({ name: 'rename into a name another row holds → name key moves, open key NULL, the other holder untouched',
  inject: `${H()} ${E('p', A, 'Pedro Santos', { open: PEDRO, nameKey: PEDRO })}`,
  check: `${upd("full_name = 'Pedro Santos'")} ${keys('h', null, PEDRO)} ${keys('p', PEDRO, PEDRO)}`, expect: 'pass' })
arm({ name: 'rename: a RETIRED row → name key moves, open key stays NULL',
  inject: H({ open: null }), check: `${upd("full_name = 'Pedro Santos'")} ${keys('h', null, PEDRO)}`, expect: 'pass' })
arm({ name: 'rename: same normalized name (case and spaces only) → keys untouched',
  inject: H(), check: `${upd("full_name = '  JUAN   dela  cruz '")} ${keys('h', JUAN, JUAN)}`, expect: 'pass' })
arm({ name: 'rename: suffix-only edit with the same name → keys untouched',
  inject: H(), check: `${upd("suffix = 'Jr.'")} ${keys('h', JUAN, JUAN)}`, expect: 'pass' })
arm({ name: 'NBSP: renaming to a NBSP-spelled name folds to the same key as the plain-space spelling',
  inject: H(), check: `${upd("full_name = 'Pedro' || chr(160) || 'Santos'")} ${keys('h', PEDRO, PEDRO)}`, expect: 'pass' })
arm({ name: 'NBSP: renaming into a name held under a plain-space key finds that holder (no unique violation)',
  inject: `${H()} ${E('p', A, 'Pedro Santos', { open: PEDRO, nameKey: PEDRO })}`,
  check: `${upd("full_name = 'Pedro' || chr(160) || chr(160) || 'Santos'")} ${keys('h', null, PEDRO)} ${keys('p', PEDRO, PEDRO)}`, expect: 'pass' })
arm({ name: 'NBSP: a NBSP-only change of the same name is a no-op',
  inject: H(), check: `${upd("full_name = 'Juan' || chr(160) || 'Dela Cruz'")} ${keys('h', JUAN, JUAN)}`, expect: 'pass' })
arm({ name: 'blank rename (whitespace only) → no longer answers to a name: open key cleared, name key kept',
  inject: H(), check: `${upd("full_name = '   '")} ${keys('h', null, JUAN)}`, expect: 'pass' })
arm({ name: 'parts-only rename through trg_employees_sync_full_name → keys follow the FINAL full_name',
  inject: `INSERT INTO public.employees (tag, detachment_id, full_name, first_name, last_name, is_placeholder, placeholder_open_key, placeholder_name_key)
    VALUES ('h', ${A}, 'Cruz, Juan', 'Juan', 'Cruz', true, 'cruz, juan', 'cruz, juan');`,
  check: `${upd("last_name = 'Santos'")}
    ${assert(`(SELECT full_name FROM public.employees WHERE tag = 'h') = 'Santos, Juan'`, 'the sync trigger did not run: the arm is toothless')}
    ${keys('h', 'santos, juan', 'santos, juan')}`, expect: 'pass' })
arm({ name: 'non-placeholder employee: updates leave the keys alone',
  inject: E('r', A, 'Real Guy', { ph: false, code: 'G5' }),
  check: `${upd("full_name = 'Real Guy Two', detachment_id = " + B, 'r')} ${keys('r', null, null)}`, expect: 'pass' })
arm({ name: 'keyless legacy placeholder (no name key) is left for the claim RPC to adopt',
  inject: E('l', A, 'Juan Dela Cruz', { open: null, nameKey: null }),
  check: `${upd("full_name = 'Pedro Santos'", 'l')} ${keys('l', null, null)}`, expect: 'pass' })
arm({ name: 'bulk rename: two placeholders into ONE free name in ONE statement → exactly one open holder, no unique violation',
  inject: `${E('h1', A, 'Ana A', { open: 'ana a', nameKey: 'ana a' })} ${E('h2', A, 'Bea B', { open: 'bea b', nameKey: 'bea b' })}`,
  check: `UPDATE public.employees SET full_name = 'Maria Clara' WHERE tag IN ('h1', 'h2');
    ${assert(`${holdersOf('maria clara')} = 1`, 'bulk rename: not exactly one open holder')}
    ${assert(`(SELECT count(*) FROM public.employees WHERE placeholder_name_key = 'maria clara') = 2`, 'bulk rename: both rows must carry the name key')}`, expect: 'pass' })

// ── detachment move (rule 3) ────────────────────────────────────────────────────────────────
arm({ name: 'move: open holder to a detachment with no holder → re-keyed, still open there',
  inject: H(), check: `${upd(`detachment_id = ${B}`)} ${keys('h', JUAN, JUAN)}
    ${assert(`(SELECT detachment_id FROM public.employees WHERE tag = 'h') = ${B}`, 'the move did not happen: the arm is toothless')}`, expect: 'pass' })
arm({ name: 'move: into a detachment where another row holds the name → open key NULL, name key kept, the other holder untouched',
  inject: `${H()} ${E('q', B, 'Juan Dela Cruz', { open: JUAN, nameKey: JUAN })}`,
  check: `${upd(`detachment_id = ${B}`)} ${keys('h', null, JUAN)} ${keys('q', JUAN, JUAN)}`, expect: 'pass' })
arm({ name: 'move: a RETIRED row stays closed in the new detachment',
  inject: H({ open: null }), check: `${upd(`detachment_id = ${B}`)} ${keys('h', null, JUAN)}`, expect: 'pass' })
arm({ name: 'move then claim: the new detachment reuses the moved row, the old detachment inserts a fresh placeholder',
  inject: H(),
  check: `${upd(`detachment_id = ${B}`)} ${logged('b', 'Juan Dela Cruz', P, B)} ${logged('a', 'Juan Dela Cruz', P, A)}
    ${outcomeIs('b', 'reused')} ${assert(`${claimedId('b')} = ${idOfTag('h')}`, 'claim in B did not reuse the moved row')}
    ${outcomeIs('a', 'inserted')} ${assert(`${claimedId('a')} <> ${idOfTag('h')}`, 'claim in A reused the moved row')}`, expect: 'pass' })

// ── interaction with the claim RPC ──────────────────────────────────────────────────────────
arm({ name: 'renamed row is reused by a claim of its NEW name',
  inject: H(),
  check: `${upd("full_name = 'Pedro Santos'")} ${logged('c', 'Pedro Santos')}
    ${outcomeIs('c', 'reused')} ${assert(`${claimedId('c')} = ${idOfTag('h')}`, 'claim of the new name did not reuse the renamed row')}
    ${assert(`(SELECT count(*) FROM public.employees) = 1`, 'a second placeholder was made')}`, expect: 'pass' })
arm({ name: 'renamed row on a roster: a claim of its new name says already_on_dmc for that row; a claim of the old name inserts a fresh row',
  inject: `${H()}
    INSERT INTO public.dmc_added_guards (detachment_id, guard_id, period_start, period_end, added_by)
      SELECT detachment_id, id, '${P[0]}', '${P[1]}', ${U} FROM public.employees WHERE tag = 'h';`,
  check: `${upd("full_name = 'Pedro Santos'")} ${logged('n', 'Pedro Santos')} ${logged('o', 'Juan Dela Cruz')}
    ${outcomeIs('n', 'already_on_dmc')} ${assert(`${claimedId('n')} = ${idOfTag('h')}`, 'already_on_dmc named the wrong row')}
    ${outcomeIs('o', 'inserted')} ${assert(`${claimedId('o')} <> ${idOfTag('h')}`, 'claim of the old name reused the renamed row')}`, expect: 'pass' })
// The trigger alone keeps a promoted row from wedging its name: re-create the claim RPC WITHOUT its Wedge guard.
const CLAIM_FN = between(CLAIM_SQL, 'CREATE OR REPLACE FUNCTION public.dmc_claim_free_text_placeholder(', 'REVOKE EXECUTE ON FUNCTION public.dmc_claim_free_text_placeholder')
const WEDGE_A = CLAIM_FN.indexOf('  -- Wedge guard (under the lock)')
const WEDGE_B = CLAIM_FN.indexOf('  -- 0. Adopt placeholders')
if (WEDGE_A < 0 || WEDGE_B < WEDGE_A) throw new Error('wedge-guard block not found in the claim RPC: the wedge-free arm would be vacuous')
const CLAIM_NO_WEDGE = CLAIM_FN.slice(0, WEDGE_A) + CLAIM_FN.slice(WEDGE_B)
arm({ name: 'promoted row does not wedge its name even when the claim RPC has no Wedge guard (the trigger alone suffices)',
  setup: CLAIM_NO_WEDGE, inject: H(),
  check: `${upd('is_placeholder = false')} ${logged('w', 'Juan Dela Cruz')}
    ${outcomeIs('w', 'inserted')} ${assert(`${holdersOf(JUAN)} = 1`, 'exactly one open holder expected after the claim')}`, expect: 'pass' })

// ── security (R1) ───────────────────────────────────────────────────────────────────────────
arm({ name: 'SECURITY DEFINER: a session that cannot see the holder still gets a NULL open key, not a unique violation',
  inject: `${E('me', A, 'Juan Dela Cruz', { open: JUAN, nameKey: JUAN })} ${E('other', A, 'Pedro Santos', { open: PEDRO, nameKey: PEDRO })}
    ALTER TABLE public.employees ENABLE ROW LEVEL SECURITY;
    GRANT SELECT, UPDATE ON public.employees TO authenticated;
    CREATE POLICY own_sel ON public.employees FOR SELECT TO authenticated USING (tag = current_setting('app.me', true));
    CREATE POLICY own_upd ON public.employees FOR UPDATE TO authenticated USING (tag = current_setting('app.me', true)) WITH CHECK (true);`,
  check: `SET app.me = 'me'; SET ROLE authenticated;
    UPDATE public.employees SET full_name = 'Pedro Santos' WHERE tag = 'me';
    RESET ROLE;
    ${keys('me', null, PEDRO)} ${keys('other', PEDRO, PEDRO)}`, expect: 'pass' })

// ── catalog shape ───────────────────────────────────────────────────────────────────────────
const NINE = "ARRAY['detachment_id','employee_type','first_name','full_name','guard_code','is_placeholder','last_name','middle_name','suffix']"
arm({ name: 'trigger shape: BEFORE UPDATE OF exactly the nine columns, row-level, enabled, no INSERT/DELETE/TRUNCATE bits, and NOT the key columns',
  check: `${assert(`(SELECT count(*) FROM pg_trigger t WHERE t.tgrelid = 'public.employees'::regclass AND t.tgname = 'trg_employees_zz_placeholder_keys'
          AND t.tgenabled = 'O' AND (t.tgtype & 1) = 1 AND (t.tgtype & 2) = 2 AND (t.tgtype & 16) = 16 AND (t.tgtype & (4 | 8 | 32)) = 0) = 1`, 'trigger missing, disabled or not BEFORE UPDATE FOR EACH ROW')}
    ${assert(`(SELECT array_agg(a.attname::text ORDER BY a.attname::text) FROM pg_trigger t JOIN pg_attribute a ON a.attrelid = t.tgrelid AND a.attnum = ANY (t.tgattr::int2[])
          WHERE t.tgrelid = 'public.employees'::regclass AND t.tgname = 'trg_employees_zz_placeholder_keys') = ${NINE}`, 'trigger column list is not the nine spec columns')}`,
  expect: 'pass' })
arm({ name: 'trigger fires after trg_employees_sync_full_name (firing order is name order)',
  check: assert(`(SELECT array_position(array_agg(tgname::text ORDER BY tgname::text COLLATE "C"), 'trg_employees_zz_placeholder_keys')
          > array_position(array_agg(tgname::text ORDER BY tgname::text COLLATE "C"), 'trg_employees_sync_full_name')
          FROM pg_trigger WHERE tgrelid = 'public.employees'::regclass AND NOT tgisinternal AND (tgtype & 2) = 2 AND (tgtype & 16) = 16)`,
    'trigger does not fire after trg_employees_sync_full_name'),
  expect: 'pass' })
arm({ name: 'trigger function: SECURITY DEFINER, search_path pinned, no EXECUTE for PUBLIC/anon/authenticated',
  check: `${assert(`(SELECT p.prosecdef AND p.proconfig::text[] @> ARRAY['search_path=public, pg_temp'] FROM pg_proc p WHERE p.proname = '_employees_placeholder_keys' AND p.pronamespace = 'public'::regnamespace)`, 'trigger function is not DEFINER or its search_path is not pinned')}
    ${assert(`NOT has_function_privilege('anon','public._employees_placeholder_keys()','EXECUTE') AND NOT has_function_privilege('authenticated','public._employees_placeholder_keys()','EXECUTE')`, 'trigger function is executable by anon/authenticated')}
    ${assert(`NOT coalesce((SELECT bool_or(a.grantee = 0) FROM pg_proc p, aclexplode(coalesce(p.proacl, acldefault('f', p.proowner))) a WHERE p.proname = '_employees_placeholder_keys' AND p.pronamespace = 'public'::regnamespace), false)`, 'trigger function is executable by PUBLIC')}`,
  expect: 'pass' })
arm({ name: 'postcondition: the payload applies with the postcondition green',
  check: 'SELECT 1;', expect: 'pass' })
arm({ name: 'postcondition: raises (once, with a count) when trg_employees_sync_full_name is missing',
  setup: 'DROP TRIGGER trg_employees_sync_full_name ON public.employees;',
  expectError: 'placeholder_keys postcondition: 1 problem(s)' })

// ── races ───────────────────────────────────────────────────────────────────────────────────
// s2 may start only once s1 has written (it holds a transaction id lock); s1 commits only once s2 is seen BLOCKED on it.
const WAIT_S1_WROTE = `
DO $g$ DECLARE i int; BEGIN
  FOR i IN 1..100 LOOP
    PERFORM pg_stat_clear_snapshot();
    IF EXISTS (SELECT 1 FROM pg_locks l JOIN pg_stat_activity a ON a.pid = l.pid
                WHERE a.application_name = 'race_s1' AND l.locktype = 'transactionid' AND l.granted) THEN RETURN; END IF;
    PERFORM pg_sleep(0.1);
  END LOOP;
  RAISE EXCEPTION 'race setup: s1 never wrote anything';
END $g$;`
const WAIT_FOR_S2_BLOCKED = `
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
const HS = 7770001   // the handshake advisory key (single bigint)
// Stricter than WAIT_FOR_S2_BLOCKED: s2 must be waiting on the HANDSHAKE lock (HS_WAIT), i.e. it got past the trigger without waiting for
// anything of s1's. A pg_locks row for a single-bigint advisory key shows classid = high 32 bits (0 here), objid = low 32 bits, objsubid = 1.
// Used where the claim is "the rename does not wait": a blocking lock in the trigger leaves s2 blocked on s1's NAME lock instead and
// this raises, whereas WAIT_FOR_S2_BLOCKED would accept any block.
const WAIT_FOR_S2_ON_HS = `
RESET ROLE;
DO $w$ DECLARE i int; BEGIN
  FOR i IN 1..100 LOOP
    PERFORM pg_stat_clear_snapshot();
    IF EXISTS (SELECT 1 FROM pg_stat_activity a WHERE a.application_name = 'race_s2'
               AND pg_backend_pid() = ANY (pg_blocking_pids(a.pid))
               AND EXISTS (SELECT 1 FROM pg_locks l WHERE l.locktype = 'advisory' AND NOT l.granted AND l.pid = a.pid
                           AND l.objsubid = 1 AND l.classid = 0 AND l.objid = ${HS})) THEN RETURN; END IF;
    PERFORM pg_sleep(0.1);
  END LOOP;
  RAISE EXCEPTION 'race did not happen: s2 never waited on the handshake lock';
END $w$;`
const renameTo = (tag, to) => `UPDATE public.employees SET full_name = '${to}' WHERE tag = '${tag}';`
const claimIn = (tag, name) => `SET ROLE service_role; INSERT INTO public.claim_log SELECT '${tag}', guard_id, outcome FROM public.dmc_claim_free_text_placeholder(${A}, '${name}', '${P[0]}', '${P[1]}', ${U}, ${PAIRS}); RESET ROLE;`

// s1 and s2 meet through two handshakes. WAIT_S1_WROTE: s2 starts only once s1 holds a transaction id. Then s1 commits only once s2 is seen
// BLOCKED, by one of three waits: WAIT_FOR_S2_BLOCKED (blocked on s1 for any reason), WAIT_S2_BLOCKED_HOLDING (blocked on s1 while holding the
// name lock) or the strict WAIT_FOR_S2_ON_HS (blocked on the HS_WAIT handshake lock specifically). When s2 is expected NOT to block (the trigger only
// tries the name lock) s2 ends with HS_WAIT, a session-level advisory lock s1 holds, so there is still something to see; the strict wait then
// proves the rename got that far without waiting for anything of s1's.
const HS_TAKE = `SELECT pg_advisory_lock(${HS});`
const HS_RELEASE = `SELECT pg_advisory_unlock(${HS});`
const HS_WAIT = `SELECT pg_advisory_lock(${HS}); SELECT pg_advisory_unlock(${HS});`
const LOCK_KEY = (det, k) => `hashtextextended('dmc-placeholder:' || ${det}::uuid::text || ':' || '${k}', 0)`
// s2 is blocked AND holds the name's advisory lock (a bigint key shows in pg_locks as classid = high 32 bits, objid = low 32 bits).
const WAIT_S2_BLOCKED_HOLDING = (det, k) => `
RESET ROLE;
DO $w$ DECLARE i int; BEGIN
  FOR i IN 1..100 LOOP
    PERFORM pg_stat_clear_snapshot();
    IF EXISTS (SELECT 1 FROM pg_stat_activity a WHERE a.application_name = 'race_s2' AND pg_backend_pid() = ANY (pg_blocking_pids(a.pid)))
       AND EXISTS (SELECT 1 FROM pg_locks WHERE locktype = 'advisory' AND granted AND pid <> pg_backend_pid() AND objsubid = 1
                   AND classid::bigint = ((${LOCK_KEY(det, k)} >> 32) & 4294967295)
                   AND objid::bigint   = (${LOCK_KEY(det, k)} & 4294967295)) THEN RETURN; END IF;
    PERFORM pg_sleep(0.1);
  END LOOP;
  RAISE EXCEPTION 'race did not happen: s2 never blocked on s1 while holding the name lock';
END $w$;`

// s1 renames (holds the new name's lock in an open transaction); s2 then claims that same new name and WAITS for it.
const RACE_RENAME_FIRST = {
  s1: `BEGIN; ${renameTo('h', 'Pedro Santos')} ${WAIT_FOR_S2_BLOCKED} COMMIT;`,
  s2: `${WAIT_S1_WROTE} ${claimIn('s2', 'Pedro Santos')}`,
}
// s1 claims the new name (holds its lock in an open transaction); s2 then renames a row INTO that name: it does NOT wait.
const RACE_CLAIM_FIRST = {
  s1: `${HS_TAKE} BEGIN; ${claimIn('s1', 'Pedro Santos')} ${WAIT_FOR_S2_ON_HS} COMMIT; ${HS_RELEASE}`,
  s2: `${WAIT_S1_WROTE} ${renameTo('h', 'Pedro Santos')} ${HS_WAIT}`,
}
// Two renames into one free name: the second does NOT wait.
const RACE_TWO_RENAMES = {
  s1: `${HS_TAKE} BEGIN; ${renameTo('h1', 'Maria Clara')} ${WAIT_FOR_S2_ON_HS} COMMIT; ${HS_RELEASE}`,
  s2: `${WAIT_S1_WROTE} ${renameTo('h2', 'Maria Clara')} ${HS_WAIT}`,
}
// The Codex-found deadlock, exactly: s1 (a bulk transaction) first updates the EXISTING destination holder x (its row lock is kept to the
// end of the transaction), then renames h into x's name. Meanwhile s2 (a claim of that name) takes the name's advisory lock
// FIRST and then waits for x's row. s1 only proceeds once s2 is blocked AND holds the advisory lock, so the next statement
// is the lock-order inversion. A blocking lock in the trigger deadlocks here; the try-lock must not.
const RACE_BULK_VS_CLAIM = {
  s1: `BEGIN; ${upd("status = 'on_duty'", 'x')} ${WAIT_S2_BLOCKED_HOLDING(A, PEDRO)} ${renameTo('h', 'Pedro Santos')} COMMIT;`,
  s2: `${WAIT_S1_WROTE} ${claimIn('s2', 'Pedro Santos')}`,
}
const TWO = `${E('h1', A, 'Ana A', { open: 'ana a', nameKey: 'ana a' })} ${E('h2', A, 'Bea B', { open: 'bea b', nameKey: 'bea b' })}`

arm({ name: 'RACE rename-vs-claim, rename first: the claim waits, then REUSES the renamed row — one holder, no error',
  inject: H(), race: RACE_RENAME_FIRST,
  check: `${outcomeIs('s2', 'reused')} ${assert(`${claimedId('s2')} = ${idOfTag('h')}`, 'the claim did not land on the renamed row')}
    ${keys('h', PEDRO, PEDRO)} ${assert(`(SELECT count(*) FROM public.employees) = 1`, 'a second placeholder was made')}`,
  expect: 'pass' })
arm({ name: 'RACE rename-vs-claim, claim first: the rename does not wait and keeps only its name key — open key NULL, exactly one holder, no error',
  inject: H(), race: RACE_CLAIM_FIRST,
  check: `${outcomeIs('s1', 'inserted')} ${keys('h', null, PEDRO)}
    ${assert(`${holdersOf(PEDRO)} = 1`, 'exactly one open holder of the new name expected')}
    ${assert(`(SELECT id FROM public.employees WHERE placeholder_open_key = '${PEDRO}') = ${claimedId('s1')}`, 'the open key must belong to the claimed row')}`,
  expect: 'pass' })
arm({ name: 'RACE two renames into one free name: the second does not wait and keeps only its name key — exactly one holder, no error',
  inject: TWO, race: RACE_TWO_RENAMES,
  check: `${keys('h1', 'maria clara', 'maria clara')} ${keys('h2', null, 'maria clara')} ${assert(`${holdersOf('maria clara')} = 1`, 'two-rename race: not exactly one holder')}`,
  expect: 'pass' })
// LOOSE-handshake twins of the two "the rename does not wait" arms. They pass against the real migration (s2 is blocked on the HS lock, which
// any-block handshake accepts) and, unlike the strict arms, survive a mutant that makes s2 wait on s1's uncommitted unique-index entry instead:
// s1 then commits, and s2 dies on the unique index. That is the end-to-end proof that a missing or mismatched name lock causes a real collision.
const LOOSE = '(loose handshake: proves the collision a missing lock causes)'
const RACE_CLAIM_FIRST_LOOSE = {
  s1: `${HS_TAKE} BEGIN; ${claimIn('s1', 'Pedro Santos')} ${WAIT_FOR_S2_BLOCKED} COMMIT; ${HS_RELEASE}`,
  s2: RACE_CLAIM_FIRST.s2,
}
const RACE_TWO_RENAMES_LOOSE = {
  s1: `${HS_TAKE} BEGIN; ${renameTo('h1', 'Maria Clara')} ${WAIT_FOR_S2_BLOCKED} COMMIT; ${HS_RELEASE}`,
  s2: RACE_TWO_RENAMES.s2,
}
arm({ name: `RACE rename-vs-claim, claim first ${LOOSE}: one holder, no error`,
  inject: H(), race: RACE_CLAIM_FIRST_LOOSE,
  check: `${outcomeIs('s1', 'inserted')} ${keys('h', null, PEDRO)}
    ${assert(`${holdersOf(PEDRO)} = 1`, 'exactly one open holder of the new name expected')}`,
  expect: 'pass' })
arm({ name: `RACE two renames into one free name ${LOOSE}: exactly one holder, no error`,
  inject: TWO, race: RACE_TWO_RENAMES_LOOSE,
  check: `${keys('h1', 'maria clara', 'maria clara')} ${keys('h2', null, 'maria clara')} ${assert(`${holdersOf('maria clara')} = 1`, 'two-rename race: not exactly one holder')}`,
  expect: 'pass' })
arm({ name: 'RACE no deadlock: a transaction that row-locked the destination holder renames another row into that name while a claim holds the name lock — clean success',
  inject: `${E('x', A, 'Pedro Santos', { open: PEDRO, nameKey: PEDRO })} ${H()}`, race: RACE_BULK_VS_CLAIM,
  check: `${outcomeIs('s2', 'reused')} ${assert(`${claimedId('s2')} = ${idOfTag('x')}`, 'the claim did not reuse the destination holder')}
    ${keys('x', PEDRO, PEDRO)} ${keys('h', null, PEDRO)}
    ${assert(`${holdersOf(PEDRO)} = 1`, 'exactly one open holder of the destination name expected')}`,
  expect: 'pass' })

// R15's accepted cost, pinned: s1 holds the name lock and ROLLS BACK; s2's rename lost the (tried) lock meanwhile, so it
// keeps only its name key. Nobody holds the name afterwards, and the NEXT claim makes a fresh placeholder.
const RACE_CONTENTION_ROLLBACK = {
  s1: `${HS_TAKE} BEGIN; ${renameTo('h1', 'Maria Clara')} ${WAIT_FOR_S2_BLOCKED} ROLLBACK; ${HS_RELEASE}`,
  s2: `${WAIT_S1_WROTE} ${renameTo('h2', 'Maria Clara')} ${HS_WAIT}`,
}
arm({ name: 'RACE contention then rollback: the loser stays without an open key (name key moved) and the next claim of that name inserts a fresh placeholder',
  inject: TWO, race: RACE_CONTENTION_ROLLBACK,
  check: `${keys('h1', 'ana a', 'ana a')} ${keys('h2', null, 'maria clara')}
    ${assert(`${holdersOf('maria clara')} = 0`, 'nobody should hold the name after the winner rolled back')}
    ${logged('c', 'Maria Clara')}
    ${outcomeIs('c', 'inserted')} ${assert(`${claimedId('c')} <> ${idOfTag('h2')} AND ${claimedId('c')} <> ${idOfTag('h1')}`, 'the claim reused an existing row instead of inserting a fresh one')}
    ${keys('h2', null, 'maria clara')} ${assert(`${holdersOf('maria clara')} = 1`, 'exactly one open holder expected after the fresh claim')}`,
  expect: 'pass' })

// ── F1 mutation CONTROLS (Task 4) ───────────────────────────────────────────────────────────
const UNIQ = 'employees_placeholder_open_key_uniq'
const KEYS = 'h: expected open='

// Rule 2 dropped (promotion no longer clears the open key).
const M_NO_PROMOTE = mut('@promote', () => '    NULL;')
for (const n of [
  'promote: guard_code set → open key cleared, name key kept',
  'promote: is_placeholder false → open key cleared, name key kept',
  'promote: employee_type reclassified → open key cleared, name key kept',
  'promote: detachment cleared → open key cleared, name key kept',
  'SYNTHETIC promote + rename in one UPDATE (not the real reseed path, see the reseed arm) → open key cleared, name key stays the OLD name',
]) control(n, M_NO_PROMOTE, KEYS)

// Pre-D3 behaviour: a rename only drops the open key, it does not move it.
control('rename: open holder → BOTH keys move to the new name',
  mut('@rename-open-key', () => '    NEW.placeholder_open_key := NULL;'), `${KEYS}${PEDRO}`)
// Retired rows reopen on rename.
control('rename: a RETIRED row → name key moves, open key stays NULL',
  mut('@retired-stays-closed', () => '  IF NOT v_taken THEN'), `${KEYS}null name=${PEDRO}`)
// No "does another row hold this name?" check: the rename runs into the unique index.
control('rename into a name another row holds → name key moves, open key NULL, the other holder untouched',
  mut('@holder-check', () => '  v_taken := false;'), UNIQ)
// Detachment moves are not re-keyed.
control('move: into a detachment where another row holds the name → open key NULL, name key kept, the other holder untouched',
  mut('@unchanged', () => '  IF v_k = OLD.placeholder_name_key THEN'), UNIQ)
// NBSP no longer folded in the trigger's normalization.
const M_NO_NBSP = mut('@norm', (l) => l.split("' || chr(160) || '").join(''))
control('NBSP: renaming into a name held under a plain-space key finds that holder (no unique violation)', M_NO_NBSP, KEYS)
control('NBSP: a NBSP-only change of the same name is a no-op', M_NO_NBSP, KEYS)
// The trigger sorts BEFORE trg_employees_sync_full_name and reads a stale full_name.
const M_SORTS_FIRST = payload.split('trg_employees_zz_placeholder_keys').join('trg_employees_aa_placeholder_keys')
if (M_SORTS_FIRST === payload) throw new Error('M_SORTS_FIRST changed nothing: the control would be vacuous')
control('parts-only rename through trg_employees_sync_full_name → keys follow the FINAL full_name', M_SORTS_FIRST, KEYS)
control('trigger fires after trg_employees_sync_full_name (firing order is name order)', M_SORTS_FIRST, 'trigger does not fire after trg_employees_sync_full_name')
// SECURITY INVOKER (switched AFTER the postcondition, which would otherwise refuse it first): the lookup cannot see
// the holder behind RLS and the save dies on the unique index (R1).
control('SECURITY DEFINER: a session that cannot see the holder still gets a NULL open key, not a unique violation',
  `${payload}\nALTER FUNCTION public._employees_placeholder_keys() SECURITY INVOKER;\n`, UNIQ)
// ...and the postcondition itself refuses an INVOKER trigger function.
control('postcondition: the payload applies with the postcondition green',
  mut('@trg-definer', () => 'SECURITY INVOKER'), '_employees_placeholder_keys must be SECURITY DEFINER')
// No trigger at all (the claim RPC's Wedge guard alone, i.e. PR D behaviour).
const M_NO_TRIGGER = `${payload}\nDROP TRIGGER trg_employees_zz_placeholder_keys ON public.employees;\n`
control('rename: open holder → BOTH keys move to the new name', M_NO_TRIGGER, `${KEYS}${PEDRO}`)
control('promoted row does not wedge its name even when the claim RPC has no Wedge guard (the trigger alone suffices)', M_NO_TRIGGER, UNIQ)
control('renamed row is reused by a claim of its NEW name', M_NO_TRIGGER, 'claim c: expected reused')

// The trigger also fires on INSERT (the function reads OLD, which does not exist there, so every insert would fail): the postcondition refuses it, and so does the shape arm
// when the trigger is swapped AFTER the postcondition has run.
control('postcondition: the payload applies with the postcondition green',
  mut('BEFORE UPDATE OF full_name', (l) => l.replace('BEFORE UPDATE OF', 'BEFORE INSERT OR UPDATE OF')),
  'trigger trg_employees_zz_placeholder_keys is missing, disabled, or not BEFORE UPDATE FOR EACH ROW only')
control('trigger shape: BEFORE UPDATE OF exactly the nine columns, row-level, enabled, no INSERT/DELETE/TRUNCATE bits, and NOT the key columns',
  `${payload}\nDROP TRIGGER trg_employees_zz_placeholder_keys ON public.employees;
CREATE TRIGGER trg_employees_zz_placeholder_keys BEFORE INSERT OR UPDATE OF full_name, first_name, middle_name, last_name, suffix, guard_code, is_placeholder, employee_type, detachment_id
  ON public.employees FOR EACH ROW EXECUTE FUNCTION public._employees_placeholder_keys();\n`,
  'trigger missing, disabled or not BEFORE UPDATE FOR EACH ROW')

// Locks. Without the advisory lock (or with a different key) a rename and a claim collide on the unique index.
const M_NO_LOCK = mut('@lock', () => '  IF false THEN   -- lock removed for the control arm')
const M_OTHER_LOCK_KEY = mut('@lock', (l) => l.replace("'dmc-placeholder:'", "'dmc-ph:'"))
// The two mutations prove DIFFERENT properties and are paired accordingly:
//  - M_NO_LOCK (no mutual exclusion at all) is paired with all three arms: renames must exclude each other AND the claim.
//  - M_OTHER_LOCK_KEY (a different namespace, but the same one for every rename) still excludes one rename from another,
//    so it can only break agreement with the CLAIM RPC's key: it is paired with the two rename-vs-claim arms ONLY.
//    (Applied to the two-renames arm both sessions would share the wrong key, exclude each other, and NO error would
//    occur — the control would fail for the wrong reason.)
// WHO RAISES WHAT (observed, per session; the first real error in session order pre, s1, s2, check must be the expectError):
//  - RENAME FIRST (the claim is the waiter): s2's claim has no lock to wait for, inserts, blocks on the unique index until s1
//    commits, then dies on it -> s2 = UNIQ. s1 is clean; the check then fails ('claim s2: expected reused') as a consequence.
//  - CLAIM FIRST and TWO RENAMES (the rename is the waiter): without the lock s2 DOES wait — on s1's uncommitted unique-index
//    entry, not on the handshake lock — so s1's strict handshake (WAIT_FOR_S2_ON_HS) never sees s2 on it and raises
//    HS_NEVER = the FIRST real error (s1). s1's transaction is rolled back, s2 then proceeds without conflict (s2 clean, no
//    UNIQ) and the check fails on s1's missing write. The strict handshake refuses the run before the collision, so the direct unique
//    violation for these two orders is proven by the LOOSE-handshake twins (see below), which accept any block.
const HS_NEVER = 'race did not happen: s2 never waited on the handshake lock'
const CLAIM_FIRST = 'RACE rename-vs-claim, claim first: the rename does not wait and keeps only its name key — open key NULL, exactly one holder, no error'
const RENAME_FIRST = 'RACE rename-vs-claim, rename first: the claim waits, then REUSES the renamed row — one holder, no error'
const TWO_RENAMES = 'RACE two renames into one free name: the second does not wait and keeps only its name key — exactly one holder, no error'
const CHECK_CLAIM_FIRST = 'claim s1: expected inserted'                                    // s1 rolled back: its claim never landed
const CHECK_TWO_RENAMES = 'h1: expected open=maria clara name=maria clara'                   // s1 rolled back: h1 never moved
const CHECK_RENAME_FIRST = 'claim s2: expected reused'                                     // s2 died on the unique index: no claim_log row
control(RENAME_FIRST, M_NO_LOCK, UNIQ, { alsoExpect: CHECK_RENAME_FIRST })
control(CLAIM_FIRST, M_NO_LOCK, HS_NEVER, { alsoExpect: CHECK_CLAIM_FIRST })
control(TWO_RENAMES, M_NO_LOCK, HS_NEVER, { alsoExpect: CHECK_TWO_RENAMES })
control(RENAME_FIRST, M_OTHER_LOCK_KEY, UNIQ, { alsoExpect: CHECK_RENAME_FIRST })
control(CLAIM_FIRST, M_OTHER_LOCK_KEY, HS_NEVER, { alsoExpect: CHECK_CLAIM_FIRST })
// The loose twins: the collision itself. s2 (the rename) waits on s1's uncommitted unique-index entry, s1's loose handshake sees it blocked and
// commits, and s2 dies on the unique index (the FIRST real error, s2); the check then finds the rename never happened (the consequence).
const CLAIM_FIRST_LOOSE = `RACE rename-vs-claim, claim first ${LOOSE}: one holder, no error`
const TWO_RENAMES_LOOSE = `RACE two renames into one free name ${LOOSE}: exactly one holder, no error`
control(CLAIM_FIRST_LOOSE, M_NO_LOCK, UNIQ, { alsoExpect: 'h: expected open=null' })
control(TWO_RENAMES_LOOSE, M_NO_LOCK, UNIQ, { alsoExpect: 'h2: expected open=null' })
control(CLAIM_FIRST_LOOSE, M_OTHER_LOCK_KEY, UNIQ, { alsoExpect: 'h: expected open=null' })
// The Codex-found deadlock: a BLOCKING advisory lock in the trigger deadlocks the exact scenario (the try-lock is what prevents it).
const M_BLOCKING_LOCK = mut('@lock', () => "  PERFORM pg_advisory_xact_lock(hashtextextended('dmc-placeholder:' || NEW.detachment_id::text || ':' || v_k, 0));\n  IF false THEN   -- blocking lock for the control arm")
// Exactly one session is the deadlock victim and the other finishes cleanly; the first real error is 'deadlock detected' either way.
// Assumption: s2 started waiting first, so its deadlock_timeout fires first and s2 is the victim; then the check finds no claim_log row.
// Observed under heavy machine load (s1's handshake poll noticed s2 more than deadlock_timeout late): s1 is the victim instead, s2 reuses the
// destination holder, and the check finds h never moved. Both outcomes are the deadlock this control exists to show, so both consequences are named.
control('RACE no deadlock: a transaction that row-locked the destination holder renames another row into that name while a claim holds the name lock — clean success',
  M_BLOCKING_LOCK, 'deadlock detected', { alsoExpect: ['claim s2: expected reused', 'h: expected open=null'] })
// With a blocking lock the loser would wait, take the lock after the rollback and KEEP the open key: R15's cost is the try-lock's, and this proves it is real.
control('RACE contention then rollback: the loser stays without an open key (name key moved) and the next claim of that name inserts a fresh placeholder',
  M_BLOCKING_LOCK, 'h2: expected open=null')
// "The rename does not wait" is only provable through the strict handshake (s2 must be waiting on the HS lock, not on s1's name lock).
// With a blocking lock s2 waits on the NAME lock instead, so s1's handshake times out.
// s1 raises HS_NEVER (first real error) and rolls back, which frees the name lock; s2 then finishes cleanly; the check fails on s1's missing write.
control(CLAIM_FIRST, M_BLOCKING_LOCK, HS_NEVER, { alsoExpect: CHECK_CLAIM_FIRST })
control(TWO_RENAMES, M_BLOCKING_LOCK, HS_NEVER, { alsoExpect: CHECK_TWO_RENAMES })
// The real reseed statement with the detachment-move rule dropped: the moved row collides with the destination holder.
control('reseed name-match shape (the REAL path: one set-based UPDATE … FROM with COALESCE(detachment_id)): a moved placeholder is re-keyed, an unmoved one is untouched, a taken name stays taken',
  mut('@unchanged', () => '  IF v_k = OLD.placeholder_name_key THEN'), UNIQ)

// Postcondition: a function left open (its REVOKE line deleted) is reported, once, with a count.
control('postcondition: the payload applies with the postcondition green',
  mut('@revoke-pred', () => '-- revoke removed for the control arm'), '_renewal_scan_unreferenced is executable by PUBLIC, anon or authenticated')
control('postcondition: the payload applies with the postcondition green',
  mut('@revoke-trg', () => '-- revoke removed for the control arm'), '_employees_placeholder_keys is executable by PUBLIC, anon or authenticated')

// ── export
export default { fixture: FIXTURE, payload, arms }
