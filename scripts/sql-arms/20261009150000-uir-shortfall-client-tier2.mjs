// replay-ok: Disposable SQL test fixture with synthetic rows, not a migration generator.
// Arms for v_uir_shortfall_daily.client_id tier 2. Spec: docs/superpowers/specs/2026-10-08-head-sa-design.md (UIR scope rides on client_id)
//
// The fixture is the PRE-migration world. The OLD view (+ its grants) is SLICED, byte for byte, out of
// 20260916200000_uir_attendance_guard_days.sql (the latest definition; 20260922120000 only re-granted SELECT), so a
// moved anchor fails loudly instead of the fixture drifting. v_uir_guard_attendance is a stand-in view over a plain
// table (its own eligibility logic is not under test) carrying only the five columns the shortfall view reads.
// guard_uirs.client_id precedence being mirrored (guard_uirs_set_client_id, 20261008150200):
//   (1) stores.client_id  (2) client of stores.detachment_id  (3) detachments.client_id of the row's own detachment.
// FIDELITY / BITE: the `pre-fix` arms set `payload: ''`, so the migration is NOT applied and the OLD view answers;
// the tier-2 arm must come back with the tier-3 client there (expectError), proving the fixture models the bug.
import fs from 'node:fs'

const id = (n) => `00000000-0000-0000-0000-${String(n).padStart(12, '0')}`
const I = {
  CA: id(1), CB: id(2), CC: id(3),                 // clients A, B, C
  DA: id(11), DB: id(12), DN: id(13),              // detachments: client A, client B, no client
  S_T2: id(21), S_OWN: id(22), S_NONE: id(23), S_T2NULL: id(24), S_ALL_NULL: id(25),   // stores
  G_T2: id(31), G_OWN: id(32), G_T3: id(33), G_DETONLY: id(34), G_FALL: id(35), G_NULL: id(36),  // guards
  USER: id(41),
}
const asUser = `RESET ROLE; SET ROLE authenticated; SELECT set_config('request.jwt.claims', '{"sub":"${I.USER}"}', false);`
const asAnon = `RESET ROLE; SET ROLE anon; SELECT set_config('request.jwt.claims', '', false);`
const asPostgres = `RESET ROLE; SELECT set_config('request.jwt.claims', '', false);`

const OLD_FILE = 'supabase/migrations/20260916200000_uir_attendance_guard_days.sql'
/** Slice [from .. to] (inclusive) out of a real migration; both anchors must exist and the start be unique. */
const slice = (file, from, to) => {
  const src = fs.readFileSync(file, 'utf8')
  const a = src.indexOf(from)
  if (a === -1 || src.indexOf(from, a + 1) !== -1) throw new Error(`slice: start anchor missing/ambiguous in ${file}: ${from}`)
  const b = src.indexOf(to, a)
  if (b === -1) throw new Error(`slice: end anchor not found in ${file}: ${to}`)
  return src.slice(a, b + to.length)
}
const OLD_VIEW = slice(OLD_FILE,
  'create or replace view public.v_uir_shortfall_daily',
  'grant select on public.v_uir_shortfall_daily to authenticated, service_role;')

