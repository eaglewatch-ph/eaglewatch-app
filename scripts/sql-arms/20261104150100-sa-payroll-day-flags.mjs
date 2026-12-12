// scripts/sql-arms/20261104150100-sa-payroll-day-flags.mjs
// A2 day reviews PR 2: public.sa_payroll_day_flags. World = the helpers the policy calls (profiles, employees, sa_payroll_dmcs, is_active_user,
// is_admin_tier, auth.uid) + Supabase's default table privileges (ALTER DEFAULT PRIVILEGES ... GRANT ALL ... TO anon, authenticated, service_role),
// so the REVOKE in the payload (session roles AND service_role) is what is under test. The payload is the table block of the migration; the optional-kinds block is its own arm.
// Per guard an ALLOW and a DENY, then MUTATION controls: every control removes one guard line and must turn the matching arm red.
// replay-ok: Disposable SQL test fixture with synthetic rows, not a migration generator.
import { slice, id, asAuth, asService, assert } from './lib/kit.mjs'

const MIG = 'supabase/migrations/20261104150100_sa_payroll_day_flags.sql'
const payload = slice(MIG, '-- BEGIN DAY FLAGS TABLE', '-- END DAY FLAGS TABLE')
const optionalBlock = slice(MIG, '-- BEGIN OPTIONAL KINDS', '-- END OPTIONAL KINDS')
const mut = (src, from, to, label) => {
  const out = src.split(from).join(to)
  if (out === src) throw new Error(`control ${label} did not change the payload`)
  return out
}

const SA = 1, SA_LINKED = 2, OTHER_SA = 3, ADMIN = 5, INACTIVE_ADMIN = 6
const EMP = 101, EMP_LINKED = 102, EMP_OTHER = 103
const DMC = 201, DMC_LINKED = 202, DMC_OTHER = 203
const T = 'public.sa_payroll_day_flags'
// single-line fragments of the migration (each sits on ONE line, so indentation never matters to a control)
const ACTIVE = '(SELECT public.is_active_user())'
const OWN_TEST = 'AND (e.user_id = (SELECT auth.uid()) OR (SELECT auth.uid()) = ANY (e.linked_user_ids))'
const LINKED_ARM = ' OR (SELECT auth.uid()) = ANY (e.linked_user_ids)'
const SCOPE = 'WHERE d.id = sa_payroll_day_flags.dmc_id'
const REVOKE = 'REVOKE ALL ON public.sa_payroll_day_flags FROM PUBLIC, anon, authenticated, service_role;'
const NOTE_LEN = 'char_length(note) BETWEEN 1 AND 500'
const NOTE_NONBLANK = "note ~ '\\S'"
const ADMIN_LEG = '(SELECT public.is_admin_tier())'
const UNIQUE_IDX = 'CREATE UNIQUE INDEX IF NOT EXISTS sa_payroll_day_flags_one_open'
const PARTIAL = 'WHERE cleared_at IS NULL;'

