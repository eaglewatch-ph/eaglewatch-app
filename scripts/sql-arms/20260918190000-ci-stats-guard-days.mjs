// Arms for 20260918190000_ci_stats_guard_days_scope.sql — the ANCHORED EDITOR.
//
// replay-ok: Disposable SQL test fixture with synthetic rows, not a migration generator.
//
// WHAT THIS PROVES, AND WHAT IT DOES NOT.
//
// This migration does not rewrite `ci_stats` from a literal; it reads the LIVE
// body out of `pg_proc`, requires two anchors to be present byte for byte,
// replaces them, and re-installs. That shape has exactly one interesting failure
// mode and `migration-replay.yml` cannot express it: replay only ever offers ONE
// starting state (from zero, anchors intact), so the REFUSAL path — "the anchor
// is not in the live body, regenerate the edit rather than forcing it" — has
// never executed anywhere. An editor whose refusal is dead code silently
// degrades into `replace()` doing nothing, and the postconditions would then be
// the only thing standing between that and a half-edited function.
//
// So the division of labour is:
//
//   * `migration-replay.yml` proves the anchors MATCH THE REAL COMPOSED BODY —
//     that is the faithfulness half, and it is why this spec does not need to.
//   * This spec proves the EDITOR behaves: it applies, it is idempotent, and it
//     refuses (with the right message) on each of the starting states replay
//     cannot build.
//   * `scripts/test_ci_stats_guard_days_scope.sql` proves the SEMANTICS on a
//     real stack with real rows — that a non-admin's guard_days stops being
//     sliceable while the count they receive is unchanged. Nothing here asserts
//     that; a synthetic world cannot.
//
// FIXTURE FAITHFULNESS. `ci_stats` is installed from its last full definition,
// `20260911170000_ci_stats_basis_contract.sql`, rather than from the 2026-09-18
// live body. The two migrations that edit it in between
// (`20260915150000_ci_stats_quality_when_filters`,
// `20260915160000_ci_stats_series_client_id`) touch NEITHER of this migration's
// two regions — neither file contains `where gs.type = 'start'` or `'go_lives'`
// — and both anchors were confirmed byte-identical on production before this
// spec was written. The anchor text is never retyped here: the perturbing arms
// below mutate the body that the real migration file itself defines, so an
// anchor that drifts fails the APPLY arm rather than quietly passing.
import fs from 'node:fs'

const live = JSON.parse(
  fs.readFileSync('docs/audits/2026-09-16-grant-drift/ci-catalog.json', 'utf8'),
)
const definition = (name) => live.functions.find((f) => f.name === name).definition + ';'

/** The full `create or replace function public.ci_stats` block, verbatim. */
function ciStatsFromBaseMigration() {
  const file = 'supabase/migrations/20260911170000_ci_stats_basis_contract.sql'
  const lines = fs.readFileSync(file, 'utf8').split('\n')
  const a = lines.findIndex((l) => l.startsWith('create or replace function public.ci_stats(p jsonb)'))
  if (a === -1) throw new Error(`ci_stats definition not found in ${file}`)
  const b = lines.findIndex((l, i) => i > a && l.startsWith('revoke execute on function public.ci_stats(jsonb)'))
  if (b === -1) throw new Error(`end of ci_stats definition not found in ${file}`)
  return lines.slice(a, b).join('\n')
}

