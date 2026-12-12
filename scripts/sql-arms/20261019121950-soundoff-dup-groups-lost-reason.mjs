// replay-ok: assertions run only against a disposable fixture with synthetic rows; this does not generate migrations.
//
// 20261019121950_soundoff_dup_groups_lost_reason: soundoff_duplicate_groups() reports photo_lost_reason on both branches, and the
// sa branch carries the real photo_lost_at marker (20261019121900 added the column to sa_soundoffs) instead of a literal null.
// FIXTURE = the pre-migration world: stub tables with only the columns the function reads, the PREVIOUS function (20261009113000
// verbatim) and two synthetic duplicate groups (one guard, one SA) whose first copy is photo-lost.
import fs from 'node:fs'

const PREV = fs.readFileSync('supabase/migrations/20261009113000_soundoff_photo_lost_at.sql', 'utf8')
const payload = fs.readFileSync('supabase/migrations/20261019121950_soundoff_dup_groups_lost_reason.sql', 'utf8')
const previousFn = PREV.slice(PREV.indexOf('create or replace function public.soundoff_duplicate_groups'))
if (!previousFn.includes('grant execute')) throw new Error('could not slice the previous function from 20261009113000')

const fail = (cond, msg) => `DO $t$ BEGIN IF (${cond}) IS NOT TRUE THEN RAISE EXCEPTION '${msg}'; END IF; END $t$;`

const fixture = `
CREATE TABLE public.employees (id uuid PRIMARY KEY, full_name text);
CREATE TABLE public.detachments (id uuid PRIMARY KEY, name text);
CREATE TABLE public.guard_soundoffs (
  id uuid PRIMARY KEY, guard_id uuid, type text, shift text, detachment_id uuid, submitted_at timestamptz, deleted_at timestamptz,
  last_edited_by uuid, photo_url text, photo_lost_at timestamptz, photo_lost_reason text, latitude double precision, longitude double precision);
CREATE TABLE public.sa_soundoffs (
  id uuid PRIMARY KEY, sa_id uuid, type text, shift text, submitted_at timestamptz, deleted_at timestamptz,
  last_edited_by uuid, photo_url text, photo_lost_at timestamptz, photo_lost_reason text, latitude double precision, longitude double precision);
${previousFn}
INSERT INTO public.employees VALUES ('00000000-0000-0000-0000-0000000000a1', 'Synthetic Guard'), ('00000000-0000-0000-0000-0000000000b1', 'Synthetic SA');
INSERT INTO public.detachments VALUES ('00000000-0000-0000-0000-0000000000d1', 'Synthetic Det');
INSERT INTO public.guard_soundoffs (id, guard_id, type, shift, detachment_id, submitted_at, photo_url, photo_lost_at, photo_lost_reason) VALUES
  ('00000000-0000-0000-0000-000000000011', '00000000-0000-0000-0000-0000000000a1', 'clock_in', 'ds', '00000000-0000-0000-0000-0000000000d1', '2026-10-01 08:00+08', 'photos/g1.jpg', now(), 'retired_before_save'),
  ('00000000-0000-0000-0000-000000000012', '00000000-0000-0000-0000-0000000000a1', 'clock_in', 'ds', '00000000-0000-0000-0000-0000000000d1', '2026-10-01 08:01+08', 'photos/g2.jpg', NULL, NULL);
INSERT INTO public.sa_soundoffs (id, sa_id, type, shift, submitted_at, photo_url, photo_lost_at, photo_lost_reason) VALUES
  ('00000000-0000-0000-0000-000000000021', '00000000-0000-0000-0000-0000000000b1', 'clock_in', 'ds', '2026-10-01 08:00+08', 'photos/s1.jpg', now(), 'retired_before_save'),
  ('00000000-0000-0000-0000-000000000022', '00000000-0000-0000-0000-0000000000b1', 'clock_in', 'ds', '2026-10-01 08:01+08', 'photos/s2.jpg', NULL, NULL);
`

const copy = (source, id) =>
  `(SELECT c FROM public.soundoff_duplicate_groups() g, jsonb_array_elements(g.soundoffs) c WHERE g.source = '${source}' AND c->>'id' = '${id}')`

