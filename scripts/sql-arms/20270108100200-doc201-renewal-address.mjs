// replay-ok: assertions run only against a disposable fixture with synthetic rows; this does not generate migrations.
//
// 20270108100200_doc201_renewal_address: the closed side table doc201_renewal_address and its three service-role-only functions. pgTAP
// (supabase/tests/doc201_renewal_address.test.sql) proves the behaviour on the full catalog; this spec proves the migration's own postcondition
// (its DO $verify$ block) from TWO starting ACL states and that each control still FAILS when its rule is broken:
//   * from zero  : objects created by this migration's owner reach service_role only (the repo's born-closed default);
//   * prod ACL   : the default privileges hand every new table / function to anon, authenticated and PUBLIC (what a platform-created
//                  object can look like), so ONLY the migration's own REVOKEs close them.
// THE WORLD: stubs with just the columns the functions read / write (employees address, the submissions row the filing function inserts,
// the events table, the option list + aliases) and the shared cleaner _option_clean_text, copied from 20261006160000.
import fs from 'node:fs'

const payload = fs.readFileSync('supabase/migrations/20270108100200_doc201_renewal_address.sql', 'utf8')

const fixture = `
-- Supabase's service_role bypasses RLS; the throwaway server's role does not unless told to.
ALTER ROLE service_role BYPASSRLS;
CREATE SCHEMA IF NOT EXISTS auth;
CREATE TABLE auth.users (id uuid PRIMARY KEY);
CREATE TABLE public.employees (id uuid PRIMARY KEY, street text, barangay text, city text, province text, latitude double precision, longitude double precision, geocode_precision text, geocoded_at timestamptz);
CREATE TABLE public.doc201_renewal_submissions (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  employee_id uuid NOT NULL REFERENCES public.employees(id),
  document_type_id uuid NOT NULL,
  detachment_id uuid,
  status text NOT NULL DEFAULT 'pending' CHECK (status IN ('pending','approved','rejected','withdrawn','confirmed_by_import')),
  old_expiry date, proposed_expiry date NOT NULL, issue_date date, document_number text,
  file_path text NOT NULL, file_name text, file_size int, mime_type text,
  submitted_by uuid NOT NULL REFERENCES auth.users(id),
  submitted_at timestamptz NOT NULL DEFAULT now(), decided_by uuid, decided_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(), updated_at timestamptz NOT NULL DEFAULT now(),
  hard_copy_promise_id uuid, hard_copy_promised_by date, hard_copy_promise_made_at timestamptz, hard_copy_promise_kind text,
  hard_copy_collected_on date, hard_copy_promiser_role text, hard_copy_promiser_employee_id uuid, hard_copy_promiser_user_id uuid,
  hard_copy_promise_recorded_by uuid
);
CREATE TABLE public.employee_document_events (id uuid PRIMARY KEY DEFAULT gen_random_uuid(), submission_id uuid);
CREATE TABLE public.option_list_values (id uuid PRIMARY KEY DEFAULT gen_random_uuid(), list_key text NOT NULL, label text NOT NULL);
CREATE TABLE public.option_list_aliases (list_key text NOT NULL, alias_norm text NOT NULL, option_id uuid, PRIMARY KEY (list_key, alias_norm));
CREATE FUNCTION public._option_clean_text(p text) RETURNS text LANGUAGE sql IMMUTABLE
  AS $$ SELECT btrim(regexp_replace(p, E'[\\\\t\\\\n\\\\v\\\\f\\\\r \\\\u00a0\\\\u1680\\\\u2000-\\\\u200a\\\\u2028\\\\u2029\\\\u202f\\\\u205f\\\\u3000\\\\ufeff]+', ' ', 'g')) $$;
REVOKE ALL ON FUNCTION public._option_clean_text(text) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public._option_clean_text(text) TO service_role;
GRANT USAGE ON SCHEMA auth TO service_role;
GRANT SELECT ON auth.users TO service_role;
GRANT SELECT, INSERT, UPDATE, DELETE ON public.employees, public.doc201_renewal_submissions, public.employee_document_events,
  public.option_list_values, public.option_list_aliases TO service_role;
INSERT INTO auth.users VALUES ('00000000-0000-4000-b000-000000000001');
INSERT INTO public.employees VALUES ('00000000-0000-4000-9000-000000000001', 'pgtap 1 Old St', 'Old Brgy', 'Old City', 'Old Prov');
INSERT INTO public.option_list_values (list_key, label) VALUES ('city', 'Listed City');
`