const fixture = `
ALTER ROLE service_role BYPASSRLS;
CREATE SCHEMA auth;
CREATE FUNCTION auth.uid() RETURNS uuid LANGUAGE sql STABLE
  AS $$ SELECT (nullif(current_setting('request.jwt.claims', true), '')::jsonb->>'sub')::uuid $$;
GRANT USAGE ON SCHEMA auth TO authenticated, service_role, anon;
GRANT USAGE ON SCHEMA public TO authenticated, service_role, anon;
CREATE TABLE public.profiles (id uuid PRIMARY KEY, roles text[] NOT NULL DEFAULT '{}', status text NOT NULL DEFAULT 'active');
CREATE TABLE public.employees (id uuid PRIMARY KEY, user_id uuid, linked_user_ids uuid[]);
CREATE TABLE public.sa_payroll_dmcs (id uuid PRIMARY KEY, sa_id uuid NOT NULL REFERENCES public.employees(id) ON DELETE CASCADE);
GRANT SELECT ON public.profiles, public.employees, public.sa_payroll_dmcs TO authenticated;
CREATE FUNCTION public.is_active_user() RETURNS boolean LANGUAGE sql STABLE SECURITY DEFINER SET search_path = ''
  AS $$ SELECT coalesce((SELECT p.status = 'active' FROM public.profiles p WHERE p.id = (SELECT auth.uid())), false) $$;
CREATE FUNCTION public.has_admin_tier_role(r text[]) RETURNS boolean LANGUAGE sql IMMUTABLE
  AS $$ SELECT coalesce(r && ARRAY['admin','super_admin','department_manager'], false) $$;
CREATE FUNCTION public.is_admin_tier() RETURNS boolean LANGUAGE sql STABLE SECURITY DEFINER SET search_path = ''
  AS $$ SELECT coalesce((SELECT public.has_admin_tier_role(p.roles) FROM public.profiles p WHERE p.id = (SELECT auth.uid())), false) $$;
INSERT INTO public.profiles (id, roles, status) VALUES
  ('${id(SA)}', ARRAY['sa'], 'active'), ('${id(SA_LINKED)}', ARRAY['sa'], 'active'), ('${id(OTHER_SA)}', ARRAY['sa'], 'active'),
  ('${id(ADMIN)}', ARRAY['super_admin','admin'], 'active'), ('${id(INACTIVE_ADMIN)}', ARRAY['super_admin','admin'], 'inactive');
INSERT INTO public.employees VALUES
  ('${id(EMP)}', '${id(SA)}', ARRAY[]::uuid[]),
  ('${id(EMP_LINKED)}', NULL, ARRAY['${id(SA_LINKED)}'::uuid]),
  ('${id(EMP_OTHER)}', '${id(OTHER_SA)}', ARRAY[]::uuid[]);
INSERT INTO public.sa_payroll_dmcs VALUES
  ('${id(DMC)}', '${id(EMP)}'), ('${id(DMC_LINKED)}', '${id(EMP_LINKED)}'), ('${id(DMC_OTHER)}', '${id(EMP_OTHER)}');
-- Supabase's default privileges: a NEW public table is born with ALL for the three API roles. The payload's REVOKE is what closes it.
ALTER DEFAULT PRIVILEGES IN SCHEMA public GRANT ALL ON TABLES TO anon, authenticated, service_role;
CREATE FUNCTION public.optional_notification_kinds() RETURNS text[] LANGUAGE sql IMMUTABLE AS $$ SELECT ARRAY['old_kind']::text[] $$;
`

// rows for the allow/deny arms, inserted by the arm runner's superuser session AFTER the payload (the table does not exist before it)
const seed = `
INSERT INTO ${T} (id, dmc_id, work_date, note, flagged_by) VALUES
  ('${id(301)}', '${id(DMC)}', '2026-11-03', 'own open', '${id(ADMIN)}'),
  ('${id(302)}', '${id(DMC_LINKED)}', '2026-11-04', 'linked open', '${id(ADMIN)}'),
  ('${id(303)}', '${id(DMC_OTHER)}', '2026-11-05', 'other open', '${id(ADMIN)}');
INSERT INTO ${T} (id, dmc_id, work_date, note, flagged_by, cleared_by, cleared_at) VALUES
  ('${id(304)}', '${id(DMC)}', '2026-11-06', 'own cleared', '${id(ADMIN)}', '${id(ADMIN)}', now());
`
const n = (where, want, label) => assert(`(SELECT count(*) FROM ${T} WHERE ${where}) = ${want}`, `${label}: expected ${want}`)
const ownRead = (u, who, own, others) => asAuth(u) + n(`id IN (${own})`, own.split(',').length, `${who} own`) + n(`id IN (${others})`, 0, `${who} others`)
const OWN = `'${id(301)}','${id(304)}'`, LINKED = `'${id(302)}'`, OTHER = `'${id(303)}'`