const check = `
${fail(`(SELECT count(*) FROM public.soundoff_duplicate_groups()) = 2`, 'expected exactly the two synthetic duplicate groups')}
${fail(`${copy('guard', '00000000-0000-0000-0000-000000000011')}->>'photo_lost_reason' = 'retired_before_save'`, 'guard copy lost photo_lost_reason')}
${fail(`${copy('sa', '00000000-0000-0000-0000-000000000021')}->>'photo_lost_reason' = 'retired_before_save'`, 'sa copy lost photo_lost_reason')}
${fail(`${copy('sa', '00000000-0000-0000-0000-000000000021')}->>'photo_lost_at' IS NOT NULL`, 'sa copy photo_lost_at is not carried')}
${fail(`${copy('sa', '00000000-0000-0000-0000-000000000022')}->'photo_lost_reason' = 'null'::jsonb`, 'an intact copy must report a null reason')}
${fail(`(SELECT NOT prosecdef AND provolatile = 's' AND proconfig::text LIKE '%search_path=public, pg_temp%' FROM pg_proc WHERE oid = 'public.soundoff_duplicate_groups(integer)'::regprocedure)`, 'function attributes changed (invoker, stable, search_path)')}
${fail(`NOT has_function_privilege('anon', 'public.soundoff_duplicate_groups(integer)', 'EXECUTE') AND NOT has_function_privilege('authenticated', 'public.soundoff_duplicate_groups(integer)', 'EXECUTE') AND has_function_privilege('service_role', 'public.soundoff_duplicate_groups(integer)', 'EXECUTE')`, 'grants changed')}
${fail(`${copy('guard', '00000000-0000-0000-0000-000000000011')}->>'photo_lost_at' IS NOT NULL`, '#2193 item 12: guard copy photo_lost_at is not carried')}
`

const mutate = (src, from, to, label) => {
  const parts = src.split(from)
  if (parts.length < 2) throw new Error(`control ${label}: text not found: ${from.slice(0, 60)}`)
  return parts.join(to)
}
// replace only the n-th (1-based) occurrence of `from`; throws when there are fewer than n
const mutateNth = (src, from, to, n, label) => {
  let at = -1
  for (let k = 0; k < n; k++) {
    at = src.indexOf(from, at + 1)
    if (at < 0) throw new Error(`control ${label}: occurrence ${n} of "${from.slice(0, 60)}" not found`)
  }
  return src.slice(0, at) + to + src.slice(at + from.length)
}
const REASON = "'photo_lost_reason', r.photo_lost_reason,\n                      "

