-- 20260905140000_ci_shared_visibility.sql
--
-- Purpose: narrow Critical Incident visibility from "every admin/supervisor
-- reads every case" (16 admin + 200 supervisor/sa + 630 other (guard)
-- active users, of which 106 accounts can currently read all 94 incident
-- rows, though only 6 people have ever filed one) down to "own cases only",
-- plus an admin-controlled `shared_audience` tier that lets an admin publish
-- one incident as an example case to progressively wider staff: admins+SAs,
-- or admins+SAs+supervisors. A guard trigger makes the tier
-- admin-only to set (RLS policies cannot see OLD, so a column that must be
-- immutable-except-by-admin needs a trigger). Closes a write-path regression
-- the policy change would otherwise cause in incident_ref numbering (see
-- part 4) and adds a unique index as a backstop.
--
-- Added 2026-09-07 (D16, docs/superpowers/plans/2026-09-04-ci-stats-
-- AMENDMENTS.md): a fourth SELECT arm restores read access for a supervisor's
-- OWN supervised detachments — narrower than the pre-migration "every
-- supervisor reads every case" but wider than "own cases only", via a new
-- SECURITY DEFINER helper, ci_viewer_detachment_ids() (part 1a). Owner intent:
-- supervisors become first-class filers/viewers for their own sites, not just
-- SAs/admins. Every SA also carries 'supervisor' and is typically linked to
-- detachments, so this arm widens SAs too, on top of what they already read —
-- see part 1a's and part 2's comments for the exact reasoning.
--
-- What this does NOT change:
--   * The UPDATE policy ("sa_critical_incidents: own or admin update") and the
--     INSERT policy ("sa_critical_incidents: sa insert") are untouched — not
--     dropped, not recreated, not edited.
--   * `public.ci_share_tokens` is a separate, pre-existing feature (see
--     20260624120000_ci_share_tokens.sql) that mints EXTERNAL client-facing
--     share links (a token URL an outsider opens with no login). The
--     `shared_audience` tier added here is INTERNAL publishing to staff only
--     (admins/SAs/supervisors, gated by RLS) — the two must never be confused
--     in code or copy. Setting `shared_audience` does not create, touch, or
--     imply a ci_share_tokens row, and issuing a share token does not set
--     shared_audience.
--
-- Replays from zero: every statement below is idempotent (add column if not
-- exists / drop ... if exists / create ... if not exists) and no statement
-- assumes production rows exist — the new columns default via DEFAULT, no
-- backfill is written, and no DO block asserts a row count. Nothing here
-- fires on an empty database beyond "no-op cleanly".

-- =============================================================================
-- 1. Sharing columns
-- =============================================================================
-- A tiered audience, not a boolean: the owner wants to publish a case to
-- progressively wider staff rather than an all-or-nothing flag. NULL means
-- "not shared" (the default). An admins-only tier existed briefly and was
-- dropped: admins already read every incident, so it granted nothing.
alter table public.sa_critical_incidents
  add column if not exists shared_audience text,
  add column if not exists shared_at       timestamptz,
  add column if not exists shared_by       uuid references public.profiles(id);

alter table public.sa_critical_incidents
  drop constraint if exists sa_critical_incidents_shared_audience_check;
alter table public.sa_critical_incidents
  add constraint sa_critical_incidents_shared_audience_check
  check (shared_audience is null or shared_audience in ('admins_sa', 'admins_sa_supervisors'));

comment on column public.sa_critical_incidents.shared_audience is
  'Admin-only publish tier: NULL = not shared (default). ''admins_sa'' admits admins and SAs. ''admins_sa_supervisors'' additionally admits supervisors too (see the SELECT policy''s shared arm below). INTERNAL staff publishing only — unrelated to public.ci_share_tokens, which mints external client-facing share links. Settable only by an admin; enforced by trg_ci_guard_sharing, not by RLS (policies cannot see OLD). Every SA profile also carries the ''supervisor'' role on this schema (10 SAs, all also supervisors, vs 87 supervisor-only profiles) — the ''admins_sa'' tier is therefore tested as `roles && array[''sa'']`, never as "supervisor but not sa", or it would silently admit all 87 pure supervisors at the middle tier.';
