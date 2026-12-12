// replay-ok: assertions run only against a disposable fixture; this does not generate migrations.
import fs from 'node:fs'
const payload = fs.readFileSync('supabase/migrations/20260916123000_revoke_application_anon_execute.sql','utf8')
const fixture = `
CREATE TYPE public.dtr_entries AS (id uuid);
CREATE TABLE public.website_inquiries (id int);
CREATE TABLE public.audit_fixture (id int);
ALTER TABLE public.audit_fixture ENABLE ROW LEVEL SECURITY;
GRANT INSERT ON public.website_inquiries TO authenticated,service_role;
CREATE FUNCTION public.employee_canonical_full_name(text,text,text,text) RETURNS text LANGUAGE sql AS 'SELECT concat_ws('' '',$1,$2,$3,$4)';
GRANT EXECUTE ON FUNCTION public.employee_canonical_full_name(text,text,text,text) TO anon,authenticated,service_role;
CREATE FUNCTION public.fixture_nested() RETURNS text LANGUAGE sql SECURITY INVOKER AS 'SELECT public.employee_canonical_full_name(''safe'',''nested'',NULL,NULL)';
GRANT EXECUTE ON FUNCTION public.fixture_nested() TO authenticated,service_role;
CREATE FUNCTION public.employee_default_position_and_employment_type() RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path=public AS 'BEGIN INSERT INTO public.audit_fixture VALUES (NEW.id); RETURN NEW; END';
GRANT EXECUTE ON FUNCTION public.employee_default_position_and_employment_type() TO service_role;
CREATE TRIGGER fixture_notify AFTER INSERT ON public.website_inquiries FOR EACH ROW EXECUTE FUNCTION public.employee_default_position_and_employment_type();
`;
const check = `
SET ROLE authenticated;
DO $check$ BEGIN IF public.fixture_nested() <> 'safe nested' THEN RAISE EXCEPTION 'nested invoker broke'; END IF; END $check$;
INSERT INTO public.website_inquiries VALUES (1);
RESET ROLE;
SET ROLE service_role;
SELECT public.fixture_nested();
INSERT INTO public.website_inquiries VALUES (2);
RESET ROLE;
DO $check$
BEGIN
  IF (SELECT count(*) FROM public.audit_fixture)<>2 THEN RAISE EXCEPTION 'existing trigger stopped firing'; END IF;
  IF has_function_privilege('authenticated','public.employee_default_position_and_employment_type()','EXECUTE') THEN RAISE EXCEPTION 'fixture did not exercise lost trigger EXECUTE'; END IF;
END $check$;
`;
export default { fixture, payload, check, arms: [
  { name: 'public-and-anon-close-with-invoker-and-trigger-positive-controls', expect: 'pass' },
  { name: 'idempotent-repeat', payload: payload+'\n'+payload, expect:'pass' },
  { name: 'anon-cannot-call-helper', check:`SET ROLE anon; SELECT public.employee_canonical_full_name('a','b',NULL,NULL);`, expectError:'permission denied for function employee_canonical_full_name' },
  { name: 'detects-public-inherited-exposure', payload:payload.replace('FROM PUBLIC, anon','FROM anon'), expectError:'still permits anon EXECUTE' },
  { name: 'detects-authenticated-invoker-regression', setup:'REVOKE EXECUTE ON FUNCTION public.employee_canonical_full_name(text,text,text,text) FROM authenticated;', expectError:'lacks authenticated EXECUTE needed by invoker callers' },
  { name: 'detects-service-role-regression', setup:'REVOKE EXECUTE ON FUNCTION public.employee_canonical_full_name(text,text,text,text) FROM service_role;', expectError:'lost service_role EXECUTE' },
] }