// PRE-migration world.
const fixture = `
ALTER ROLE service_role BYPASSRLS;
CREATE SCHEMA auth;
CREATE FUNCTION auth.uid() RETURNS uuid LANGUAGE sql STABLE
  AS $$ SELECT (nullif(current_setting('request.jwt.claims', true), '')::jsonb->>'sub')::uuid $$;
GRANT USAGE ON SCHEMA auth TO anon, authenticated, service_role;

CREATE TABLE public.employees (id uuid PRIMARY KEY, full_name text, guard_code text);
CREATE TABLE public.detachments (id uuid PRIMARY KEY, name text NOT NULL, client_id uuid);
CREATE TABLE public.stores (id uuid PRIMARY KEY, name text NOT NULL, client_id uuid, detachment_id uuid REFERENCES public.detachments(id));
CREATE TABLE public.guard_uirs (id uuid PRIMARY KEY DEFAULT gen_random_uuid(), guard_id uuid, incident_date timestamptz, deleted_at timestamptz);
CREATE TABLE public.attendance_stub (guard_id uuid, store_id uuid, detachment_id uuid, shift text, report_date date);
-- Stand-in for the real eligibility view: only the five columns the shortfall view selects from it.
CREATE VIEW public.v_uir_guard_attendance AS SELECT guard_id, store_id, detachment_id, shift, report_date FROM public.attendance_stub;
GRANT SELECT ON public.employees, public.detachments, public.stores, public.guard_uirs, public.attendance_stub,
  public.v_uir_guard_attendance TO authenticated, service_role;

-- ===== OLD view + grants, sliced verbatim from ${OLD_FILE} =====
${OLD_VIEW}

INSERT INTO public.detachments (id, name, client_id) VALUES
  ('${I.DA}', 'DA', '${I.CA}'), ('${I.DB}', 'DB', '${I.CB}'), ('${I.DN}', 'DN', NULL);
INSERT INTO public.stores (id, name, client_id, detachment_id) VALUES
  ('${I.S_T2}',      'S client-less, det client A',  NULL,       '${I.DA}'),
  ('${I.S_OWN}',     'S own client C, det client A', '${I.CC}',  '${I.DA}'),
  ('${I.S_NONE}',    'S client-less, no detachment', NULL,       NULL),
  ('${I.S_T2NULL}',  'S client-less, det client-less', NULL,     '${I.DN}'),
  ('${I.S_ALL_NULL}', 'S client-less, det client-less', NULL,    '${I.DN}');
INSERT INTO public.employees (id, full_name, guard_code) VALUES
  ('${I.G_T2}', 'G t2', 'G1'), ('${I.G_OWN}', 'G own', 'G2'), ('${I.G_T3}', 'G t3', 'G3'),
  ('${I.G_DETONLY}', 'G det', 'G4'), ('${I.G_FALL}', 'G fall', 'G5'), ('${I.G_NULL}', 'G null', 'G6');
-- Every row's OWN detachment is DB (client B) unless noted, so tier 3 is always distinguishable from tiers 1/2.
INSERT INTO public.attendance_stub (guard_id, store_id, detachment_id, shift, report_date) VALUES
  ('${I.G_T2}',      '${I.S_T2}',      '${I.DB}', 'day', '2026-10-01'),   -- tier 2 -> A (tier 3 would say B)
  ('${I.G_OWN}',     '${I.S_OWN}',     '${I.DB}', 'day', '2026-10-01'),   -- tier 1 -> C (beats tier 2 = A and tier 3 = B)
  ('${I.G_T3}',      '${I.S_NONE}',    '${I.DB}', 'day', '2026-10-01'),   -- store has neither -> tier 3 = B
  ('${I.G_DETONLY}', NULL,             '${I.DB}', 'day', '2026-10-01'),   -- detachment-only row -> tier 3 = B
  ('${I.G_FALL}',    '${I.S_T2NULL}',  '${I.DA}', 'day', '2026-10-01'),   -- store det client-less -> falls through to tier 3 = A
  ('${I.G_NULL}',    '${I.S_ALL_NULL}', '${I.DN}', 'day', '2026-10-01');  -- nothing anywhere -> NULL
-- Two live UIRs + one deleted for the tier-2 guard on its day (uir_count must stay 2).
INSERT INTO public.guard_uirs (guard_id, incident_date, deleted_at) VALUES
  ('${I.G_T2}', '2026-10-01 10:00+08', NULL), ('${I.G_T2}', '2026-10-01 14:00+08', NULL), ('${I.G_T2}', '2026-10-01 15:00+08', now());
`