comment on column public.sa_critical_incidents.shared_at is
  'When shared_audience last changed to a non-null value (a share OR a tier change counts as re-sharing). Derived by trg_ci_guard_sharing from server time, never trusted from the client payload. Null when shared_audience is null.';
comment on column public.sa_critical_incidents.shared_by is
  'Which admin last set shared_audience to a non-null value. Derived by trg_ci_guard_sharing from auth.uid(), never trusted from the client payload. Null when shared_audience is null.';

-- =============================================================================
-- 1a. Supervisor/SA own-detachments visibility helper — added 2026-09-07
-- =============================================================================
-- Owner decision 2026-09-07 (D16, docs/superpowers/plans/2026-09-04-ci-stats-
-- AMENDMENTS.md): a supervisor should also see the critical incidents filed at
-- the detachments they supervise, including opening the individual case — not
-- aggregates only — because "all supervisors will eventually file their
-- critical incidents for their detachments also using the app so they should
-- be able to see it." This is the intended long-run operating model, not a
-- stats-only concession: a supervisor becomes a first-class participant for
-- their own sites.
--
-- ci_viewer_detachment_ids() derives the caller from auth.uid() internally and
-- takes NO parameters — a scope passed in as an argument is not a scope. The
-- link to a login is employees.user_id = profiles.id. STABLE + SECURITY
-- DEFINER: detachment_supervisors is already world-readable to `authenticated`
-- ("detachment_supervisors: authenticated read", USING true,
-- 012_detachment_basic_info.sql), but employees/profiles are not, and this
-- body needs both — "which employee row is this login" and "does that
-- profile actually carry supervisor/sa".
--
-- Restricted to callers whose profile carries 'supervisor' or 'sa': a
-- detachment_supervisors row for anyone else must grant nothing on its own —
-- that table's `position` column is not role-controlled (belt and braces).
-- Returns the ids as an ARRAY so the policy below wraps the whole call in one
-- `(select ...)` initplan — evaluated once per statement, not once per row —
-- rather than a bare per-row function call.
create or replace function public.ci_viewer_detachment_ids()
returns uuid[]
language sql stable security definer set search_path = public
as $fn$
  select coalesce(array_agg(distinct ds.detachment_id), array[]::uuid[])
  from public.detachment_supervisors ds
  join public.employees e on e.id = ds.employee_id
  -- Also match linked_user_ids: handle_new_user() fills it when someone signs
  -- in with a second Google account, and every sibling helper
  -- (is_inspection_supervisor, sa_supervised_client_ids, findEmployeeIdForUser)
  -- honours it. Without this a supervisor signing in on their alias sees an
  -- empty incident list while the rest of the portal works for them. 0 rows
  -- affected today; this is here so it never becomes a live bug.
  where (e.user_id = auth.uid() or auth.uid() = any (e.linked_user_ids))
    and exists (
      select 1 from public.profiles p
      where p.id = auth.uid()
        and p.roles && array['supervisor', 'sa']::text[]
    )
$fn$;
-- Same grant shape as ci_stats_base / ci_delivery_status in
-- 20260905130000_ci_stats_rpc.sql: grant to authenticated (the policy calls it
-- as the logged-in session) + service_role, then revoke public/anon —
-- `pg_default_acl` grants EXECUTE to anon on every new function by default on
-- this project, and this house has been bitten by that before.
grant execute on function public.ci_viewer_detachment_ids() to authenticated, service_role;
revoke execute on function public.ci_viewer_detachment_ids() from public, anon;

