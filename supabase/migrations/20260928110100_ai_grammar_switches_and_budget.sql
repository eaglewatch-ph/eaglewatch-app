-- supabase/migrations/20260928110100_ai_grammar_switches_and_budget.sql
--
-- AI grammar review, PR 2b switches + budget (spec §17.4.1, §17.4.2). Rows
-- replace the single-row `ai_grammar_settings` shape from the superseded
-- original PR 2 plan; the budget is a locked-admission reservation, so two
-- concurrent callers can never jointly overshoot the cap. Nothing here is
-- reachable by anon/authenticated.

-- 1. Switches, one row per key. This PR seeds/CHECKs only the two review
--    keys; 2c widens the CHECK and seeds the five filing keys.
create table if not exists public.ai_grammar_switches (
  key         text primary key check (key in ('ci_review', 'uir_review')),
  mode        text not null default 'off' check (mode in ('off', 'pilot', 'on')),
  updated_by  uuid,
  updated_at  timestamptz not null default now()
);
insert into public.ai_grammar_switches (key) values ('ci_review'), ('uir_review') on conflict (key) do nothing;
alter table public.ai_grammar_switches enable row level security;
-- table-grant-ok: ai_grammar_switches — read and written only by server actions via service_role (write gated by requireSuperAdminAction).
revoke all on public.ai_grammar_switches from anon, authenticated;
grant select, insert, update, delete on public.ai_grammar_switches to service_role;

-- 2. Budget cap (single row, O1).
create table if not exists public.ai_grammar_budget (
  id          boolean primary key default true check (id),
  cap_usd     numeric(10, 2) not null default 50 check (cap_usd >= 0),
  updated_by  uuid,
  updated_at  timestamptz not null default now()
);
insert into public.ai_grammar_budget (id) values (true) on conflict (id) do nothing;
alter table public.ai_grammar_budget enable row level security;
-- table-grant-ok: ai_grammar_budget — read and written only by server actions via service_role; ai_grammar_reserve locks this row for the whole admission decision.
revoke all on public.ai_grammar_budget from anon, authenticated;
grant select, insert, update, delete on public.ai_grammar_budget to service_role;

-- 3. Budget threshold alerts (70/80/100%, O2). One row per (month, threshold);
--    claimed_at guards against two evaluators processing the same alert.
--    recipients_status (Codex recheck finding 5) is an explicit
--    initialization state, separate from "does a recipient row exist" —
--    that ambiguity is exactly what let a resolution crash between
--    inserting this parent row and storing its recipients permanently
--    exclude the alert from delivery (an empty recipients query read as
--    "already resolved, zero recipients" instead of "not resolved yet").
--    'pending' = not yet published (resolution never attempted, or it
--    failed and must retry); 'ready' = recipients published (possibly
--    zero, for a genuinely empty audience) and safe for delivery to act on.
--    'failed' is a reserved terminal state for a future non-retryable
--    resolution failure; nothing in this PR ever sets it.
create table if not exists public.ai_grammar_budget_alerts (
  month             text not null,
  threshold         int  not null check (threshold in (70, 80, 100)),
  recipients_status text not null default 'pending' check (recipients_status in ('pending', 'ready', 'failed')),
  claimed_at        timestamptz,
  delivered_at      timestamptz,
  attempts          int not null default 0,
  last_error        text,
  primary key (month, threshold)
);
alter table public.ai_grammar_budget_alerts enable row level security;
-- table-grant-ok: ai_grammar_budget_alerts — read and written only by server actions / the batch-collect cron via service_role.
revoke all on public.ai_grammar_budget_alerts from anon, authenticated;
grant select, insert, update, delete on public.ai_grammar_budget_alerts to service_role;