const fixture = `
CREATE SCHEMA auth;
CREATE FUNCTION auth.uid() RETURNS uuid LANGUAGE sql STABLE AS
  $$ SELECT (nullif(current_setting('request.jwt.claims', true), '')::jsonb->>'sub')::uuid $$;
CREATE FUNCTION auth.role() RETURNS text LANGUAGE sql STABLE AS
  $$ SELECT nullif(current_setting('request.jwt.claims', true), '')::jsonb->>'role' $$;
GRANT USAGE ON SCHEMA auth TO authenticated, anon, service_role;

CREATE TABLE profiles(id uuid PRIMARY KEY, roles text[], status text, full_name text, email text);
CREATE TABLE employees(id uuid PRIMARY KEY DEFAULT gen_random_uuid(), user_id uuid,
  linked_user_ids uuid[], full_name text, employee_type text);
CREATE TABLE detachment_supervisors(employee_id uuid, detachment_id uuid, position text);
CREATE TABLE clients(id uuid PRIMARY KEY DEFAULT gen_random_uuid(), name text,
  client_email_recipients text[]);
CREATE TABLE detachments(id uuid PRIMARY KEY DEFAULT gen_random_uuid(), client_id uuid,
  area text, city text, name text, status text, start_date date, client_email_recipients text[]);
CREATE TABLE mcdo_stores(detachment_id uuid, region text, pc text);
CREATE TABLE holidays(date date, name text, client_id uuid);
CREATE TABLE ci_share_tokens(id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  critical_incident_id uuid, last_seen_at timestamptz, created_at timestamptz DEFAULT now());
CREATE TABLE guard_soundoffs(id uuid PRIMARY KEY DEFAULT gen_random_uuid(), guard_id uuid,
  submitted_by uuid, type text, detachment_id uuid, submitted_at timestamptz);
CREATE TABLE sa_critical_incidents (
 id uuid PRIMARY KEY, incident_ref text, status text, review_status text, risk_category text,
 incident_type text, criticality_rating integer, agency_rating integer, guard_rating integer,
 incident_date timestamptz DEFAULT now(), created_at timestamptz DEFAULT now()-interval '20 days',
 resolved_at timestamptz, reviewed_at timestamptz, last_emailed_at timestamptz,
 cctv_requested_at timestamptz, cctv_form_uploaded_at timestamptz, cctv_given_at timestamptz,
 cctv_requested boolean DEFAULT false, cctv_form_url text, cctv_given_to_police boolean DEFAULT false,
 photo_urls text[], video_urls text[], latitude numeric, time_spent_mins integer,
 sa_id uuid, submitted_by uuid, assigned_to uuid, resolved_by uuid, detachment_id uuid,
 last_email_recipients jsonb, deleted_at timestamptz, shared_audience text
);
GRANT SELECT ON ALL TABLES IN SCHEMA public TO authenticated;

${definition('is_active_user')}
${definition('ci_viewer_detachment_ids')}

-- The PRE-migration delivery gate: its own copy of the admin predicate, with no
-- mention of ci_caller_is_admin. The migration's "now delegates" postcondition
-- is therefore falsifiable rather than true before it runs.
create or replace function public.ci_delivery_visible()
returns boolean
language sql stable security definer set search_path = public
as $fn$
  select (auth.uid() is null and coalesce(auth.role(), '') <> 'anon')
      or exists (
           select 1 from public.profiles p
           where p.id = auth.uid()
             and p.status = 'active'
             and p.roles @> array['admin']::text[]
         )
$fn$;
create function public.ci_delivery_status(text) RETURNS text LANGUAGE sql STABLE AS $$ SELECT 'redacted'::text $$;

${definition('ci_stats_base')}

${ciStatsFromBaseMigration()}
revoke execute on function public.ci_stats(jsonb) from public, anon;
grant execute on function public.ci_stats(jsonb) to authenticated, service_role;
`

const MIG = 'supabase/migrations/20260918190000_ci_stats_guard_days_scope.sql'

/** The harness's own payloadFrom, reused here so the payload and the
 *  postcondition can ALSO be handed to an arm as ordinary text: the idempotency
 *  arm runs the payload twice, and the postcondition has to travel as `check`
 *  rather than inside the payload (see below). Same line-anchor semantics,
 *  deliberately — if the migration is re-sectioned, this throws rather than
 *  silently testing a shorter file. */
function slice(file, from, to) {
  const lines = fs.readFileSync(file, 'utf8').split('\n')
  const a = lines.findIndex((l) => l.includes(from))
  if (a === -1) throw new Error(`slice: start anchor not found: ${from}`)
  const b = lines.findIndex((l, i) => i >= a && l.includes(to))
  if (b === -1) throw new Error(`slice: end anchor not found: ${to}`)
  return lines.slice(a, b + 1).join('\n')
}

