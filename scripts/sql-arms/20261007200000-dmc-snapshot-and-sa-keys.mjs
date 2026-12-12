// replay-ok: Disposable SQL test fixture with synthetic rows, not a migration generator.
// Arms for Migration C — store-group extras PR 3. Today: the DMC half (group_label + render_props, extras E8 + E9,
// decision D5) and the SA-keys half (store_group_sa_keys, extra E6, decision D6).
// The harness runs ONE fixture + ONE payload per spec (fixture → setup → payload → inject → check), so:
//   fixture = the store-groups world + a minimal dmc_documents (live policies, see below)
//   payload = Migration A (C's SA-keys half calls A's store_group_sa_key) followed by Migration C.
import fs from 'node:fs'
import { ids as I, id, fixture as groupsFixture, asUser, asAnon, asPostgres } from '../lib/store-groups-sql-fixture.mjs'

const A = fs.readFileSync('supabase/migrations/20261005120000_store_group_names_schema.sql', 'utf8')
const C = fs.readFileSync('supabase/migrations/20261007200000_dmc_snapshot_and_sa_keys.sql', 'utf8')

// dmc_documents as it stands today: the table from 20260529020100; admin_all as wrapped in is_active_user() by the
// 20260604141000 sweep; staff_select as REPLACED by 20260827150000 (active admin/supervisor only; the original
// sa/accounting audience is gone — the brief's "sa role can read" no longer holds on the live policy).
// Only the columns the arms touch are kept; the live-unique index is copied verbatim.
const dmcFixture = `
CREATE TABLE public.dmc_documents (
  id             uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  detachment_id  uuid NOT NULL REFERENCES public.detachments(id),
  client_id      uuid NOT NULL REFERENCES public.clients(id),
  period_code    text NOT NULL,
  period_type    text NOT NULL CHECK (period_type IN ('payroll','billing','beyond_12h')),
  period_start   date NOT NULL,
  period_end     date NOT NULL,
  pdf_path       text,
  voided_at      timestamptz,
  created_at     timestamptz NOT NULL DEFAULT now(),
  updated_at     timestamptz NOT NULL DEFAULT now()
);
CREATE UNIQUE INDEX dmc_documents_live_uniq ON public.dmc_documents (detachment_id, period_code, period_type) WHERE voided_at IS NULL;
ALTER TABLE public.dmc_documents ENABLE ROW LEVEL SECURITY;
CREATE POLICY dmc_documents_admin_all ON public.dmc_documents FOR ALL TO authenticated
  USING ((select public.is_active_user()) AND ( EXISTS (SELECT 1 FROM profiles WHERE id = (SELECT auth.uid()) AND roles @> ARRAY['admin']) ))
  WITH CHECK ((select public.is_active_user()) AND ( EXISTS (SELECT 1 FROM profiles WHERE id = (SELECT auth.uid()) AND roles @> ARRAY['admin']) ));
CREATE POLICY dmc_documents_staff_select ON public.dmc_documents FOR SELECT TO authenticated
  USING (
    (select is_active_user())
    and (select exists (
      select 1 from public.profiles p
      where p.id = (select auth.uid())
        and p.roles && array['admin'::text, 'supervisor'::text]
    ))
  );
GRANT SELECT, INSERT, UPDATE, DELETE ON public.dmc_documents TO authenticated;
GRANT ALL ON public.dmc_documents TO service_role;
`

const fixture = groupsFixture + dmcFixture

const DOC = id(900)   // a row generated BEFORE Migration C (legacy)
const LEGACY = `INSERT INTO public.dmc_documents (id, detachment_id, client_id, period_code, period_type, period_start, period_end)
  VALUES ('${DOC}', '${I.P1}', '${I.PS}', '2026-09B', 'payroll', '2026-09-16', '2026-09-30');`
// A row carrying a snapshot, written after C (what generateDmc now does).
const FROZEN = `${asPostgres} UPDATE public.dmc_documents SET group_label = '22 (Iloilo)', render_props = '{"v":1,"props":{"title":"x"}}'::jsonb WHERE id = '${DOC}';`

const columnsOk = `${asPostgres} DO $t$ DECLARE r record; n int := 0; BEGIN
  FOR r IN SELECT column_name, data_type, is_nullable, column_default FROM information_schema.columns
            WHERE table_schema = 'public' AND table_name = 'dmc_documents' AND column_name IN ('group_label', 'render_props') LOOP
    n := n + 1;
    IF r.is_nullable <> 'YES' THEN RAISE EXCEPTION '% must be nullable', r.column_name; END IF;
    IF r.column_default IS NOT NULL THEN RAISE EXCEPTION '% must have no default', r.column_name; END IF;
    IF r.column_name = 'group_label' AND r.data_type <> 'text' THEN RAISE EXCEPTION 'group_label must be text, is %', r.data_type; END IF;
    IF r.column_name = 'render_props' AND r.data_type <> 'jsonb' THEN RAISE EXCEPTION 'render_props must be jsonb, is %', r.data_type; END IF;
  END LOOP;
  IF n <> 2 THEN RAISE EXCEPTION 'expected both new columns, found %', n; END IF;
END $t$;`