export default {
  fixture,
  payload,
  arms: [
    // ---- ALLOW
    { name: 'the SA (primary login) reads their own open and cleared flags and nobody else\'s', inject: seed, check: ownRead(SA, 'primary', OWN, `${LINKED},${OTHER}`), expect: 'pass' },
    { name: 'a LINKED login reads its SA\'s flag and nobody else\'s', inject: seed, check: ownRead(SA_LINKED, 'linked', LINKED, `${OWN},${OTHER}`), expect: 'pass' },
    { name: 'another SA reads only their own flag', inject: seed, check: ownRead(OTHER_SA, 'other', OTHER, `${OWN},${LINKED}`), expect: 'pass' },
    { name: 'the admin tier (super_admin + admin) reads every flag', inject: seed, check: asAuth(ADMIN) + n('true', 4, 'admin all'), expect: 'pass' },
    { name: 'service_role writes (INSERT, UPDATE, DELETE) and reads', inject: seed, check: asService + `INSERT INTO ${T} (dmc_id, work_date, note, flagged_by) VALUES ('${id(DMC)}', '2026-11-09', 'svc', '${id(ADMIN)}'); UPDATE ${T} SET note = 'svc2' WHERE note = 'svc'; DELETE FROM ${T} WHERE note = 'svc2';` + n('true', 4, 'service all'), expect: 'pass' },
    { name: 'a day whose flag was cleared can be flagged again (partial unique index)', inject: seed, check: `INSERT INTO ${T} (dmc_id, work_date, note, flagged_by) VALUES ('${id(DMC)}', '2026-11-06', 'again', '${id(ADMIN)}');` + n("work_date = '2026-11-06'", 2, 'reflag'), expect: 'pass' },
    { name: 'a 500-character note is accepted', inject: seed, check: `INSERT INTO ${T} (dmc_id, work_date, note, flagged_by) VALUES ('${id(DMC)}', '2026-11-10', repeat('x', 500), '${id(ADMIN)}');`, expect: 'pass' },
    { name: 'cascade: deleting a DMC removes its flags', inject: seed, check: `DELETE FROM public.sa_payroll_dmcs WHERE id = '${id(DMC_OTHER)}';` + n(`dmc_id = '${id(DMC_OTHER)}'`, 0, 'cascade'), expect: 'pass' },
    { name: 'default privileges: authenticated holds SELECT only, anon nothing, service_role the four verbs but no TRUNCATE',
      check: assert(`has_table_privilege('authenticated', '${T}', 'SELECT') AND NOT has_table_privilege('authenticated', '${T}', 'INSERT') AND NOT has_table_privilege('authenticated', '${T}', 'UPDATE') AND NOT has_table_privilege('authenticated', '${T}', 'DELETE') AND NOT has_table_privilege('anon', '${T}', 'SELECT') AND has_table_privilege('service_role', '${T}', 'SELECT') AND has_table_privilege('service_role', '${T}', 'INSERT') AND has_table_privilege('service_role', '${T}', 'UPDATE') AND has_table_privilege('service_role', '${T}', 'DELETE') AND NOT has_table_privilege('service_role', '${T}', 'TRUNCATE')`, 'grants'), expect: 'pass' },
    { name: 'the optional-kinds block carries the full list plus the new kind', payload: payload + '\n' + optionalBlock,
      check: assert(`NOT ('old_kind' = ANY (public.optional_notification_kinds())) AND 'sa_payroll.day_flagged' = ANY (public.optional_notification_kinds()) AND 'vote_cast_disagree' = ANY (public.optional_notification_kinds())`, 'optional list'), expect: 'pass' },

    // ---- DENY
    { name: 'an unrelated SA cannot read another SA\'s flag', inject: seed, check: asAuth(OTHER_SA) + n(`dmc_id = '${id(DMC)}'`, 0, 'other SA sees EMP flags'), expect: 'pass' },
    { name: 'an INACTIVE admin reads nothing (is_active_user stays the outer gate)', inject: seed, check: asAuth(INACTIVE_ADMIN) + n('true', 0, 'inactive admin'), expect: 'pass' },
    { name: 'anon is refused at the grant', inject: seed, check: `RESET ROLE; SET ROLE anon; SELECT set_config('request.jwt.claims','{"role":"anon"}', false); SELECT 1 FROM ${T};`, expectError: `permission denied for table sa_payroll_day_flags` },
    { name: 'an SA cannot INSERT', inject: seed, check: asAuth(SA) + `INSERT INTO ${T} (dmc_id, work_date, note, flagged_by) VALUES ('${id(DMC)}', '2026-11-07', 'x', '${id(SA)}');`, expectError: 'permission denied for table sa_payroll_day_flags' },
    { name: 'an SA cannot UPDATE', inject: seed, check: asAuth(SA) + `UPDATE ${T} SET note = 'edited';`, expectError: 'permission denied for table sa_payroll_day_flags' },
    { name: 'an SA cannot DELETE', inject: seed, check: asAuth(SA) + `DELETE FROM ${T};`, expectError: 'permission denied for table sa_payroll_day_flags' },
    { name: 'even an admin cannot INSERT from a session', inject: seed, check: asAuth(ADMIN) + `INSERT INTO ${T} (dmc_id, work_date, note, flagged_by) VALUES ('${id(DMC)}', '2026-11-07', 'x', '${id(ADMIN)}');`, expectError: 'permission denied for table sa_payroll_day_flags' },
    { name: 'an empty note is refused', inject: seed, check: `INSERT INTO ${T} (dmc_id, work_date, note, flagged_by) VALUES ('${id(DMC)}', '2026-11-08', '', '${id(ADMIN)}');`, expectError: 'sa_payroll_day_flags_note_len' },
    { name: 'a 501-character note is refused', inject: seed, check: `INSERT INTO ${T} (dmc_id, work_date, note, flagged_by) VALUES ('${id(DMC)}', '2026-11-08', repeat('x', 501), '${id(ADMIN)}');`, expectError: 'sa_payroll_day_flags_note_len' },
    { name: 'service_role cannot TRUNCATE (four verbs, not ALL)', inject: seed, check: asService + `TRUNCATE ${T};`, expectError: 'permission denied for table sa_payroll_day_flags' },
    { name: 'a note of only newline and tab is refused', inject: seed, check: `INSERT INTO ${T} (dmc_id, work_date, note, flagged_by) VALUES ('${id(DMC)}', '2026-11-08', E'\\n\\t', '${id(ADMIN)}');`, expectError: 'sa_payroll_day_flags_note_len' },
    { name: 'a blank note is refused', inject: seed, check: `INSERT INTO ${T} (dmc_id, work_date, note, flagged_by) VALUES ('${id(DMC)}', '2026-11-08', '   ', '${id(ADMIN)}');`, expectError: 'sa_payroll_day_flags_note_len' },
    { name: 'a second OPEN flag on the same day is refused', inject: seed, check: `INSERT INTO ${T} (dmc_id, work_date, note, flagged_by) VALUES ('${id(DMC)}', '2026-11-03', 'dup', '${id(ADMIN)}');`, expectError: 'sa_payroll_day_flags_one_open' },
    { name: 'cleared_by without cleared_at is refused', inject: seed, check: `INSERT INTO ${T} (dmc_id, work_date, note, flagged_by, cleared_by) VALUES ('${id(DMC)}', '2026-11-11', 'half', '${id(ADMIN)}', '${id(ADMIN)}');`, expectError: 'sa_payroll_day_flags_cleared_pair' },
    { name: 'a flag needs a real DMC', inject: seed, check: `INSERT INTO ${T} (dmc_id, work_date, note, flagged_by) VALUES ('${id(999)}', '2026-11-12', 'x', '${id(ADMIN)}');`, expectError: 'violates foreign key constraint' },
    { name: 'idempotent: applying the table block twice leaves one policy and the same grants', payload: payload + '\n' + payload, inject: seed, check: asAuth(SA) + n('true', 2, 'twice own') + assert(`(SELECT count(*) FROM pg_policies WHERE tablename = 'sa_payroll_day_flags') = 1`, 'one policy'), expect: 'pass' },

    // ---- MUTATION controls: remove one guard line, the matching arm must go red (a control that cannot fail is a vacuous test)
    { name: 'control: own-SA arm neutered (AND false) -> the SA can no longer read their flags', payload: mut(payload, OWN_TEST, 'AND false', 'noOwn'), inject: seed, check: ownRead(SA, 'primary', OWN, `${LINKED},${OTHER}`), expectError: 'primary own: expected 2' },
    { name: 'control: linked-login arm removed -> the linked login goes blind', payload: mut(payload, LINKED_ARM, '', 'noLinked'), inject: seed, check: ownRead(SA_LINKED, 'linked', LINKED, `${OWN},${OTHER}`), expectError: 'linked own: expected 1' },
    { name: 'control: DMC scoping removed (WHERE true) -> another SA reads everything', payload: mut(payload, SCOPE, 'WHERE true', 'noScope'), inject: seed, check: asAuth(OTHER_SA) + n(`dmc_id = '${id(DMC)}'`, 0, 'other SA sees EMP flags'), expectError: 'other SA sees EMP flags: expected 0' },
    { name: 'control: is_active_user gate removed -> an inactive admin reads rows', payload: mut(payload, ACTIVE, 'true', 'noActive'), inject: seed, check: asAuth(INACTIVE_ADMIN) + n('true', 0, 'inactive admin'), expectError: 'inactive admin: expected 0' },
    { name: 'control: REVOKE removed -> default privileges leave INSERT open to a session', payload: mut(payload, REVOKE, '', 'noRevoke'), inject: seed, check: assert(`NOT has_table_privilege('authenticated', '${T}', 'INSERT') AND NOT has_table_privilege('anon', '${T}', 'SELECT') AND NOT has_table_privilege('service_role', '${T}', 'TRUNCATE')`, 'grants closed'), expectError: 'grants closed' },
    { name: 'control: note length check removed -> an oversized note is admitted (the "501 refused" arm would go red)', payload: mut(payload, NOTE_LEN, 'true', 'noLen'), inject: seed, check: `INSERT INTO ${T} (dmc_id, work_date, note, flagged_by) VALUES ('${id(DMC)}', '2026-11-08', repeat('x', 501), '${id(ADMIN)}');` + assert('false', 'oversized note was admitted'), expectError: 'oversized note was admitted' },
    { name: 'control: whitespace rule neutered (AND true) -> a blank note is admitted (the "blank refused" arms would go red)', payload: mut(payload, NOTE_NONBLANK, 'true', 'noNonBlank'), inject: seed, check: `INSERT INTO ${T} (dmc_id, work_date, note, flagged_by) VALUES ('${id(DMC)}', '2026-11-08', E'  \\n\\t ', '${id(ADMIN)}');` + assert('false', 'blank note was admitted'), expectError: 'blank note was admitted' },
    { name: 'control: admin-tier leg removed (false) -> an active admin reads nothing', payload: mut(payload, ADMIN_LEG, 'false', 'noAdminLeg'), inject: seed, check: asAuth(ADMIN) + n('true', 4, 'admin all'), expectError: 'admin all: expected 4' },
    { name: 'control: unique index made non-unique -> a duplicate open flag is admitted', payload: mut(payload, UNIQUE_IDX, 'CREATE INDEX IF NOT EXISTS sa_payroll_day_flags_one_open', 'noUnique'), inject: seed, check: `INSERT INTO ${T} (dmc_id, work_date, note, flagged_by) VALUES ('${id(DMC)}', '2026-11-03', 'dup', '${id(ADMIN)}');` + assert('false', 'duplicate open flag was admitted'), expectError: 'duplicate open flag was admitted' },
    { name: 'control: partial predicate dropped -> a cleared day can no longer be re-flagged', payload: mut(payload, PARTIAL, ';', 'noPartial'), inject: seed, check: `INSERT INTO ${T} (dmc_id, work_date, note, flagged_by) VALUES ('${id(DMC)}', '2026-11-06', 'again', '${id(ADMIN)}');`, expectError: 'sa_payroll_day_flags_one_open' },
  ],
}