// ---- #2193 item 15 (was N): the verbatim-restated grouping rules get fixture rows and assertions of their own ----------------
// Own arm setup (the shared fixture and its "exactly two groups" check stay as they were). Groups, with the seed pairs 11/12 (guard, gap 60)
// and 21/22 (sa, gap 60): day_off 31/32 at two detachments, gap 30 -> ONE group (the detachment is folded for day_off only);
// clock_in 33/34 at two detachments -> NO group; 35/36 gap 600 -> a group the gap filter can drop; 37/38 and 41/42 where the second copy
// is soft-deleted -> NO group (guard and sa branch each).
const u = (n) => `00000000-0000-0000-0000-${String(n).padStart(12, '0')}`
const D2 = '00000000-0000-0000-0000-0000000000d2'
const G = '00000000-0000-0000-0000-0000000000a1'
const grpSetup = `
INSERT INTO public.detachments VALUES ('${D2}', 'Synthetic Det 2');
INSERT INTO public.guard_soundoffs (id, guard_id, type, shift, detachment_id, submitted_at, deleted_at) VALUES
  ('${u(31)}', '${G}', 'day_off',  'ds', '00000000-0000-0000-0000-0000000000d1', '2026-10-03 08:00:00+08', NULL),
  ('${u(32)}', '${G}', 'day_off',  'ds', '${D2}',                                '2026-10-03 08:00:30+08', NULL),
  ('${u(33)}', '${G}', 'clock_in', 'ds', '00000000-0000-0000-0000-0000000000d1', '2026-10-04 08:00:00+08', NULL),
  ('${u(34)}', '${G}', 'clock_in', 'ds', '${D2}',                                '2026-10-04 08:01:00+08', NULL),
  ('${u(35)}', '${G}', 'clock_in', 'ns', '00000000-0000-0000-0000-0000000000d1', '2026-10-05 08:00:00+08', NULL),
  ('${u(36)}', '${G}', 'clock_in', 'ns', '00000000-0000-0000-0000-0000000000d1', '2026-10-05 08:10:00+08', NULL),
  ('${u(37)}', '${G}', 'clock_in', 'ds', '00000000-0000-0000-0000-0000000000d1', '2026-10-06 08:00:00+08', NULL),
  ('${u(38)}', '${G}', 'clock_in', 'ds', '00000000-0000-0000-0000-0000000000d1', '2026-10-06 08:00:20+08', now());
INSERT INTO public.sa_soundoffs (id, sa_id, type, shift, submitted_at, deleted_at) VALUES
  ('${u(41)}', '00000000-0000-0000-0000-0000000000b1', 'clock_in', 'ds', '2026-10-06 08:00:00+08', NULL),
  ('${u(42)}', '00000000-0000-0000-0000-0000000000b1', 'clock_in', 'ds', '2026-10-06 08:00:20+08', now());
`
const inAGroup = (id, max = '') => `EXISTS (SELECT 1 FROM public.soundoff_duplicate_groups(${max}) g, jsonb_array_elements(g.soundoffs) c WHERE c->>'id' = '${id}')`
const groupIds = (max) => `(SELECT array_agg(group_id ORDER BY ord) FROM public.soundoff_duplicate_groups(${max}) WITH ORDINALITY AS t(group_id, source, person_id, person_name, detachment_name, gap_seconds, soundoffs, ord))`
const grpCheck = `
${fail(`NOT ${inAGroup(u(38))} AND NOT ${inAGroup(u(37))}`, '#2193 item 15: a soft-deleted guard copy still forms a duplicate group')}
${fail(`NOT ${inAGroup(u(42))} AND NOT ${inAGroup(u(41))}`, '#2193 item 15: a soft-deleted sa copy still forms a duplicate group')}
${fail(`(SELECT count(*) = 1 FROM public.soundoff_duplicate_groups() g WHERE g.soundoffs @> jsonb_build_array(jsonb_build_object('id', '${u(31)}')) AND g.soundoffs @> jsonb_build_array(jsonb_build_object('id', '${u(32)}')))`, '#2193 item 15: day_off copies at two detachments are not one group')}
${fail(`NOT ${inAGroup(u(33))} AND NOT ${inAGroup(u(34))}`, '#2193 item 15: non-day_off copies at two detachments formed a group')}
${fail(`(SELECT array_agg(group_id ORDER BY group_id) FROM public.soundoff_duplicate_groups(100)) = ARRAY['${u(11)}', '${u(21)}', '${u(31)}']::uuid[]`, '#2193 item 15: p_max_gap_seconds does not drop the groups with a bigger gap')}
${fail(`${groupIds('NULL')} = ARRAY['${u(31)}', '${u(11)}', '${u(21)}', '${u(35)}']::uuid[]`, '#2193 item 15: groups are not ordered by gap then first id')}
`
const GROUP_BY_DETACHMENT = "case when s.type = 'day_off' then null else s.detachment_id end"
const ORDER_BY = 'order by g.gap_seconds, g.ids[1]'
const GAP_FILTER = 'where p_max_gap_seconds is null or g.gap_seconds < p_max_gap_seconds'

