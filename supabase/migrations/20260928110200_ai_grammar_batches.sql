-- supabase/migrations/20260928110200_ai_grammar_batches.sql
--
-- AI grammar review, PR 2b overnight batches (spec §17.4.3). The submit/
-- collect cron routes (Task B15) are the only callers. Nothing here is
-- reachable by anon/authenticated.

create table if not exists public.ai_grammar_batches (
  id                    uuid primary key default gen_random_uuid(),
  anthropic_batch_id    text unique,
  status                text not null default 'preparing'
                          check (status in ('preparing', 'submitted', 'collecting', 'ended', 'failed', 'unknown')),
  request_count         int not null default 0,
  first_custom_id       uuid,
  created_at            timestamptz not null default now(),
  create_attempted_at   timestamptz,
  submitted_at          timestamptz,
  claimed_at            timestamptz,
  ended_at              timestamptz,
  lookup_failures       int not null default 0,
  error                 text
);
alter table public.ai_grammar_batches enable row level security;
-- table-grant-ok: ai_grammar_batches — written and read only by the batch-submit/collect crons via service_role, and by the audited super-admin unknown-batch-release action.
revoke all on public.ai_grammar_batches from anon, authenticated;
grant select, insert, update, delete on public.ai_grammar_batches to service_role;

alter table public.ai_grammar_runs
  drop constraint if exists ai_grammar_runs_batch_id_fkey;
alter table public.ai_grammar_runs
  add constraint ai_grammar_runs_batch_id_fkey foreign key (batch_id) references public.ai_grammar_batches (id);

-- Database lease (NOT an advisory lock — the service-role client is
-- PostgREST over HTTP, so successive calls are not pinned to one Postgres
-- session; a session-scoped advisory lock would leak onto a pooled
-- connection and never release). Seeded rows for both cron jobs.
create table if not exists public.ai_grammar_job_leases (
  job         text primary key,
  owner       uuid,
  expires_at  timestamptz
);
insert into public.ai_grammar_job_leases (job, owner, expires_at) values
  ('batch_submit', null, null), ('batch_collect', null, null)
on conflict (job) do nothing;
alter table public.ai_grammar_job_leases enable row level security;
-- table-grant-ok: ai_grammar_job_leases — written and read only by the batch crons via service_role.
revoke all on public.ai_grammar_job_leases from anon, authenticated;
grant select, insert, update, delete on public.ai_grammar_job_leases to service_role;

-- Serves the two starvation-guard lookups in ai_grammar_batch_candidates.
create index if not exists ai_grammar_runs_report_idx on public.ai_grammar_runs (kind, report_id);

