// replay-ok: assertions run only against a disposable fixture; this does not generate migrations.
//
// Proof for 20261014100000_revoke_merge_detachment_execute.sql.
//
// The migration's postconditions run INSIDE the payload, so an `inject` (which runs
// AFTER the payload) can never trip them. A control therefore sabotages either the
// world the payload runs against (`setup`, for things the migration does not touch,
// such as prosecdef) or the payload text itself (`mutate`, for the REVOKE/GRANT lines
// the migration would otherwise repair). `mutate` throws if its anchor is gone, so a
// reworded migration reds here instead of the control going silently toothless.
import fs from 'node:fs'

const payload = fs.readFileSync('supabase/migrations/20261014100000_revoke_merge_detachment_execute.sql', 'utf8')

const REVOKE = 'REVOKE EXECUTE ON FUNCTION public.merge_detachment(uuid,uuid) FROM PUBLIC, anon, authenticated;'
const GRANT = 'GRANT EXECUTE ON FUNCTION public.merge_detachment(uuid,uuid) TO service_role;'

function mutate(from, to) {
  if (!payload.includes(from)) throw new Error(`mutate anchor not found in migration: ${from}`)
  return payload.replace(from, () => to)
}

// Production state (checked 2026-10-09): PUBLIC default EXECUTE still present, plus
// explicit grants to anon, authenticated and service_role. Stand-in for the real
// function: same signature, SECURITY INVOKER, deletes the source row.
const fixture = `
CREATE TABLE public.detachments (id uuid PRIMARY KEY);
GRANT SELECT, DELETE ON public.detachments TO authenticated, service_role;
INSERT INTO public.detachments VALUES
  ('00000000-0000-0000-0000-0000000000a1'),
  ('00000000-0000-0000-0000-0000000000b2');
CREATE FUNCTION public.merge_detachment(src uuid, dst uuid) RETURNS void
LANGUAGE plpgsql SECURITY INVOKER AS $fn$
BEGIN
  IF src = dst THEN RAISE EXCEPTION 'cannot merge a detachment into itself'; END IF;
  DELETE FROM public.detachments WHERE id = src;
END
$fn$;
GRANT EXECUTE ON FUNCTION public.merge_detachment(uuid,uuid) TO anon, authenticated, service_role;
`

// Positive control: service_role still merges (src row is deleted, dst survives);
// every session role other than service_role is closed.
const check = `
DO $check$
BEGIN
  IF has_function_privilege('anon', 'public.merge_detachment(uuid,uuid)', 'EXECUTE') THEN
    RAISE EXCEPTION 'check: anon can still execute';
  END IF;
  IF has_function_privilege('authenticated', 'public.merge_detachment(uuid,uuid)', 'EXECUTE') THEN
    RAISE EXCEPTION 'check: authenticated can still execute';
  END IF;
END
$check$;
SET ROLE service_role;
SELECT public.merge_detachment('00000000-0000-0000-0000-0000000000a1', '00000000-0000-0000-0000-0000000000b2');
RESET ROLE;
DO $check$
BEGIN
  IF EXISTS (SELECT 1 FROM public.detachments WHERE id = '00000000-0000-0000-0000-0000000000a1') THEN
    RAISE EXCEPTION 'check: service_role call did not delete the source row';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM public.detachments WHERE id = '00000000-0000-0000-0000-0000000000b2') THEN
    RAISE EXCEPTION 'check: destination row vanished';
  END IF;
END
$check$;
`

const call = `SELECT public.merge_detachment(gen_random_uuid(), gen_random_uuid());`

export default {
  fixture,
  payload,
  check,
  arms: [
    { name: 'prod-acl-state-closes-session-roles-service-role-still-merges', expect: 'pass' },
    {
      name: 'from-zero-state-public-and-anon-already-revoked',
      setup: 'REVOKE EXECUTE ON FUNCTION public.merge_detachment(uuid,uuid) FROM PUBLIC, anon;',
      expect: 'pass',
    },
    {
      name: 'function-absent-skips',
      setup: 'DROP FUNCTION public.merge_detachment(uuid,uuid);',
      check: `DO $c$ BEGIN IF to_regprocedure('public.merge_detachment(uuid,uuid)') IS NOT NULL THEN RAISE EXCEPTION 'function should be absent'; END IF; END $c$;`,
      expect: 'pass',
    },
    { name: 'idempotent-repeat', payload: payload + '\n' + payload, expect: 'pass' },
    {
      name: 'authenticated-cannot-call',
      check: `SET ROLE authenticated;\n${call}`,
      expectError: 'permission denied for function merge_detachment',
    },
    {
      name: 'anon-cannot-call',
      check: `SET ROLE anon;\n${call}`,
      expectError: 'permission denied for function merge_detachment',
    },
    {
      name: 'control-authenticated-left-granted',
      payload: mutate(REVOKE, 'REVOKE EXECUTE ON FUNCTION public.merge_detachment(uuid,uuid) FROM PUBLIC, anon;'),
      expectError: 'authenticated still holds EXECUTE on merge_detachment',
    },
    {
      name: 'control-public-regranted',
      payload: mutate(GRANT, `${GRANT}\nGRANT EXECUTE ON FUNCTION public.merge_detachment(uuid,uuid) TO PUBLIC;`),
      expectError: 'PUBLIC still holds EXECUTE on merge_detachment',
    },
    {
      name: 'control-anon-left-granted',
      payload: mutate(REVOKE, 'REVOKE EXECUTE ON FUNCTION public.merge_detachment(uuid,uuid) FROM PUBLIC, authenticated;'),
      expectError: 'anon still holds EXECUTE on merge_detachment',
    },
    {
      name: 'control-service-role-not-granted',
      setup: 'REVOKE EXECUTE ON FUNCTION public.merge_detachment(uuid,uuid) FROM service_role;',
      payload: mutate(GRANT, ''),
      expectError: 'service_role lost EXECUTE on merge_detachment',
    },
    {
      name: 'control-became-security-definer',
      setup: 'ALTER FUNCTION public.merge_detachment(uuid,uuid) SECURITY DEFINER;',
      expectError: 'merge_detachment unexpectedly became SECURITY DEFINER',
    },
    {
      name: 'control-accumulator-reports-a-count',
      setup: 'ALTER FUNCTION public.merge_detachment(uuid,uuid) SECURITY DEFINER;',
      payload: mutate(REVOKE, 'REVOKE EXECUTE ON FUNCTION public.merge_detachment(uuid,uuid) FROM PUBLIC, anon;'),
      expectError: '2 postcondition(s) failed',
    },
  ],
}