-- 4. Per-recipient delivery (resolved once, when the alert row is created).
create table if not exists public.ai_grammar_budget_alert_recipients (
  month        text not null,
  threshold    int  not null,
  email        text not null,
  delivered_at timestamptz,
  attempts     int not null default 0,
  last_error   text,
  primary key (month, threshold, email),
  foreign key (month, threshold) references public.ai_grammar_budget_alerts (month, threshold) on delete cascade
);
alter table public.ai_grammar_budget_alert_recipients enable row level security;
-- table-grant-ok: ai_grammar_budget_alert_recipients — read and written only by server actions / the batch-collect cron via service_role.
revoke all on public.ai_grammar_budget_alert_recipients from anon, authenticated;
grant select, insert, update, delete on public.ai_grammar_budget_alert_recipients to service_role;

-- 4b. Publish a resolved recipient list ATOMICALLY (Codex recheck finding
--     5): one function does the insert AND flips recipients_status to
--     'ready' in the SAME statement's transaction, so there is no window
--     where recipients exist but the parent still reads 'pending' (or vice
--     versa) if the caller crashes mid-sequence. `p_emails` may be EMPTY —
--     a genuinely resolved empty audience still publishes (ready, zero
--     recipients) rather than leaving the alert stuck 'pending' forever.
--
--     Codex recheck 2 finding 3: single-publisher-safe. `for update` locks
--     the parent row FIRST, and the row must still be `recipients_status =
--     'pending' AND delivered_at is null` — checked against the COMMITTED
--     row a concurrent caller's own transaction would see, since the lock
--     serializes them. Exactly one publisher ever installs the recipient
--     snapshot for a given (month, threshold); every later call (a delayed
--     retry racing a fresh evaluation that already published, or a stale
--     in-flight call racing a delivery that already closed the alert)
--     returns `false` and writes nothing — never a duplicate/extra insert
--     onto an alert whose audience was already resolved (or already fully
--     delivered).
create or replace function public.ai_grammar_alert_publish_recipients(p_month text, p_threshold int, p_emails text[])
returns boolean
language plpgsql
set search_path = public
as $fn$
declare
  v_status    text;
  v_delivered timestamptz;
begin
  select recipients_status, delivered_at into v_status, v_delivered
    from public.ai_grammar_budget_alerts
   where month = p_month and threshold = p_threshold
     for update;

  if not found or v_status is distinct from 'pending' or v_delivered is not null then
    return false;
  end if;

  insert into public.ai_grammar_budget_alert_recipients (month, threshold, email)
  select distinct p_month, p_threshold, lower(btrim(e)) from unnest(coalesce(p_emails, '{}'::text[])) as e
  where e is not null and btrim(e) <> ''
  on conflict (month, threshold, email) do nothing;

  update public.ai_grammar_budget_alerts
     set recipients_status = 'ready'
   where month = p_month and threshold = p_threshold;

  return true;
end
$fn$;
revoke execute on function public.ai_grammar_alert_publish_recipients(text, int, text[]) from public, anon, authenticated;
grant execute on function public.ai_grammar_alert_publish_recipients(text, int, text[]) to service_role;

-- 5. Notification registry seed for the budget-alert audience (owner =
--    super admins; email-only — see lib/ai-grammar/budget.ts for why this
--    delivers per-recipient rather than through notifyAdmins).
insert into public.notification_registry
  (source, key, label, description, topic, severity, action_required, enabled, channels, mandatory, audience, added_on, route_via_registry)
values
  ('admin', 'ai_grammar_budget', 'AI grammar budget threshold reached',
   'The AI grammar check''s monthly budget crossed 70%, 80% or 100% of its cap. At 70% filing checks pause; at 100% every AI check pauses until the 1st of next month (PHT).',
   'AI Grammar', 'high', true, true, '{email}', true, '[{"t":"owner"}]', '2026-09-28', true)
on conflict (source, key) do nothing;

