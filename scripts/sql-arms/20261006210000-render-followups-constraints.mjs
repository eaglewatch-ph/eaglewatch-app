// replay-ok: disposable-container fixture for 20261006210000 (never runs against a real database)
// Arms for render follow-ups (PR D) Part 2: unique renewal scan path, open-key re-backfill, old
// round-windows overload dropped. The payload is Part 1 + Part 2 (Part 2 only ever lands on a database
// that already has Part 1); the `rebackfill-*` arms run Part 1 alone and inject Part 2 AFTER the rows
// the old deployed code would have written between the two parts.
// Spec: docs/superpowers/specs/2026-10-06-render-followups-design.md
import fs from 'node:fs'

const part1 = fs.readFileSync('supabase/migrations/20261006200000_render_followups_additive.sql', 'utf8')
const part2 = fs.readFileSync('supabase/migrations/20261006210000_render_followups_constraints.sql', 'utf8')

// Same fixture as the Part 1 spec (the PRE-migration world).
const FIXTURE = `
CREATE SCHEMA IF NOT EXISTS storage;
CREATE TABLE storage.objects (id uuid PRIMARY KEY DEFAULT gen_random_uuid(), bucket_id text, name text, created_at timestamptz DEFAULT now());
CREATE TABLE public.employees (id uuid PRIMARY KEY DEFAULT gen_random_uuid(), detachment_id uuid, full_name text,
  employee_type text DEFAULT 'guard', is_placeholder boolean DEFAULT false, guard_code text, created_at timestamptz DEFAULT now());
CREATE TABLE public.branch_guard_slots (id uuid PRIMARY KEY DEFAULT gen_random_uuid(), employee_id uuid);
CREATE TABLE public.guard_slot_history (id uuid PRIMARY KEY DEFAULT gen_random_uuid(), old_employee_id uuid, new_employee_id uuid);
CREATE TABLE public.manhour_documents (id uuid PRIMARY KEY DEFAULT gen_random_uuid(), file_path text);
CREATE TABLE public.doc201_renewal_submissions (id uuid PRIMARY KEY DEFAULT gen_random_uuid(), status text DEFAULT 'pending', file_path text NOT NULL,
  updated_at timestamptz NOT NULL DEFAULT now());
CREATE TABLE public.employee_document_records (id uuid PRIMARY KEY DEFAULT gen_random_uuid(), file_path text);
CREATE TABLE public.inspection_configs (id uuid PRIMARY KEY DEFAULT gen_random_uuid(), detachment_id uuid UNIQUE NOT NULL,
  enabled boolean NOT NULL DEFAULT false, updated_at timestamptz NOT NULL DEFAULT now());
CREATE FUNCTION public.inspection_configs_touch_updated_at() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN NEW.updated_at := now(); RETURN NEW; END $$;
CREATE TRIGGER inspection_configs_touch_trg BEFORE UPDATE ON public.inspection_configs FOR EACH ROW EXECUTE FUNCTION public.inspection_configs_touch_updated_at();
CREATE TABLE public.inspection_round_windows (detachment_id uuid, shift text, round_no int, start_time time, end_time time, UNIQUE (detachment_id, shift, round_no));
CREATE FUNCTION public.replace_inspection_round_windows(p_detachment_id uuid, p_shift text, p_windows jsonb) RETURNS void LANGUAGE sql AS $$ SELECT $$;
`
const DET_A = "'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa'"
// coalesce: a NULL comparison must FAIL the assertion, not slip past IF NOT NULL
const assert = (cond, msg) => `DO $t$ BEGIN IF NOT coalesce((${cond}), false) THEN RAISE EXCEPTION '${msg}'; END IF; END $t$;`