// The prod-like starting state: every object born in public is open to the session roles and PUBLIC until a migration closes it.
const openDefaults = `
ALTER DEFAULT PRIVILEGES IN SCHEMA public GRANT ALL ON TABLES TO anon, authenticated, service_role, PUBLIC;
ALTER DEFAULT PRIVILEGES IN SCHEMA public GRANT EXECUTE ON FUNCTIONS TO anon, authenticated, service_role, PUBLIC;
`

const SUB = '00000000-0000-4000-a000-000000000001'
const EMP = '00000000-0000-4000-9000-000000000001'
const USR = '00000000-0000-4000-b000-000000000001'

// Behaviour through the migration's own SQL on the stub world: file (real payload shape), make decidable, decide with the compare-and-swap,
// then every session role is refused.
const check = `
SET ROLE service_role;
DO $c$
DECLARE r jsonb;
BEGIN
  r := public.doc201_file_renewal_with_address(
    jsonb_build_object('id', '${SUB}', 'employee_id', '${EMP}', 'document_type_id', gen_random_uuid(), 'detachment_id', null, 'old_expiry', null,
      'proposed_expiry', '2031-01-01', 'issue_date', null, 'document_number', null, 'file_path', 'renewals/pgtap-arms-1', 'file_name', 's.pdf',
      'file_size', 10, 'mime_type', 'application/pdf', 'submitted_by', '${USR}'),
    jsonb_build_object('address_check', 'different', 'proposed_street', ' 1  New Ave ', 'proposed_barangay', null, 'proposed_city', 'listed city',
      'proposed_province', null, 'address_on_file_hash', repeat('a', 64)));
  IF r ->> 'status' IS DISTINCT FROM 'ok' THEN RAISE EXCEPTION 'filing failed: %', r; END IF;
  IF (SELECT status FROM public.doc201_renewal_submissions WHERE id = '${SUB}') IS DISTINCT FROM 'pending' THEN RAISE EXCEPTION 'status default lost'; END IF;
  IF (SELECT count(*) FROM public.doc201_renewal_address_waiting()) <> 0 THEN RAISE EXCEPTION 'a pending proposal is listed as waiting'; END IF;
  UPDATE public.doc201_renewal_submissions SET status = 'confirmed_by_import' WHERE id = '${SUB}';
  IF (SELECT count(*) FROM public.doc201_renewal_address_waiting()) <> 1 THEN RAISE EXCEPTION 'an import-confirmed proposal is not waiting'; END IF;
  r := public.doc201_renewal_decide_address('${SUB}', '${USR}', 'applied', ' 1  New Ave ', null, 'listed city', null, 'WRONG', 'Old Brgy', 'Old City', 'Old Prov');
  IF r ->> 'status' IS DISTINCT FROM 'changed' THEN RAISE EXCEPTION 'stale compare-and-swap was not refused: %', r; END IF;
  r := public.doc201_renewal_decide_address('${SUB}', '${USR}', 'applied', ' 1  New Ave ', null, 'listed city', null, 'pgtap 1 Old St', 'Old Brgy', 'Old City', 'Old Prov');
  IF r ->> 'status' IS DISTINCT FROM 'applied' THEN RAISE EXCEPTION 'apply failed: %', r; END IF;
  -- the function writes the listed spelling of the city itself (the stub has no canonicalising trigger); the blank lines are NULL
  IF (SELECT concat_ws('|', street, barangay, city, province) FROM public.employees WHERE id = '${EMP}') IS DISTINCT FROM '1 New Ave|Listed City' THEN
    RAISE EXCEPTION 'employee not written as expected';
  END IF;
  r := public.doc201_renewal_decide_address('${SUB}', '${USR}', 'applied', 'x', null, 'listed city', null, null, null, null, null);
  IF r ->> 'status' IS DISTINCT FROM 'already_decided' THEN RAISE EXCEPTION 'second call not idempotent: %', r; END IF;
END $c$;
RESET ROLE;
DO $c$
DECLARE role_name text;
BEGIN
  FOREACH role_name IN ARRAY ARRAY['anon', 'authenticated'] LOOP
    EXECUTE format('SET ROLE %I', role_name);
    BEGIN
      PERFORM 1 FROM public.doc201_renewal_address;
      RAISE EXCEPTION '% read the address table', role_name;
    EXCEPTION WHEN insufficient_privilege THEN NULL;
    END;
    BEGIN
      PERFORM public.doc201_renewal_address_waiting();
      RAISE EXCEPTION '% called the waiting list', role_name;
    EXCEPTION WHEN insufficient_privilege THEN NULL;
    END;
    RESET ROLE;
  END LOOP;
END $c$;
`