-- =============================================================================
-- 2. SELECT policy — own cases, or admin, or admin-published to a chosen tier,
--    or a case at a detachment the viewer supervises
-- =============================================================================
-- Read live from pg_policy on 2026-09-04 (see the task brief this migration
-- implements). Deliberate changes from the prior policy:
--   * 'supervisor' is REMOVED from the main role arm — it becomes
--     @> array['admin'] only, matching the UPDATE policy's existing form. A
--     supervisor who did not file or get assigned a case no longer sees it by
--     role membership alone.
--   * A new shared arm admits SAs and/or supervisors depending on
--     shared_audience. Admins need no clause here — the arm above already
--     admits them, so no tier needs to name admins explicitly.
--   * Added 2026-09-07 (D16): a new arm admits any incident whose
--     detachment_id is one of the viewer's own supervised detachments, via
--     ci_viewer_detachment_ids() above. This arm is deliberately role-agnostic
--     beyond what the helper itself enforces — the helper is what restricts it
--     to supervisor/sa profiles. Every SA on this schema also carries
--     'supervisor' and is typically linked to detachments (see the helper's
--     own comment), so SAs gain their own detachments' incidents through this
--     arm too, on top of what they already read via submitted_by/assigned_to/
--     the shared arm above — a deliberate widening, not an oversight; see the
--     PR report for the exact headcount.
--   * This new arm DOES filter deleted_at, deliberately. It was first written
--     without it, reasoning that the arm is ownership-shaped like
--     submitted_by/assigned_to (which are unfiltered so a filer can still see
--     their own trashed row). That reasoning does not hold: a supervisor is
--     not the record's owner, and a trashed case has been retracted. The app
--     filters deleted_at in its queries but raw PostgREST does not, so without
--     this clause a trashed case stays readable to every supervisor of that
--     site — the same hole the shared arm's clause closes. Nothing is lost:
--     once supervisors file their own incidents, the submitted_by arm still
--     shows them their own trashed submissions.
-- The (select ...) initplan wrapping on every subselect is kept exactly as a
-- prior performance sweep left it — do not unwrap it, including on the new arm.
-- 🚨 The new arm's `::uuid[]` cast is REQUIRED, not decorative — a SQL parse
-- trap only execution finds. `expr = ANY ( (select ...) )` with nothing after
-- the closing paren parses as Postgres's "= ANY (subquery)" ROW form (each row
-- of the subquery compared to expr), not "= ANY (array)" — and
-- ci_viewer_detachment_ids() returns ONE row of type uuid[], so that form
-- fails to plan with `operator does not exist: uuid = uuid[]`. Casting the
-- parenthesized scalar subquery to `uuid[]` disambiguates it into the array
-- form Postgres actually needs, while leaving it exactly as much an initplan
-- as every other `(select ...)` arm here. Verified live in a begin/rollback
-- against prod 2026-09-07 — do not remove the cast.
drop policy if exists "sa_critical_incidents: read own or higher" on public.sa_critical_incidents;
create policy "sa_critical_incidents: read own or higher" on public.sa_critical_incidents
  as permissive for select to authenticated
  using (
    (select public.is_active_user())
    and (
      submitted_by = (select auth.uid())
      or assigned_to = (select auth.uid())
      or (select p.roles from public.profiles p where p.id = (select auth.uid())) @> array['admin'::text]
      or (
        shared_audience is not null
        and deleted_at is null
        and (
          (shared_audience in ('admins_sa','admins_sa_supervisors')
            and (select p.roles from public.profiles p where p.id = (select auth.uid())) && array['sa'::text])
          or (shared_audience = 'admins_sa_supervisors'
            and (select p.roles from public.profiles p where p.id = (select auth.uid())) && array['supervisor'::text])
        )
      )
      or (detachment_id is not null
          and deleted_at is null
          and detachment_id = any ((select public.ci_viewer_detachment_ids())::uuid[]))
    )
  );
-- `deleted_at is null` belongs to the SHARED arm only. The trigger below stops a
-- non-admin trashing a shared case, but an ADMIN may still trash one, and without
-- this clause the row stays readable to all staff over raw PostgREST while it sits
-- in Trash, then re-shares itself on restore. The other three arms deliberately do
-- NOT filter deleted_at: a filer, an owner and an admin must still see their own
-- trashed rows, which is how Trash and restore work.
-- The shared arm's two tier tests are DELIBERATELY role-specific, not a blanket
-- `shared_audience is not null` — that would expose a published incident to
-- every active guard — 630 accounts on prod — which is far beyond the
-- owner's stated intent ("publish an example case to all supvs and SA's").
-- Do NOT simplify this arm to drop the role checks; that silently widens
-- publishing from "staff" to "the entire workforce".
-- 🚨 Every SA profile also carries the 'supervisor' role (10 SAs, all also
-- supervisors, vs 87 supervisor-only profiles) — so the 'admins_sa' tier is
-- tested with `roles && array['sa']`, NEVER as "supervisor but not sa". A
-- pure supervisor correctly matches only the widest ('admins_sa_supervisors')
-- tier; getting this backwards silently gives all 87 supervisors access at
-- the middle tier.