const emp = (det, name, { ph = true, code = null, type = 'guard', created = '2026-01-01Z', open, nameKey } = {}) => {
  const cols = ['detachment_id', 'full_name', 'employee_type', 'is_placeholder', 'guard_code', 'created_at']
  const vals = [det, `'${name}'`, `'${type}'`, ph, code ? `'${code}'` : 'NULL', `'${created}'`]
  if (open !== undefined) { cols.push('placeholder_open_key'); vals.push(open === null ? 'NULL' : `'${open}'`) }
  if (nameKey !== undefined) { cols.push('placeholder_name_key'); vals.push(nameKey === null ? 'NULL' : `'${nameKey}'`) }
  return `INSERT INTO public.employees (${cols.join(', ')}) VALUES (${vals.join(', ')});`
}
const keyOf = (where) => `(SELECT placeholder_open_key FROM public.employees WHERE ${where})`
const nameKeyOf = (where) => `(SELECT placeholder_name_key FROM public.employees WHERE ${where})`
const exactlyOne = (where) => `(SELECT count(*) FROM public.employees WHERE ${where}) = 1`
// "IS NULL on the row a predicate picks" must also prove the predicate picks exactly one row: a missing row
// makes the scalar subquery NULL, and NULL IS NULL would pass vacuously.
const keyIsNull = (where) => `(${exactlyOne(where)} AND ${keyOf(where)} IS NULL)`
const nameKeyIsNull = (where) => `(${exactlyOne(where)} AND ${nameKeyOf(where)} IS NULL)`
const sub = (path, status) =>
  `INSERT INTO public.doc201_renewal_submissions (file_path, status) VALUES ('${path}', '${status}');`

// The rebackfill arms: Part 1 only as the payload; inject = what the OLD deployed code wrote, then Part 2.
const REBACKFILL = { payload: part1 }
const NBSP = '\u00A0'   // escaped so the source holds no invisible character
const NBSP_CLASS = "' || chr(160) || '"   // with BOTH quotes: removing it must leave a well-formed literal
if (!part2.includes(NBSP_CLASS)) throw new Error('Part 2 has no chr(160) in the name normalization — the NBSP CONTROL would be vacuous')

