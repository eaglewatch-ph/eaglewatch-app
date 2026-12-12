-- SA payroll day reviews (PR 1 of 2, spec docs/superpowers/specs/2026-11-03-sa-payroll-day-reviews-design.md section 2.1).
-- Before an admin approves an SA's half-month pay they tick every day "reviewed by me"; Approve is refused unless the APPROVER's own ticks
-- are all present and still current (the day fingerprint in the row is compared with a fresh one at approve time).
-- Writes go through server actions + the service role (the existing SA-payroll pattern, spec 2.3): the table has NO insert/update/delete
-- policy and the session roles hold no write privilege. reviewed_by has no FK on purpose: history survives account deletion.
--
-- SERIALISATION (spec 2.1a, Codex plan review P1). sa_payroll_dmcs.day_review_rev counts every tick/untick; sa_payroll_apply_day_reviews is the ONLY
-- writer of the reviews table: it locks the DMC row, refuses unless the DMC is submitted + pending (SP001), writes, bumps the rev and returns it. Every
-- approve path reads the rev together with the reviews it checks and adds "AND day_review_rev = <rev read>" to its CAS UPDATE: a tick after the approval is
-- refused under the lock, an untick between check and UPDATE moves the rev so the UPDATE matches 0 rows. The function is not an authorization point
-- (the server action applied the decider gate); EXECUTE is service_role only.
--
-- Additive: one new table, one index, one policy, one column with a constant default (metadata-only, ACCESS EXCLUSIVE for an instant), one function.
-- Safe to apply before the code deploys (nothing reads it yet).
-- RELEASE: owner's explicit go before this reaches prod (apply_migration, never db push; dry run in begin/rollback with SET LOCAL
-- lock_timeout first), BEFORE the code merges - the approve path reads this table and fails CLOSED when it cannot.
-- BACKOUT: revert the consuming code and KEEP the table, the column and the function (they are inert without it, and the table is review evidence:
-- dropping it after use destroys that history for no benefit; Codex plan review P3). Any eventual drop is a separate, owner-controlled operation.
-- Reverting the code alone restores the old approve rule, so pending DMCs then need no ticks.

-- BEGIN DAY REVIEWS
create table public.sa_payroll_day_reviews (
  id                      uuid        primary key default gen_random_uuid(),
  dmc_id                  uuid        not null references public.sa_payroll_dmcs(id) on delete cascade,
  work_date               date        not null,
  reviewed_by             uuid        not null,
  reviewed_at             timestamptz not null default now(),
  day_fingerprint         text        not null check (day_fingerprint ~ '^[0-9a-f]{64}$'),
  day_fingerprint_version smallint    not null check (day_fingerprint_version >= 1),
  constraint sa_payroll_day_reviews_dmc_day_reviewer_key unique (dmc_id, work_date, reviewed_by)
);

create index sa_payroll_day_reviews_dmc_reviewer_idx on public.sa_payroll_day_reviews (dmc_id, reviewed_by);

alter table public.sa_payroll_day_reviews enable row level security;

revoke all on table public.sa_payroll_day_reviews from public, anon, authenticated;
grant select on table public.sa_payroll_day_reviews to authenticated;
grant select, insert, update, delete on table public.sa_payroll_day_reviews to service_role;

-- Active AND admin tier: is_admin_tier() checks roles only, so an inactive account that keeps an admin role must be refused here (as the flags policy does).
create policy "sa_payroll_day_reviews: admin tier read" on public.sa_payroll_day_reviews
  for select to authenticated
  using ((select public.is_active_user()) and (select public.is_admin_tier()));

-- Review-revision counter, written only by sa_payroll_apply_day_reviews below. The DMC column guard lets the service role (and the migration owner) write it
-- and still refuses every authenticated UPDATE (whole-row comparison).
alter table public.sa_payroll_dmcs add column day_review_rev integer not null default 0;