-- Left untouched, on purpose (do not drop/recreate/edit either of these):
--   "sa_critical_incidents: own or admin update"  (UPDATE, USING = WITH CHECK)
--   "sa_critical_incidents: sa insert"             (INSERT WITH CHECK)

-- =============================================================================
-- 3. Sharing guard trigger — makes shared_audience admin-only in practice
-- =============================================================================
-- The UPDATE policy's `submitted_by = auth.uid()` arm lets the filing SA
-- update their own row, and the INSERT policy pins only `submitted_by` — so
-- without this guard any SA could publish their own case to all staff, either
-- by setting shared_audience on an update or by setting it in the INSERT
-- payload over raw PostgREST. RLS cannot express "this column may not
-- change" (policies cannot see OLD), so this has to be a trigger. Modeled
-- directly on ci_guard_ownership() in 20260904100000_ci_case_hygiene.sql —
-- same auth.uid()-null exemption, same two-step admin lookup, same derive-
-- don't-trust audit trail.
create or replace function public.ci_guard_sharing()
returns trigger
language plpgsql
set search_path = public
as $fn$
declare
  v_uid      uuid := auth.uid();
  v_is_admin boolean;
begin
  -- No JWT = the service role, a migration, a cron or an e2e seed. Those are
  -- trusted and must stay able to write — including this migration's own
  -- statements, which run under no JWT.
  if v_uid is null then
    return new;
  end if;

  select coalesce(p.roles @> array['admin'::text], false)
    into v_is_admin
  from public.profiles p
  where p.id = v_uid;
  v_is_admin := coalesce(v_is_admin, false);

  if tg_op = 'INSERT' then
    if not v_is_admin then
      -- The app never sends these on insert; force the default regardless of
      -- what a raw PostgREST payload tries to smuggle in.
      new.shared_audience := null;
      new.shared_at := null;
      new.shared_by := null;
    else
      -- Derive, never trust: an admin INSERT payload could otherwise smuggle
      -- shared_by = <another admin> or a backdated shared_at. Assign
      -- unconditionally from server time / auth.uid() rather than
      -- coalescing over whatever the client sent.
      if new.shared_audience is not null then
        new.shared_at := now();
        new.shared_by := v_uid;
      else
        new.shared_at := null;
        new.shared_by := null;
      end if;
    end if;
    return new;
  end if;

  -- UPDATE. Use IS DISTINCT FROM, not <>: a BEFORE UPDATE OF trigger fires
  -- whenever a listed column is a SET target, even when the value is
  -- unchanged, so a non-admin resending the row with unchanged sharing values
  -- must pass, not raise. Verified: a plain UPDATE echoing all four guarded
  -- columns unchanged succeeds.
  --
  -- An earlier version of this comment also claimed the ON CONFLICT DO UPDATE
  -- upsert path passes. It does NOT, and the reason is worth keeping: the
  -- INSERT branch below coerces a non-admin's proposed shared_audience to
  -- null, EXCLUDED reflects BEFORE INSERT trigger effects, so the UPDATE
  -- branch then compares null against the stored tier and raises. An SA
  -- upserting their own SHARED row while echoing a non-null shared_audience is
  -- therefore refused; omitting the sharing columns from the payload passes.
  -- No application path upserts this table — every write is .update() or
  -- .insert() — so this bites only a hand-rolled PostgREST call.
  if not v_is_admin then
    if new.shared_audience is distinct from old.shared_audience
       or new.shared_at is distinct from old.shared_at
       or new.shared_by is distinct from old.shared_by then
      raise exception 'Only an admin can change who a critical incident is shared with (incident %)', old.id
        using errcode = 'insufficient_privilege';
    end if;
    -- Blocking the tier alone is not enough. The UPDATE policy's
    -- `submitted_by = auth.uid()` arm still lets the filing SA soft-delete their own
    -- row, and every app read filters `deleted_at is null` — so moving a published
    -- example case to Trash un-publishes it for all 95 staff just as effectively
    -- as clearing shared_audience, which this trigger forbids. Refuse that too while
    -- the case is shared; an admin can still Trash it, and an admin can un-share
    -- first if the case genuinely needs to go.
    if old.shared_audience is not null
       and new.deleted_at is distinct from old.deleted_at then
      raise exception 'Only an admin can trash a shared critical incident — ask an admin to stop sharing it first (incident %)', old.id
        using errcode = 'insufficient_privilege';
    end if;
    return new;
  end if;

  -- Admin: derive the audit trail rather than trusting the payload — raw
  -- PostgREST could otherwise forge "shared by <someone else>" or backdate
  -- the stamp. Mirrors ci_guard_ownership's assigned_by/assigned_at handling.
  -- A TIER CHANGE ('admins_sa' -> 'admins_sa_supervisors') counts as re-sharing and
  -- re-stamps shared_at/shared_by, same as going from null to non-null.
  if new.shared_audience is distinct from old.shared_audience then
    if new.shared_audience is not null then
      new.shared_at := now();
      new.shared_by := v_uid;
    else
      new.shared_at := null;
      new.shared_by := null;
    end if;
  else
    new.shared_at := old.shared_at;
    new.shared_by := old.shared_by;
  end if;

  return new;