-- 6. PHT calendar month bounds + label — ONE shared helper used by BOTH
--    ai_grammar_budget_state and ai_grammar_reserve (Codex P1-2). The bug
--    this replaces: `(date_trunc('month', now() at time zone 'Asia/Manila')
--    at time zone 'Asia/Manila')` produces a correct UTC instant for the
--    LOWER bound, but then doing `timestamptz + interval '1 month'` (for the
--    upper bound) or `to_char(timestamptz, 'YYYY-MM')` (for the label)
--    performs that arithmetic/formatting in the SESSION's TimeZone setting —
--    UTC for a service-role/PostgREST connection, never Asia/Manila. Under a
--    UTC session this labels October as September and sets its upper bound
--    to Oct 31 00:00 PHT instead of Nov 1 00:00 PHT, silently excluding
--    spend reserved on the 31st from the cap check. The fix: compute the
--    label AND both bounds from ONE naive wall-clock value
--    (`date_trunc('month', p_at at time zone 'Asia/Manila')`, a `timestamp`
--    with no zone attached, so no session TimeZone can touch it), and only
--    convert to a UTC instant — via `at time zone 'Asia/Manila'` — at the
--    very end, once per bound. `p_at` defaults to `now()` but is exposed so
--    the proof below can test Oct 31 and Dec→Jan without waiting for them.
create or replace function public.ai_grammar_pht_month_bounds(p_at timestamptz default now())
returns table (month_label text, month_from timestamptz, month_to timestamptz)
language sql
stable
set search_path = public
as $fn$
  select to_char(w.wall, 'YYYY-MM'),
         w.wall at time zone 'Asia/Manila',
         (w.wall + interval '1 month') at time zone 'Asia/Manila'
    from (select date_trunc('month', p_at at time zone 'Asia/Manila') as wall) w
$fn$;
revoke execute on function public.ai_grammar_pht_month_bounds(timestamptz) from public, anon, authenticated;
grant execute on function public.ai_grammar_pht_month_bounds(timestamptz) to service_role;

-- Budget state: cap + this-PHT-month spend, via the shared helper above.
create or replace function public.ai_grammar_budget_state()
returns table (month text, cap_usd numeric, spend_usd numeric)
language sql
stable
set search_path = public
as $fn$
  select b.month_label, g.cap_usd,
         coalesce((
           select sum(r.cost_usd) from public.ai_grammar_runs r
            where r.created_at >= b.month_from and r.created_at < b.month_to
         ), 0)
    from public.ai_grammar_pht_month_bounds() b
    cross join public.ai_grammar_budget g
   where g.id = true
$fn$;
revoke execute on function public.ai_grammar_budget_state() from public, anon, authenticated;
grant execute on function public.ai_grammar_budget_state() to service_role;

-- 7. Reservation (spec §17.4.2): the ONLY way a run row is created. Locks the
--    single budget row for the whole admission decision, so two concurrent
--    callers cannot jointly overshoot — the second waits for the first's
--    committed spend before it decides. p_partial=false is all-or-nothing
--    (a live call); p_partial=true admits oldest-first while it fits (the
--    overnight batch, Task B4) and returns only the admitted subset, each
--    tagged with its ORIGINAL index in p_items so the caller can correlate.
--    p_actor is stored as ai_grammar_runs.requested_by — null for the batch
--    job (no session), set for a live reviewer call.
create or replace function public.ai_grammar_reserve(
  p_stage text, p_actor uuid, p_items jsonb, p_partial boolean default false)
returns table (idx int, run_id uuid)
language plpgsql
set search_path = public
as $fn$
declare
  v_cap         numeric;
  v_month_from  timestamptz;
  v_month_to    timestamptz;
  v_spend       numeric;
  v_threshold   numeric;
  v_running     numeric := 0;
  v_total       numeric := 0;
  v_item        jsonb;
  v_i           int := 0;
  v_est         numeric;
  v_new_id      uuid;