export default {
  fixture,
  payload,
  check,
  arms: [
    { name: 'prod-shaped-world', expect: 'pass' },
    { name: 'idempotent-repeat', payload: payload + '\n' + payload, expect: 'pass' },
    // FIDELITY: no payload -> the old function must show the gap.
    { name: 'pre-fix-no-reason', payload: '', expectError: 'guard copy lost photo_lost_reason' },
    { name: 'control-reason-removed-from-both-branches', payload: mutate(payload, REASON, '', 'reason'), expectError: 'guard copy lost photo_lost_reason' },
    {
      name: 'control-sa-marker-back-to-null',
      payload: mutate(payload, "'detachment_id', null, 'photo_url', r.photo_url, 'photo_lost_at', r.photo_lost_at,", "'detachment_id', null, 'photo_url', r.photo_url, 'photo_lost_at', null,", 'sa-null'),
      expectError: 'sa copy photo_lost_at is not carried',
    },
    { name: 'control-grants-opened', inject: 'GRANT EXECUTE ON FUNCTION public.soundoff_duplicate_groups(integer) TO authenticated;', expectError: 'grants changed' },

    // ---- #2193 controls (tests only; the migration is unchanged) -------------------------------------------------------
    // item 11: photo_lost_reason on ONE branch only (the existing control strips both)
    {
      name: 'control-item11-reason-removed-from-guard-branch',
      payload: mutateNth(payload, REASON, '', 1, 'item11-guard'),
      expectError: 'guard copy lost photo_lost_reason',
    },
    {
      name: 'control-item11-reason-removed-from-sa-branch',
      payload: mutateNth(payload, REASON, '', 2, 'item11-sa'),
      expectError: 'sa copy lost photo_lost_reason',
    },
    // item 12: the guard branch's photo_lost_at set to null (new assertion at the end of the shared check)
    {
      name: 'control-item12-guard-marker-null',
      payload: mutate(payload, "'detachment_id', r.detachment_id, 'photo_url', r.photo_url, 'photo_lost_at', r.photo_lost_at,", "'detachment_id', r.detachment_id, 'photo_url', r.photo_url, 'photo_lost_at', null,", 'item12-guard-null'),
      expectError: '#2193 item 12: guard copy photo_lost_at is not carried',
    },
    // item 13: SECURITY INVOKER / STABLE / pinned search_path (a SECURITY DEFINER copy would show every sound-off to a session caller)
    {
      name: 'control-item13-security-definer',
      payload: mutate(payload, '\nsecurity invoker\n', '\nsecurity definer\n', 'item13-definer'),
      expectError: 'function attributes changed (invoker, stable, search_path)',
    },
    {
      name: 'control-item13-volatile',
      payload: mutate(payload, '\nstable\n', '\nvolatile\n', 'item13-volatile'),
      expectError: 'function attributes changed (invoker, stable, search_path)',
    },
    {
      name: 'control-item13-search-path-unpinned',
      payload: mutate(payload, 'set search_path = public, pg_temp', 'set statement_timeout = 0', 'item13-search-path'),
      expectError: 'function attributes changed (invoker, stable, search_path)',
    },
    // item 14: anon / PUBLIC reopened, service_role closed (inject: the migration's own revoke/grant would repair a setup-time change)
    { name: 'control-item14-opened-to-anon', inject: 'GRANT EXECUTE ON FUNCTION public.soundoff_duplicate_groups(integer) TO anon;', expectError: 'grants changed' },
    { name: 'control-item14-opened-to-public', inject: 'GRANT EXECUTE ON FUNCTION public.soundoff_duplicate_groups(integer) TO PUBLIC;', expectError: 'grants changed' },
    { name: 'control-item14-closed-to-service-role', inject: 'REVOKE EXECUTE ON FUNCTION public.soundoff_duplicate_groups(integer) FROM service_role;', expectError: 'grants changed' },
    // item 15 (was N): p_max_gap_seconds filter, deleted_at exclusion (each branch), day_off detachment folding, group ordering
    { name: 'item15-grouping-rules', setup: grpSetup, check: grpCheck, expect: 'pass' },
    {
      name: 'control-item15-gap-filter-dropped',
      setup: grpSetup,
      payload: mutate(payload, GAP_FILTER, 'where true', 'item15-gap'),
      check: grpCheck,
      expectError: '#2193 item 15: p_max_gap_seconds does not drop',
    },
    {
      name: 'control-item15-guard-deleted-filter-dropped',
      setup: grpSetup,
      payload: mutateNth(payload, 'where s.deleted_at is null', 'where true', 1, 'item15-guard-deleted'),
      check: grpCheck,
      expectError: '#2193 item 15: a soft-deleted guard copy still forms a duplicate group',
    },
    {
      name: 'control-item15-sa-deleted-filter-dropped',
      setup: grpSetup,
      payload: mutateNth(payload, 'where s.deleted_at is null', 'where true', 2, 'item15-sa-deleted'),
      check: grpCheck,
      expectError: '#2193 item 15: a soft-deleted sa copy still forms a duplicate group',
    },
    {
      name: 'control-item15-day-off-not-folded',
      setup: grpSetup,
      payload: mutate(payload, GROUP_BY_DETACHMENT, 's.detachment_id', 'item15-no-fold'),
      check: grpCheck,
      expectError: '#2193 item 15: day_off copies at two detachments are not one group',
    },
    {
      name: 'control-item15-every-type-folded',
      setup: grpSetup,
      payload: mutate(payload, GROUP_BY_DETACHMENT, 'null::uuid', 'item15-fold-all'),
      check: grpCheck,
      expectError: '#2193 item 15: non-day_off copies at two detachments formed a group',
    },
    {
      name: 'control-item15-order-by-gap-descending',
      setup: grpSetup,
      payload: mutate(payload, ORDER_BY, 'order by g.gap_seconds desc, g.ids[1]', 'item15-order-gap'),
      check: grpCheck,
      expectError: '#2193 item 15: groups are not ordered by gap then first id',
    },
    {
      name: 'control-item15-order-tiebreak-reversed',
      setup: grpSetup,
      payload: mutate(payload, ORDER_BY, 'order by g.gap_seconds, g.ids[1] desc', 'item15-order-tie'),
      check: grpCheck,
      expectError: '#2193 item 15: groups are not ordered by gap then first id',
    },
  ],
}