end;
$fn$;

-- deleted_at is in the column list because a soft-delete is the OTHER way to
-- un-publish a shared case (see the non-admin branch above) — without it the
-- trigger never fires on a Trash and the guard is unreachable.
-- `UPDATE OF <cols>` only fires when one of those columns is a SET target —
-- it does not inspect whether the value actually changes. Any future BEFORE
-- UPDATE trigger on this table that itself ASSIGNS NEW.shared_* (as opposed
-- to merely reading it) would run in whatever order triggers fire and could
-- bypass this guard. Nothing today does — the other BEFORE triggers on this
-- table touch only assigned_*/submitted_by and cctv_* — but keep this in
-- mind before adding one.
drop trigger if exists trg_ci_guard_sharing on public.sa_critical_incidents;
create trigger trg_ci_guard_sharing
  before insert or update of shared_audience, shared_at, shared_by, deleted_at
  on public.sa_critical_incidents
  for each row execute function public.ci_guard_sharing();

-- =============================================================================
-- 4. incident_ref numbering — SECURITY DEFINER fix, required by part 2 above
-- =============================================================================
-- This looks unrelated to an RLS/sharing migration — it is not. Read this
-- comment before touching set_incident_ref() again.
--
-- set_incident_ref() (trg_incident_ref, BEFORE INSERT) is live today as
-- SECURITY INVOKER. Its numbering query:
--   SELECT COALESCE(MAX(CAST(SPLIT_PART(incident_ref,'-',3) AS int)),0)+1
--     FROM sa_critical_incidents WHERE incident_ref LIKE 'INC-'||yr||'-%';
-- runs under the INSERTING SESSION's RLS, i.e. through the very SELECT
-- policy replaced in part 2. Today that MAX() is correct only BY ACCIDENT:
-- every SA also carries the 'supervisor' role, so the old `&&
-- array['admin','supervisor']` arm let each SA's MAX() see every row in the
-- table. The moment 'supervisor' is dropped from that arm (part 2, above),
-- each SA's MAX() sees only cases they submitted or are assigned. Two
-- different SAs filing their FIRST incident of a year would then both
-- compute n = 1 and both get 'INC-2026-001' — a silent duplicate
-- incident_ref, because nothing before this migration constrains the column.
--
-- The fix is SECURITY DEFINER on the numbering function, so its SELECT sees
-- every row regardless of who is inserting — restoring the "accidentally
-- correct" global-MAX behaviour on purpose, deterministically, for every
-- future filer.
--
-- SECURITY DEFINER alone is not enough: two SAs filing in the same instant
-- can both read MAX() = 96 before either commits, both compute
-- 'INC-2026-097', and the second INSERT then fails with a raw 23505 that
-- the app's only duplicate handler (isDuplicateClientSubmission() in
-- lib/supabase/idempotency.ts, which matches on 'client_submission_id')
-- does not catch — the SA sees a raw Postgres constraint error while filing
-- a critical incident from a phone at an incident scene. Serialize with a
-- transaction-scoped advisory lock per year, keyed the same way and in the
-- same position (after computing the key, before the MAX() read) as the
-- identical fix already live for generate_uir_ref() in
-- 20260514001001_fix_uir_ref_rls_blind.sql — same diagnosis (RLS/DEFINER-
-- scoped MAX racing under concurrent inserts), same house pattern.
create or replace function public.set_incident_ref()
returns trigger
language plpgsql
security definer
set search_path to 'public', 'extensions', 'pg_temp'
as $fn$
DECLARE
  yr text;
  n   int;