-- Blank-draft guard, extended (Codex recheck 2026-11-04 P2): the INSERT policy ("sa_dmc: insert own or admin", 20261002090000) admits an authenticated
-- blank draft and the guard's INSERT branch only checked the columns known so far, so a session could create a draft with day_review_rev = 2147483647;
-- Submit preserves it and the first tick's "+ 1" would then overflow (22003) and block every approval. The draft test now also requires
-- day_review_rev = 0. This is CREATE OR REPLACE of the LATEST definition: enforce_sa_payroll_dmc_columns is defined in 20260930170000 and replaced ONCE, in
-- 20261003100000 (nothing later redefines it; re-grep `enforce_sa_payroll_dmc_columns` in supabase/migrations before writing this and copy whatever is newest). The body
-- below is that definition VERBATIM plus the one new condition, with every SET restated (replacement drops proconfig; hard rule h33): SECURITY INVOKER,
-- search_path = public. The UPDATE branch (whole-row comparison) already refuses an authenticated change of the new column, and the trigger itself
-- (trg_sa_payroll_dmcs_column_guard, BEFORE INSERT OR UPDATE) is untouched.
CREATE OR REPLACE FUNCTION public.enforce_sa_payroll_dmc_columns()
RETURNS trigger
LANGUAGE plpgsql
SECURITY INVOKER
SET search_path = public
AS $$
DECLARE
  v_role text := coalesce(nullif(current_setting('request.jwt.claims', true), '')::json ->> 'role', '');
BEGIN
  IF v_role <> 'authenticated' THEN
    RETURN NEW;
  END IF;

  IF TG_OP = 'INSERT' THEN
    IF NEW.review_status = 'pending'
    AND NEW.submitted_at   IS NULL
    AND NEW.reviewer_id    IS NULL
    AND NEW.reviewed_at    IS NULL
    AND NEW.reviewer_notes IS NULL
    AND NEW.total_mcdo_hours      = 0
    AND NEW.total_operation_hours = 0
    AND NEW.total_admin_hours     = 0
    AND NEW.source_fingerprint   IS NULL
    AND NEW.fingerprint_version  IS NULL
    AND NEW.submitted_by         IS NULL
    AND NEW.approved_fingerprint IS NULL
    AND NEW.day_review_rev = 0 THEN
      RETURN NEW;
    END IF;
    RAISE EXCEPTION 'Only a blank payroll DMC can be started here; submission and review happen in the app.'
      USING ERRCODE = '42501';
  END IF;

  IF NEW IS NOT DISTINCT FROM OLD THEN
    RETURN NEW;
  END IF;
  RAISE EXCEPTION 'Payroll DMCs can only be changed through the app (Submit, or an admin review); direct edits are not allowed.'
    USING ERRCODE = '42501';
END;
$$;

REVOKE EXECUTE ON FUNCTION public.enforce_sa_payroll_dmc_columns() FROM PUBLIC, anon, authenticated;

create or replace function public.sa_payroll_apply_day_reviews(
  p_dmc_id uuid, p_reviewer uuid, p_upserts jsonb, p_delete_dates date[]
) returns integer
language plpgsql
security invoker
set search_path = public
as $$
declare
  v_submitted timestamptz;
  v_status    text;
  v_rev       integer;
begin
  -- The row lock is the serialisation point: an approve CAS UPDATE on this row queues behind us (and vice versa).
  select submitted_at, review_status into v_submitted, v_status
    from public.sa_payroll_dmcs where id = p_dmc_id for update;
  if not found then
    raise exception 'payroll dmc not found' using errcode = 'SP002';
  end if;
  if v_submitted is null or v_status <> 'pending' then
    raise exception 'payroll is no longer pending' using errcode = 'SP001';
  end if;

  if p_upserts is not null and jsonb_array_length(p_upserts) > 0 then
    insert into public.sa_payroll_day_reviews (dmc_id, work_date, reviewed_by, day_fingerprint, day_fingerprint_version)
    select p_dmc_id, r.work_date, p_reviewer, r.day_fingerprint, r.day_fingerprint_version
      from jsonb_to_recordset(p_upserts) as r(work_date date, day_fingerprint text, day_fingerprint_version smallint)
    on conflict (dmc_id, work_date, reviewed_by) do update
      set day_fingerprint = excluded.day_fingerprint,
          day_fingerprint_version = excluded.day_fingerprint_version,
          reviewed_at = now();
  end if;

  if p_delete_dates is not null and cardinality(p_delete_dates) > 0 then
    delete from public.sa_payroll_day_reviews
     where dmc_id = p_dmc_id and reviewed_by = p_reviewer and work_date = any (p_delete_dates);
  end if;

  update public.sa_payroll_dmcs set day_review_rev = day_review_rev + 1 where id = p_dmc_id
  returning day_review_rev into v_rev;
  return v_rev;
end;
$$;

revoke all on function public.sa_payroll_apply_day_reviews(uuid, uuid, jsonb, date[]) from public, anon, authenticated;
grant execute on function public.sa_payroll_apply_day_reviews(uuid, uuid, jsonb, date[]) to service_role;
-- END DAY REVIEWS