begin
  if p_stage not in ('review', 'filing') then
    raise exception 'ai_grammar_reserve: unknown stage %', p_stage using errcode = '22023';
  end if;
  if jsonb_typeof(p_items) is distinct from 'array' then
    raise exception 'ai_grammar_reserve: items must be an array' using errcode = '22023';
  end if;

  select cap_usd into v_cap from public.ai_grammar_budget where id = true for update;
  if v_cap is null then
    raise exception 'ai_grammar_reserve: budget row missing' using errcode = '22023';
  end if;

  -- PHT calendar month bounds from the ONE shared helper (Codex P1-2) — never
  -- recompute this inline; a `timestamptz + interval '1 month'` or
  -- `to_char(timestamptz, ...)` done here would reintroduce the
  -- session-TimeZone-dependent bug ai_grammar_pht_month_bounds exists to
  -- avoid. The RPC signature is fixed by the 2b/2c interface contract to
  -- exactly these four params, so the month bound is computed here rather
  -- than passed in.
  select month_from, month_to into v_month_from, v_month_to from public.ai_grammar_pht_month_bounds();

  select coalesce(sum(cost_usd), 0) into v_spend
    from public.ai_grammar_runs
   where created_at >= v_month_from and created_at < v_month_to;

  v_threshold := case when p_stage = 'filing' then v_cap * 0.7 else v_cap end;

  -- Fail closed on a bad estimate: a missing / null / non-numeric / negative
  -- estimated_cost_usd would make v_total (or v_est) null, the cap comparison
  -- null, and the run would be admitted with cost_usd null — invisible to the
  -- spend sum. Validate EVERY item up front, in both admission paths.
  for v_item in select value from jsonb_array_elements(p_items) loop
    if jsonb_typeof(v_item -> 'estimated_cost_usd') is distinct from 'number' then
      raise exception 'ai_grammar_reserve: item % has no valid estimated_cost_usd', v_i using errcode = '22023';
    end if;
    if (v_item ->> 'estimated_cost_usd')::numeric < 0 then
      raise exception 'ai_grammar_reserve: item % has no valid estimated_cost_usd', v_i using errcode = '22023';
    end if;
    v_i := v_i + 1;
  end loop;
  v_i := 0;

  if not p_partial then
    for v_item in select value from jsonb_array_elements(p_items) loop
      v_total := v_total + (v_item ->> 'estimated_cost_usd')::numeric;
    end loop;
    if v_spend + v_total > v_threshold then
      return;  -- paused: nothing reserved, nothing inserted
    end if;
    for v_item in select value from jsonb_array_elements(p_items) loop
      insert into public.ai_grammar_runs (
        kind, report_id, model, field_count, outcome, cost_usd, requested_by,
        stage, batch_id, sent_texts, filing_token)
      values (
        v_item ->> 'kind', nullif(v_item ->> 'report_id', '')::uuid, v_item ->> 'model',
        coalesce((v_item ->> 'field_count')::int, 0), 'pending',
        (v_item ->> 'estimated_cost_usd')::numeric, p_actor,
        p_stage, nullif(v_item ->> 'batch_id', '')::uuid, v_item -> 'sent_texts',
        nullif(v_item ->> 'filing_token', '')::uuid)
      returning id into v_new_id;
      idx := v_i; run_id := v_new_id; return next;
      v_i := v_i + 1;
    end loop;
    return;
  end if;

  -- Partial (batch): admit oldest-first while it fits; skip the rest.
  for v_item in select value from jsonb_array_elements(p_items) loop
    v_est := (v_item ->> 'estimated_cost_usd')::numeric;
    if v_spend + v_running + v_est <= v_threshold then
      insert into public.ai_grammar_runs (
        kind, report_id, model, field_count, outcome, cost_usd, requested_by,
        stage, batch_id, sent_texts, filing_token)
      values (
        v_item ->> 'kind', nullif(v_item ->> 'report_id', '')::uuid, v_item ->> 'model',
        coalesce((v_item ->> 'field_count')::int, 0), 'pending', v_est, p_actor,
        p_stage, nullif(v_item ->> 'batch_id', '')::uuid, v_item -> 'sent_texts',
        nullif(v_item ->> 'filing_token', '')::uuid)
      returning id into v_new_id;
      idx := v_i; run_id := v_new_id; return next;
      v_running := v_running + v_est;
    end if;
    v_i := v_i + 1;
  end loop;
  return;
end
$fn$;
revoke execute on function public.ai_grammar_reserve(text, uuid, jsonb, boolean) from public, anon, authenticated;
grant execute on function public.ai_grammar_reserve(text, uuid, jsonb, boolean) to service_role;