export default {
  fixture: FIXTURE,
  payload: `${part1}\n${part2}`,
  arms: [
    // ── (e) one scan, one submission row ─────────────────────────────────────
    { name: 'drs-file-path-unique-any-status: a withdrawn row and a pending row cannot share a path',
      inject: `${sub('renewals/p', 'withdrawn')} ${sub('renewals/p', 'pending')}`,
      expectError: 'uq_drs_file_path' },
    { name: 'drs-file-path-distinct-ok: different paths are fine',
      inject: `${sub('renewals/p', 'withdrawn')} ${sub('renewals/q', 'pending')}
        ${assert(`to_regclass('public.uq_drs_file_path') IS NOT NULL`, 'index missing')}`,
      expect: 'pass' },

    // ── (f) the old 3-arg overload is gone ───────────────────────────────────
    { name: 'old-overload-gone: the 3-arg overload is dropped, the 4-arg one remains',
      check: `${assert(`to_regprocedure('public.replace_inspection_round_windows(uuid,text,jsonb)') IS NULL`, '3-arg overload still exists')}
        ${assert(`to_regprocedure('public.replace_inspection_round_windows(uuid,text,jsonb,bigint)') IS NOT NULL`, '4-arg overload missing')}`,
      expect: 'pass' },

    // ── (b) the open-key re-backfill ─────────────────────────────────────────
    { name: 'rebackfill-between-parts: a placeholder the old code inserted after Part 1 gets BOTH keys from Part 2',
      ...REBACKFILL,
      inject: `${emp(DET_A, 'Late Name')}\n${part2}`,
      check: `${assert(`${keyOf(`full_name = 'Late Name'`)} = 'late name'`, 'Late Name has no open key')}
        ${assert(`${nameKeyOf(`full_name = 'Late Name'`)} = 'late name'`, 'Late Name has no name key')}`,
      expect: 'pass' },
    { name: 'rebackfill-keeps-retired: a retired row never gets the open key back while a newer keyed holder exists',
      ...REBACKFILL,
      inject: `${emp(DET_A, 'Juan Dela Cruz', { created: '2026-01-01Z', open: null, nameKey: 'juan dela cruz' })}
        ${emp(DET_A, 'Juan Dela Cruz', { created: '2026-02-01Z', open: 'juan dela cruz', nameKey: 'juan dela cruz' })}
        ${part2}`,
      check: `${assert(exactlyOne(`created_at = '2026-01-01Z'`), 'retired row missing')}
        ${assert(`${keyIsNull(`created_at = '2026-01-01Z'`)}`, 'retired row got the open key back')}
        ${assert(`${keyOf(`created_at = '2026-02-01Z'`)} = 'juan dela cruz'`, 'holder lost the open key')}
        ${assert(`(SELECT count(*) FROM public.employees WHERE placeholder_open_key = 'juan dela cruz') = 1`, 'not exactly one holder')}`,
      expect: 'pass' },
    { name: 'rebackfill-never-reopens-retired: a retired row with NO holder stays retired (the open key is never re-granted by a migration)',
      ...REBACKFILL,
      inject: `${emp(DET_A, 'Juan Dela Cruz', { open: null, nameKey: 'juan dela cruz' })}
        ${part2}`,
      check: `${assert(exactlyOne(`full_name = 'Juan Dela Cruz'`), 'retired row missing')}
        ${assert(`${keyIsNull(`full_name = 'Juan Dela Cruz'`)}`, 'retired row was re-opened')}
        ${assert(`${nameKeyOf(`full_name = 'Juan Dela Cruz'`)} = 'juan dela cruz'`, 'retired row lost its name key')}`,
      expect: 'pass' },
    { name: 'rebackfill-keeps-holder: an unkeyed late row of a name that already has a holder takes no open key (the unique index would refuse)',
      ...REBACKFILL,
      inject: `${emp(DET_A, 'Juan Dela Cruz', { created: '2026-01-01Z', open: 'juan dela cruz', nameKey: 'juan dela cruz' })}
        ${emp(DET_A, 'Juan Dela Cruz', { created: '2026-02-01Z' })}
        ${part2}`,
      check: `${assert(`${keyOf(`created_at = '2026-01-01Z'`)} = 'juan dela cruz'`, 'older holder lost the key')}
        ${assert(`${keyIsNull(`created_at = '2026-02-01Z'`)}`, 'late row took the key')}
        ${assert(`${nameKeyOf(`created_at = '2026-02-01Z'`)} = 'juan dela cruz'`, 'late row got no name key')}`,
      expect: 'pass' },
    { name: 'rebackfill-newest-late-row-wins: two unkeyed late rows of one name — the newest holds the open key, both get the name key',
      ...REBACKFILL,
      inject: `${emp(DET_A, 'Late  Name', { created: '2026-01-01Z' })}
        ${emp(DET_A, 'late name ', { created: '2026-02-01Z' })}
        ${emp(DET_A, 'Coded Guy', { code: 'G1', created: '2026-03-01Z' })}
        ${part2}`,
      check: `${assert(`${keyOf(`created_at = '2026-02-01Z'`)} = 'late name'`, 'newest late row has no open key')}
        ${assert(`${keyIsNull(`created_at = '2026-01-01Z'`)}`, 'older late row took the key')}
        ${assert(`${nameKeyOf(`created_at = '2026-01-01Z'`)} = 'late name'`, 'older late row got no name key')}
        ${assert(`${keyIsNull(`guard_code = 'G1'`)}`, 'coded guard was keyed')}
        ${assert(`${nameKeyIsNull(`guard_code = 'G1'`)}`, 'coded guard got a name key')}`,
      expect: 'pass' },
    { name: 'rebackfill-nbsp: a late row with non-breaking spaces is keyed like its plain-space spelling and joins the same name (newest holds the open key)',
      ...REBACKFILL,
      inject: `${emp(DET_A, 'Late Name', { created: '2026-01-01Z' })}
        ${emp(DET_A, `Late${NBSP}${NBSP}Name${NBSP}`, { created: '2026-02-01Z' })}
        ${part2}`,
      check: `${assert(`${keyOf(`created_at = '2026-02-01Z'`)} = 'late name'`, 'NBSP late row open key not folded')}
        ${assert(`${nameKeyOf(`created_at = '2026-02-01Z'`)} = 'late name'`, 'NBSP late row name key not folded')}
        ${assert(`${keyIsNull(`created_at = '2026-01-01Z'`)}`, 'plain-space row also took the open key — NBSP split the name')}`,
      expect: 'pass' },
    { name: 'NBSP CONTROL rebackfill: without chr(160) in Part 2 the NBSP late row keys a different name',
      payload: part1.split(NBSP_CLASS).join(''),
      inject: `${emp(DET_A, `Late${NBSP}Name`)}\n${part2.split(NBSP_CLASS).join('')}`,
      check: `${assert(`${nameKeyOf(`detachment_id = ${DET_A}`)} IS NOT NULL`, 'control setup: the NBSP late row has no name key at all')}
        ${assert(`${nameKeyOf(`detachment_id = ${DET_A}`)} = 'late name'`, 'NBSP late row name key not folded')}`,
      expectError: 'NBSP late row name key not folded' },
    { name: 'rebackfill-idempotent: running Part 2 twice changes nothing and does not error',
      ...REBACKFILL,
      inject: `${emp(DET_A, 'Late Name')}\n${part2}\n${part2}`,
      check: `${assert(`${keyOf(`full_name = 'Late Name'`)} = 'late name'`, 'open key lost on the second run')}`,
      expect: 'pass' },
  ],
}