// payload = the migration under test.
const payload = fs.readFileSync('supabase/migrations/20261009150000_uir_shortfall_client_tier2.sql', 'utf8')

// The view's client_id for one guard must equal want (null => IS NULL). Reads as the signed-in role (invoker view).
const clientIs = (guard, want, label) => `DO $t$ DECLARE c uuid; n int; BEGIN
  SELECT count(*), max(client_id::text)::uuid INTO n, c FROM public.v_uir_shortfall_daily WHERE guard_id = '${guard}';
  IF n <> 1 THEN RAISE EXCEPTION '${label}: % rows for the guard, expected 1', n; END IF;
  IF c IS DISTINCT FROM ${want ? `'${want}'::uuid` : 'NULL::uuid'} THEN RAISE EXCEPTION '${label}: client_id %, expected ${want ?? 'NULL'}', c; END IF;
END $t$;`

export default {
  fixture,
  payload,
  arms: [
    { name: 'tier 2: a client-less store whose detachment has client A -> client A (not the row detachment\'s B)', check: asUser + clientIs(I.G_T2, I.CA, 'tier 2'), expect: 'pass' },
    { name: 'tier 1: a store with its own client wins over its detachment\'s and the row detachment\'s', check: asUser + clientIs(I.G_OWN, I.CC, 'tier 1'), expect: 'pass' },
    { name: 'tier 3: a client-less store with no detachment falls to the row detachment (B)', check: asUser + clientIs(I.G_T3, I.CB, 'tier 3 (store has nothing)'), expect: 'pass' },
    { name: 'tier 3: a detachment-only row (no store) falls to the row detachment (B)', check: asUser + clientIs(I.G_DETONLY, I.CB, 'tier 3 (no store)'), expect: 'pass' },
    { name: 'tier 3: a store whose detachment is client-less falls through to the row detachment (A)', check: asUser + clientIs(I.G_FALL, I.CA, 'tier 3 (store det client-less)'), expect: 'pass' },
    { name: 'no tier has a client -> client_id IS NULL (row kept, not dropped)', check: asUser + clientIs(I.G_NULL, null, 'all null'), expect: 'pass' },
    { name: 'conservation: still exactly one row per attendance row (the new join cannot fan out or drop rows)', check: asUser + `DO $t$ DECLARE n int; BEGIN
        SELECT count(*) INTO n FROM public.v_uir_shortfall_daily; IF n <> 6 THEN RAISE EXCEPTION 'view has % rows, expected 6', n; END IF; END $t$;`, expect: 'pass' },
    { name: 'uir_count unaffected: the tier-2 guard still has 2 live UIRs on the day', check: asUser + `DO $t$ DECLARE n int; BEGIN
        SELECT uir_count INTO n FROM public.v_uir_shortfall_daily WHERE guard_id = '${I.G_T2}'; IF n <> 2 THEN RAISE EXCEPTION 'uir_count %, expected 2', n; END IF; END $t$;`, expect: 'pass' },
    { name: 'same 11 columns, same order and types as before', check: asPostgres + `DO $t$ DECLARE got text; BEGIN
        SELECT string_agg(attname || ':' || format_type(atttypid, atttypmod), ',' ORDER BY attnum) INTO got
          FROM pg_attribute WHERE attrelid = 'public.v_uir_shortfall_daily'::regclass AND attnum > 0 AND NOT attisdropped;
        IF got IS DISTINCT FROM 'guard_id:uuid,full_name:text,guard_code:text,detachment_id:uuid,detachment_name:text,store_id:uuid,store_name:text,report_date:date,uir_count:integer,shift:text,client_id:uuid'
        THEN RAISE EXCEPTION 'column shape changed: %', got; END IF; END $t$;`, expect: 'pass' },
    { name: 'security_invoker=true survives the replace (reloptions)', check: asPostgres + `DO $t$ DECLARE o text[]; BEGIN
        SELECT reloptions INTO o FROM pg_class WHERE oid = 'public.v_uir_shortfall_daily'::regclass;
        IF NOT ('security_invoker=true' = ANY (coalesce(o, '{}'))) THEN RAISE EXCEPTION 'security_invoker lost: %', o; END IF; END $t$;`, expect: 'pass' },
    { name: 'grants: authenticated has SELECT only; service_role SELECT; anon nothing', check: asPostgres + `DO $t$ DECLARE r text; bad text; BEGIN
        IF NOT has_table_privilege('authenticated', 'public.v_uir_shortfall_daily', 'SELECT') THEN RAISE EXCEPTION 'authenticated lost SELECT'; END IF;
        IF NOT has_table_privilege('service_role', 'public.v_uir_shortfall_daily', 'SELECT') THEN RAISE EXCEPTION 'service_role lost SELECT'; END IF;
        FOREACH r IN ARRAY ARRAY['authenticated', 'service_role'] LOOP
          SELECT string_agg(p, ',') INTO bad FROM unnest(ARRAY['INSERT','UPDATE','DELETE','TRUNCATE','REFERENCES','TRIGGER']) p
            WHERE has_table_privilege(r, 'public.v_uir_shortfall_daily', p);
          IF bad IS NOT NULL THEN RAISE EXCEPTION '% holds write privileges on the view: %', r, bad; END IF;
        END LOOP;
        SELECT string_agg(p, ',') INTO bad FROM unnest(ARRAY['SELECT','INSERT','UPDATE','DELETE','TRUNCATE','REFERENCES','TRIGGER']) p
          WHERE has_table_privilege('anon', 'public.v_uir_shortfall_daily', p);
        IF bad IS NOT NULL THEN RAISE EXCEPTION 'anon holds % on the view', bad; END IF;
      END $t$;`, expect: 'pass' },
    { name: 'grants: a stray anon SELECT is revoked by the migration (revoke from public, anon is restated)', setup: 'GRANT SELECT ON public.v_uir_shortfall_daily TO anon;',
      check: asAnon + `SELECT count(*) FROM public.v_uir_shortfall_daily;`, expectError: 'permission denied for view v_uir_shortfall_daily' },
    { name: 'anon cannot read the view', check: asAnon + `SELECT count(*) FROM public.v_uir_shortfall_daily;`, expectError: 'permission denied for view v_uir_shortfall_daily' },
    { name: 'bite: a restatement that forgets WITH (security_invoker = true) is caught by the reloptions arm',
      payload: payload.replace('with (security_invoker = true)', ''),
      check: asPostgres + `DO $t$ DECLARE o text[]; BEGIN
        SELECT reloptions INTO o FROM pg_class WHERE oid = 'public.v_uir_shortfall_daily'::regclass;
        IF NOT ('security_invoker=true' = ANY (coalesce(o, '{}'))) THEN RAISE EXCEPTION 'security_invoker lost: %', o; END IF; END $t$;`, expectError: 'security_invoker lost' },
    // ── PRE-FIX fidelity / bite: payload '' => the migration is NOT applied, the OLD view answers ──
    { name: 'bite: pre-fix view gives the tier-2 guard the ROW detachment\'s client B, not A', payload: '',
      check: asUser + clientIs(I.G_T2, I.CA, 'tier 2'), expectError: 'tier 2: client_id 00000000-0000-0000-0000-000000000002, expected 00000000-0000-0000-0000-000000000001' },
    { name: 'pre-fix control: the other tiers already behaved the same under the OLD view (only tier 2 changes)', payload: '',
      check: asUser + clientIs(I.G_OWN, I.CC, 'tier 1') + clientIs(I.G_T3, I.CB, 'tier 3') + clientIs(I.G_DETONLY, I.CB, 'tier 3 det-only')
        + clientIs(I.G_FALL, I.CA, 'tier 3 fall') + clientIs(I.G_NULL, null, 'all null'), expect: 'pass' },
  ],
}