// The migration splits cleanly: everything up to and including the grants is the
// payload, and its `do $verify$` block is the postcondition. Keeping the two
// apart is what lets `inject` perturb the world the postcondition then judges —
// an inject placed after a payload that already carried its own postcondition
// would be judged by nothing at all, and all three ACL controls below would
// report a pass while proving nothing.
const payload = slice(MIG,
  'create or replace function public.ci_caller_is_admin()',
  'grant execute on function public.ci_stats(jsonb) to authenticated, service_role;')
const check = slice(MIG, 'do $verify$', '$verify$;')

// Re-install ci_stats with one byte of an anchor changed. The function stays
// valid SQL; only the anchor stops matching. The raise-when-unchanged guard
// keeps the control honest in the one way the harness cannot see for itself: a
// no-op `replace()` would leave the anchor INTACT, the migration would then
// succeed, and the arm would fail as "NO ERROR RAISED" with nothing to say that
// the perturbation, rather than the migration, was what broke.
const perturb = (find, sub) => `
do $perturb$
declare v_src text; v_new text;
begin
  select prosrc into v_src from pg_proc p join pg_namespace n on n.oid = p.pronamespace
   where n.nspname = 'public' and p.proname = 'ci_stats' and p.pronargs = 1;
  v_new := replace(v_src, ${find}, ${sub});
  if v_new = v_src then
    raise exception 'TOOTHLESS CONTROL: the perturbation target is not in the body, so nothing changed';
  end if;
  execute $head$create or replace function public.ci_stats(p jsonb)
returns jsonb
language plpgsql stable security invoker
  set search_path = public
  set plan_cache_mode = 'force_custom_plan'$head$ || ' as ' || quote_literal(v_new);
end $perturb$;`

export default {
  fixture,
  payload,
  check,
  arms: [
    { name: 'applies from the pre-migration body: both edits land, pins restated, postcondition passes',
      expect: 'pass' },

    { name: 'idempotent: a second run rewrites nothing and still passes',
      setup: payload, expect: 'pass' },

    { name: 'CONTROL the gd anchor has drifted — refuses rather than half-editing',
      setup: perturb(
        "$f$      and (v_sa     is null or ss.sa_id = v_sa)$f$",
        "$r$      and (v_sa is null or ss.sa_id = v_sa)$r$"),
      expectError: 'the gd place-filter anchor is not in the live body' },

    { name: 'CONTROL the markers anchor has drifted — refuses, and go_lives survives',
      setup: perturb(
        "$f$      'go_lives', (select coalesce($f$",
        "$r$      'go_lives',(select coalesce($r$"),
      expectError: 'the markers.go_lives anchor is not in the live body' },

    { name: 'CONTROL both anchors drift — the accumulator reports BOTH, in one refusal',
      setup: perturb(
        "$f$      and (v_sa     is null or ss.sa_id = v_sa)$f$",
        "$r$      and (v_sa is null or ss.sa_id = v_sa)$r$") + perturb(
        "$f$      'go_lives', (select coalesce($f$",
        "$r$      'go_lives',(select coalesce($r$"),
      expectError: 'ci_stats rebuild refused (2 problem(s))' },

    { name: 'CONTROL ci_stats absent — says so, rather than creating one',
      setup: 'drop function public.ci_stats(jsonb);',
      expectError: 'ci_stats does not exist' },

    { name: 'CONTROL a proconfig pin evaporates — the postcondition catches it',
      inject: 'alter function public.ci_stats(jsonb) reset plan_cache_mode;',
      expectError: 'lost a proconfig pin' },

    { name: 'CONTROL the helper stops being SECURITY DEFINER',
      inject: 'alter function public.ci_caller_is_admin() security invoker;',
      expectError: 'is not SECURITY DEFINER' },

    { name: 'CONTROL anon regains EXECUTE on the gate',
      inject: 'grant execute on function public.ci_caller_is_admin() to anon;',
      expectError: 'anon or PUBLIC holds EXECUTE' },
  ],
}