// What a session user sees of the one row: how many rows, and render_props itself.
const sees = (uid, wantRows) => asUser(uid) + `DO $t$ DECLARE n int; v text; BEGIN
  SELECT count(*), max(render_props->>'v') INTO n, v FROM public.dmc_documents;
  IF n <> ${wantRows} THEN RAISE EXCEPTION 'user % sees % rows, expected ${wantRows}', '${uid}', n; END IF;
  ${wantRows ? `IF v IS DISTINCT FROM '1' THEN RAISE EXCEPTION 'render_props not readable: %', v; END IF;` : ''}
END $t$;`

const arms = [
  // ── DMC half ───────────────────────────────────────────────────────
  { name: 'columns exist, nullable, no default (text + jsonb)', check: columnsOk, expect: 'pass' },
  { name: 'legacy rows are untouched: group_label and render_props stay NULL (migration C is inert)',
    setup: LEGACY,
    check: `${asPostgres} DO $t$ BEGIN
      IF (SELECT count(*) FROM public.dmc_documents) <> 1 THEN RAISE EXCEPTION 'row count changed'; END IF;
      IF (SELECT group_label FROM public.dmc_documents WHERE id = '${DOC}') IS NOT NULL
      OR (SELECT render_props FROM public.dmc_documents WHERE id = '${DOC}') IS NOT NULL THEN RAISE EXCEPTION 'legacy row must keep NULL'; END IF;
    END $t$;`, expect: 'pass' },
  { name: 'staff (admin, supervisor) can read render_props; no new audience: sa-only, inactive admin, guard and anon read no rows',
    setup: LEGACY, inject: FROZEN,
    check: sees(I.ADMIN, 1) + sees(I.SUPERVISOR, 1)
      + sees(I.SA1_USER, 0) + sees(I.INACTIVE, 0) + sees(I.GUARD_LINKED, 0)
      + `RESET ROLE; SET ROLE anon; SELECT set_config('request.jwt.claims', '{"role":"anon"}', false);
         DO $t$ BEGIN PERFORM 1 FROM public.dmc_documents; END $t$;`,
    expectError: 'permission denied for table dmc_documents' },
  { name: 'no new writer: an admin can freeze a snapshot, a supervisor cannot change it',
    setup: LEGACY,
    check: asUser(I.ADMIN) + `UPDATE public.dmc_documents SET group_label = 'A', render_props = '{"v":1}'::jsonb WHERE id = '${DOC}';`
      + asUser(I.SUPERVISOR) + `UPDATE public.dmc_documents SET group_label = 'B', render_props = '{"v":2}'::jsonb WHERE id = '${DOC}';`
      + `${asPostgres} DO $t$ BEGIN
           IF (SELECT group_label FROM public.dmc_documents WHERE id = '${DOC}') IS DISTINCT FROM 'A' THEN RAISE EXCEPTION 'supervisor must not write, or admin could not'; END IF;
         END $t$;`, expect: 'pass' },
  { name: 'migration C is idempotent: applied twice, columns, a frozen row and store_group_sa_keys survive',
    setup: LEGACY, payload: A + C + C, inject: FROZEN,
    check: columnsOk + `${asPostgres} DO $t$ BEGIN
      IF (SELECT group_label FROM public.dmc_documents WHERE id = '${DOC}') IS DISTINCT FROM '22 (Iloilo)' THEN RAISE EXCEPTION 'frozen label lost'; END IF;
      IF (SELECT count(*) FROM public.store_group_sa_keys(ARRAY['${I.P1}']::uuid[])) <> 1 THEN RAISE EXCEPTION 'store_group_sa_keys lost after a second apply'; END IF;
    END $t$;`, expect: 'pass' },

  // ── SA-keys half (extra E6, decision D6): store_group_sa_keys(uuid[]) ──────
  { name: 'sa_keys: a store with no client still returns its junction SA',
    setup: `${asPostgres} UPDATE public.detachments SET client_id = NULL WHERE id = '${I.P1}';`,
    check: asUser(I.ADMIN) + `DO $t$ DECLARE k text; BEGIN
      SELECT sa_key INTO k FROM public.store_group_sa_keys(ARRAY['${I.P1}']::uuid[]);
      IF k IS DISTINCT FROM '${I.SA1}' THEN RAISE EXCEPTION 'clientless P1 must keep SA1, got %', k; END IF;
    END $t$;`, expect: 'pass' },
  { name: "sa_keys: the 'sa'-type employee beats a smaller-id supervisor listed as Security Assistant",
    // SV1 (supervisor, id ...200) sorts BELOW SA1 (sa, id ...201): without the D6 preference SV1 would win.
    setup: `${asPostgres} INSERT INTO public.detachment_supervisors (detachment_id, employee_id, position) VALUES ('${I.P1}', '${I.SV1}', 'Security Assistant');`,
    check: asUser(I.ADMIN) + `DO $t$ DECLARE k text; BEGIN
      IF NOT (SELECT '${I.SV1}'::uuid < '${I.SA1}'::uuid) THEN RAISE EXCEPTION 'fixture: SV1 must sort below SA1'; END IF;
      IF (SELECT count(*) FROM public.detachment_supervisors WHERE detachment_id = '${I.P1}' AND position = 'Security Assistant') <> 2 THEN
        RAISE EXCEPTION 'fixture: P1 must list two Security Assistant rows'; END IF;
      SELECT sa_key INTO k FROM public.store_group_sa_keys(ARRAY['${I.P1}']::uuid[]);
      IF k IS DISTINCT FROM '${I.SA1}' THEN RAISE EXCEPTION 'sa-type SA1 must beat supervisor SV1, got %', k; END IF;
    END $t$;`, expect: 'pass' },
  { name: "sa_keys: an SA-role caller gets the same key: the 'sa'-type SA1 beats the smaller-id supervisor SV1 for them too",
    // The arm above runs as ADMIN. An SA reads through their own scope, so the preference must hold there as well.
    setup: `${asPostgres} INSERT INTO public.detachment_supervisors (detachment_id, employee_id, position) VALUES ('${I.P1}', '${I.SV1}', 'Security Assistant');`,
    check: asUser(I.SA1_USER) + `DO $t$ DECLARE k text; n int; BEGIN
      SELECT count(*) INTO n FROM public.detachment_supervisors WHERE detachment_id = '${I.P1}' AND position = 'Security Assistant';
      IF n <> 2 THEN RAISE EXCEPTION 'fixture: P1 must list SV1 and SA1 as Security Assistant, saw % row(s)', n; END IF;
      SELECT sa_key INTO k FROM public.store_group_sa_keys(ARRAY['${I.P1}']::uuid[]);
      IF k IS DISTINCT FROM '${I.SA1}' THEN RAISE EXCEPTION 'an SA caller must get SA1, got %', k; END IF;
    END $t$;`, expect: 'pass' },
  { name: 'sa_keys: one row per visible id, with junction, raw and unassigned keys and the raw name',
    check: asUser(I.ADMIN) + `DO $t$ DECLARE n int; BEGIN
      SELECT count(*) INTO n FROM public.store_group_sa_keys(ARRAY['${I.P1}','${I.P8}','${I.P11}']::uuid[]);
      IF n <> 3 THEN RAISE EXCEPTION 'expected 3 rows, got %', n; END IF;
      IF (SELECT sa_key FROM public.store_group_sa_keys(ARRAY['${I.P8}']::uuid[])) IS DISTINCT FROM 'raw:dee lim' THEN RAISE EXCEPTION 'P8 raw key'; END IF;
      IF (SELECT sa_name_raw FROM public.store_group_sa_keys(ARRAY['${I.P8}']::uuid[])) IS DISTINCT FROM 'Dee Lim' THEN RAISE EXCEPTION 'P8 raw name'; END IF;
      IF (SELECT sa_key FROM public.store_group_sa_keys(ARRAY['${I.P11}']::uuid[])) IS DISTINCT FROM 'unassigned' THEN RAISE EXCEPTION 'P11 unassigned'; END IF;
    END $t$;`, expect: 'pass' },
  { name: "sa_keys: ids the caller cannot read are absent, not 'unassigned' (an inactive user gets zero rows)",
    check: asUser(I.ADMIN) + `DO $t$ DECLARE n int; BEGIN
      SELECT count(*) INTO n FROM public.store_group_sa_keys(ARRAY['${I.P1}','${I.P2}']::uuid[]);
      IF n <> 2 THEN RAISE EXCEPTION 'active admin must see both rows, got %', n; END IF;
    END $t$;`
      + asUser(I.INACTIVE) + `DO $t$ DECLARE n int; BEGIN
      SELECT count(*) INTO n FROM public.store_group_sa_keys(ARRAY['${I.P1}','${I.P2}']::uuid[]);
      IF n <> 0 THEN RAISE EXCEPTION 'inactive user must see no rows, got %', n; END IF;
    END $t$;`, expect: 'pass' },
  { name: 'sa_keys: anon cannot execute',
    check: asAnon + `SELECT * FROM public.store_group_sa_keys(ARRAY['${I.P1}']::uuid[]);`,
    expectError: 'permission denied for function store_group_sa_keys' },
]

export default { fixture, payload: A + C, arms }