const cut = (s, from) => {
  if (!s.includes(from)) throw new Error(`spec stale: migration no longer contains ${from}`)
  return s.replace(from, () => '')
}
const TABLE_REVOKE = 'REVOKE ALL ON TABLE public.doc201_renewal_address FROM PUBLIC, anon, authenticated;'
const FILE_REVOKE = 'REVOKE ALL ON FUNCTION public.doc201_file_renewal_with_address(jsonb, jsonb) FROM PUBLIC, anon, authenticated;'
const SVC_GRANT = 'GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE public.doc201_renewal_address TO service_role;'
const RLS_ON = 'ALTER TABLE public.doc201_renewal_address ENABLE ROW LEVEL SECURITY;'
const VERIFY_MARK = '-- 6. Postcondition'

export default {
  fixture,
  payload,
  check,
  arms: [
    { name: 'from zero: closed, and the filing / deciding functions work on the minimal world', expect: 'pass' },
    { name: 'prod ACL state: new objects born open to anon / authenticated / PUBLIC are closed by the migration alone', setup: openDefaults, expect: 'pass' },
    { name: 'idempotent: the file applies twice', payload: payload + '\n' + payload, expect: 'pass' },
    { name: 'idempotent on the prod ACL state', setup: openDefaults, payload: payload + '\n' + payload, expect: 'pass' },
    { name: 'CONTROL a surviving session table grant fails the postcondition', setup: openDefaults, payload: cut(payload, TABLE_REVOKE), expectError: 'a table privilege is granted to a role other than the owner and service_role' },
    { name: 'CONTROL a function left executable by the session roles fails', setup: openDefaults, payload: cut(payload, FILE_REVOKE), expectError: 'is executable by a session role' },
    { name: 'CONTROL a PARTIAL service_role table grant (three of four) fails', payload: payload.replace(SVC_GRANT, () => 'GRANT SELECT, INSERT, UPDATE ON TABLE public.doc201_renewal_address TO service_role;'), expectError: 'service_role lost its table privileges (DELETE)' },
    { name: 'CONTROL a lost service_role table grant fails', payload: cut(payload, SVC_GRANT), expectError: 'service_role lost its table privileges' },
    { name: 'CONTROL a policy on the table fails', payload: payload.replace(RLS_ON, () => `${RLS_ON}\nCREATE POLICY pgtap_open ON public.doc201_renewal_address FOR SELECT TO authenticated USING (true);`), expectError: 'a policy exists' },
    { name: 'CONTROL row level security off fails', payload: cut(payload, RLS_ON), expectError: 'row level security is off' },
    { name: 'CONTROL the table in a publication fails', payload: payload.replace(VERIFY_MARK, () => `CREATE PUBLICATION pgtap_arms_pub FOR TABLE public.doc201_renewal_address;\n${VERIFY_MARK}`), expectError: 'the table is in a publication' },
    { name: 'CONTROL service_role without EXECUTE on the shared cleaner fails', setup: 'REVOKE EXECUTE ON FUNCTION public._option_clean_text(text) FROM service_role;', expectError: 'service_role cannot execute public._option_clean_text(text)' },
  ],
}