BEGIN
  yr := TO_CHAR(NEW.incident_date AT TIME ZONE 'Asia/Manila', 'YYYY');

  -- Serialize numbering per year. Transaction-scoped: released at commit or
  -- rollback. Must run BEFORE the MAX() read so the second of two concurrent
  -- filers waits, then reads the first one's committed row. Same pattern as
  -- generate_uir_ref() (20260514001001).
  PERFORM pg_advisory_xact_lock(hashtext('incident_ref:' || yr));

  -- Do NOT mark this function STABLE. It must stay VOLATILE: in READ
  -- COMMITTED, each statement inside a volatile plpgsql function takes a
  -- fresh snapshot, which is what lets this SELECT — running after the lock
  -- above is acquired — see the previous lock holder's newly-committed row.
  -- A STABLE (or SQL-standard) function would reuse the snapshot taken at
  -- the start of the calling statement/transaction, silently reintroducing
  -- the exact race this lock exists to close.
  --
  -- The CASE WHEN incident_ref ~ ... guard is deliberate, not decorative:
  -- trg_incident_ref only fires WHEN (new.incident_ref IS NULL), so a raw
  -- PostgREST insert can supply its own incident_ref. One row shaped like
  -- 'INC-2026-ABC' would otherwise make CAST(... AS int) raise 22P02 for
  -- every later filer that year, not just the offending row.
  SELECT COALESCE(MAX(
           CASE WHEN incident_ref ~ ('^INC-' || yr || '-[0-9]+$')
                THEN CAST(SPLIT_PART(incident_ref, '-', 3) AS int)
           END), 0) + 1
    INTO n
    FROM sa_critical_incidents
   WHERE incident_ref LIKE 'INC-' || yr || '-%';
  NEW.incident_ref := 'INC-' || yr || '-' || LPAD(n::text, GREATEST(3, char_length(n::text)), '0');
  RETURN NEW;
END;
$fn$;

-- House rule for any SECURITY DEFINER function (see the header comment of
-- scripts/check-trigger-rls-writes.mjs): revoke blanket EXECUTE so it is
-- reachable only as a bound trigger, never called directly by a session.
-- Pair with a service_role grant, matching every other trigger function in
-- 20260601140000_advisor_function_hardening.sql (e.g. generate_uir_ref()).
revoke execute on function public.set_incident_ref() from public, anon, authenticated;
grant execute on function public.set_incident_ref() to service_role;

-- =============================================================================
-- 5. Unique index — turn a future numbering failure into a loud error
-- =============================================================================
-- Prod holds 94 rows for 2026, 0 nulls, 0 duplicates today, so this is safe
-- to create as-is with no cleanup step. Purpose: part 4's SECURITY DEFINER +
-- advisory-lock fix removes the *known* duplication paths (RLS-blind MAX and
-- the concurrent-insert race), but this index is a backstop against any
-- *other* route to a collision — e.g. a raw PostgREST insert supplying its
-- own incident_ref, or a future edit to set_incident_ref() that reintroduces
-- a race. Those now fail loudly at insert instead of silently producing two
-- cases sharing a reference.
create unique index if not exists sa_critical_incidents_incident_ref_key
  on public.sa_critical_incidents (incident_ref);