-- Candidate selection (spec §17.4.3): set-based, evaluated BEFORE the limit
-- (so already-checked reports never occupy the quota), latest-history-row
-- semantics (an A->B->C->B sequence needs a check: the latest row is manual,
-- even though B is byte-identical to an earlier AI-approved value), and "no
-- check exists for the current hash" — a REJECTED check still counts as a
-- check (the field is not re-submitted just because it was rejected once;
-- review-time re-checking of a rejected text is out of scope here, matching
-- spec §7.4 row 4's "clean (rejected — sticky for this exact text)").
--
-- Codex P2-11: ONE ROW PER REPORT, fields bundled as jsonb — NOT one row per
-- field. `p_limit` is ≤ 500 reports; a CI report can have up to 9 checkable
-- fields, so a per-field shape can return 3,000–4,500 rows for a single
-- caller-side RPC read, well past PostgREST's 1,000-row response cap
-- (supabase/config.toml), which would silently truncate the response and
-- split a report's fields across the cutoff. One row per report keeps the
-- row count bounded by `p_limit` itself.
create or replace function public.ai_grammar_batch_candidates(p_kind text, p_limit int)
returns table (report_id uuid, fields jsonb)
language sql
stable
set search_path = public
as $fn$
  with fields(field) as (
    select unnest(case when p_kind = 'ci'
      then array['who_text','what_text','when_text','where_text','why_text','how_text','investigation_result','actions_taken','recommendation']
      else array['who_text','what_text','where_text','why_text','how_text','actions_taken'] end)
  ),
  base as (
    select c.id, c.created_at, to_jsonb(c) as row
      from public.sa_critical_incidents c
     where p_kind = 'ci' and c.deleted_at is null and c.status = 'resolved'
       and c.created_at >= now() - interval '30 days'
    union all
    select u.id, u.created_at, to_jsonb(u) as row
      from public.guard_uirs u
     where p_kind = 'uir' and u.deleted_at is null and u.review_status = 'pending'
       and u.created_at >= now() - interval '30 days'
  ),
  hashed as (
    select b.id as report_id, b.created_at, f.field, (b.row ->> f.field) as current_text,
           encode(sha256(convert_to(b.row ->> f.field, 'UTF8')), 'hex') as hash
      from base b cross join fields f
     where b.row ->> f.field is not null and length(trim(b.row ->> f.field)) >= 3
  ),
  needing as (
    select h.report_id, h.created_at, h.field, h.current_text, h.hash
      from hashed h
      left join lateral (
        select rh.source, rh.new_hash from public.report_text_history rh
         where rh.kind = p_kind and rh.report_id = h.report_id and rh.field = h.field
         order by rh.id desc limit 1
      ) lh on true
     -- Codex P1-3: a field with NO history row at all (the normal case for a
     -- freshly-filed, never-edited report — the history trigger only fires on
     -- UPDATE, per 20260925120000) makes `lh.source`/`lh.new_hash` NULL from
     -- the left join. `not (lh.source in (...) and lh.new_hash = h.hash)`
     -- evaluates `NULL and ...` to NULL, and `not NULL` is ALSO NULL — not
     -- TRUE — which SILENTLY EXCLUDES the row from `needing`, so a brand-new
     -- report's fields never enter the overnight batch. `... IS NOT TRUE`
     -- treats "unknown" the same as "false" (not accepted), matching the TS
     -- classifier (lib/ai-grammar/select-fields.ts, Task B8): its row 6
     -- ("nothing known ⇒ needs check") short-circuits `f?.latest && ...` to
     -- false on a missing fact for the exact same reason.
     where (lh.source in ('ai_approved', 'ai_edited') and lh.new_hash = h.hash) is not true
       and not exists (
             select 1 from public.ai_grammar_checks c2
              where c2.kind = p_kind and c2.report_id = h.report_id and c2.field = h.field
                and c2.source_hash = h.hash
           )
       -- Head-of-line starvation guards, per (report, field) and scoped to the
       -- field's CURRENT text (an edit earns fresh attempts). A field whose
       -- model call keeps failing never gets a checks row, so without these
       -- the function re-selects it every night oldest-first and enough
       -- permanently failing reports would block every newer one; a field with
       -- an in-flight run would also be re-selected if collection lags.
       -- (1) an in-flight run: pending, sent this field, and either (a) its
       --     BATCH is still non-terminal (preparing/submitted/collecting/
       --     unknown — a batch can legitimately run past 2 days while the
       --     collector lags or reconciliation is pending, so age never
       --     un-blocks it) or (b) it belongs to no batch (a live/crashed
       --     reservation) and is not a stale reservation (> 2 days old no
       --     longer blocks). A pending run in a TERMINAL batch (ended/failed)
       --     does not block.
       and not exists (
             select 1 from public.ai_grammar_runs r1
              where r1.kind = p_kind and r1.report_id = h.report_id
                and r1.outcome = 'pending'
                and r1.sent_texts ? h.field
                and (
                      exists (select 1 from public.ai_grammar_batches b1
                               where b1.id = r1.batch_id
                                 and b1.status in ('preparing', 'submitted', 'collecting', 'unknown'))
                      or (r1.batch_id is null and r1.created_at > now() - interval '2 days')
                    )
           )
       -- (2) three or more MODEL-attributable failed attempts on this exact
       --     text. Error codes written by batch plumbing say nothing about the
       --     text — ai_grammar_fail_batch (batch_create_<http status>,
       --     batch_never_created), ai_grammar_release_unknown_batch
       --     (unknown_batch_released), ai_grammar_end_batch
       --     (batch_result_missing) — so they never count toward the limit.
       and (
             select count(*) from public.ai_grammar_runs r2
              where r2.kind = p_kind and r2.report_id = h.report_id
                and r2.outcome in ('error', 'refused', 'truncated')
                and r2.sent_texts ->> h.field = h.current_text
                and coalesce(r2.error_code, '') not like 'batch\_create\_%'
                and coalesce(r2.error_code, '') not in ('batch_never_created', 'unknown_batch_released', 'batch_result_missing')
           ) < 3
  ),
  picked_reports as (
    select distinct report_id, created_at from needing
     order by created_at, report_id
     limit p_limit
  )
  select n.report_id, jsonb_object_agg(n.field, n.current_text) as fields
    from needing n
    join picked_reports p on p.report_id = n.report_id
   group by n.report_id, p.created_at
   order by p.created_at, n.report_id
$fn$;
revoke execute on function public.ai_grammar_batch_candidates(text, int) from public, anon, authenticated;
grant execute on function public.ai_grammar_batch_candidates(text, int) to service_role;
