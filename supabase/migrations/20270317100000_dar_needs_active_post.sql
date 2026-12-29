-- supabase/migrations/20270317100000_dar_needs_active_post.sql
--
-- WHAT: a site with DAR on keeps at least one active post (EW #499). Triggers for one rule.
-- WHY: with DAR on, the DAR is the only writer of the site's payroll hours. A DAR line is filed against an active post, so a site with none has nobody who can enter its hours. The app refuses this first; the
-- database holds it for every writer (no exemption for service_role or for SQL without JWT claims).
--
-- A. detachments_dar_needs_post_trg (BEFORE UPDATE on detachments): DAR cannot be switched on, or given a start date, while the site has no active post. A plain read with NO post locks: the site row lock this
--    UPDATE already holds serialises it against B. The name sorts after detachments_dar_hours_guard_trg, so that guard's role refusals (42501) still come first. A site that already has DAR on and no post
--    stays editable.
--    zz_detachments_dar_needs_post_ins_trg (deferred constraint trigger AFTER INSERT on detachments, same function): a site inserted with DAR on, or a start date, must have an active post at COMMIT, so a site
--    and its first post can be created in one transaction.
--    The BEFORE UPDATE trigger also fires when such a site's id changes: the deferred insert check looks the site up by the id it was inserted with, and posts reference the id without ON UPDATE CASCADE.
-- B. zz_detachment_posts_keep_one_for_dar_trg / _del_trg (deferred constraint triggers on detachment_posts): the last active post of a DAR site cannot be deactivated, deleted or moved away. Two triggers so
--    their WHEN clauses queue no event for an ordinary edit.
--    DEFERRED, because only the state at COMMIT counts: apply_post_proposal applies its items in no fixed order (a deactivate can come before a create), and merge_detachment moves every post off a site and
--    then deletes the site in the same transaction.
--    It locks the site row, then counts in a SEPARATE statement (a fresh snapshot, so two sessions cannot each remove one of the last two posts).
--    Lock order: this side holds the post row and then asks for the site row, while merge_detachment holds the site row and then asks for the post row. The function's lock_timeout (800ms) is below
--    deadlock_timeout (1s), so in the usual order this side gives up first with a plain sentence and the merge wins. With unlucky timing (the merge already waiting when this side asks) the merge can still be
--    the one that is stopped, with its own plain retry message; nothing is damaged.
-- ISOLATION: the UPDATE check of A and the check of B are sound only when each statement takes a fresh snapshot, so both refuse (P0001) a transaction that is not READ COMMITTED.
-- To delete the posts of a DAR site: delete the site (the posts cascade) or turn DAR off first.

create or replace function public.detachments_dar_needs_post()
returns trigger
language plpgsql
security definer
set search_path = ''
as $fn$
begin
  if tg_op = 'INSERT' then
    -- at COMMIT, judge the row as it is now. No lock and no isolation check: until commit the new site is visible only to its own transaction
    if not exists (select 1 from public.detachments d where d.id = new.id and (d.is_dar_enabled is true or d.dar_owns_hours_from is not null)) then
      return null;
    end if;
  elsif current_setting('transaction_isolation') <> 'read committed' then
    raise exception using errcode = 'P0001', message = 'This change needs a READ COMMITTED transaction. Nothing was saved.';
  end if;
  if not exists (select 1 from public.detachment_posts p where p.detachment_id = new.id and p.is_active) then
    raise exception using errcode = 'P0001', message = 'This site has no active posts yet. Add its posts first, then turn DAR on.';
  end if;
  return new;
end;
$fn$;
revoke execute on function public.detachments_dar_needs_post() from public, anon, authenticated;

create or replace function public.detachment_posts_keep_one_for_dar()
returns trigger
language plpgsql
security definer
set search_path = ''
set lock_timeout = '800ms'
as $fn$
declare
  v_on boolean;
  v_from date;
begin
  begin
    select d.is_dar_enabled, d.dar_owns_hours_from into v_on, v_from
      from public.detachments d where d.id = old.detachment_id for no key update;
  exception when lock_not_available then
    raise exception using errcode = 'P0001', message = 'This site is being changed by someone else right now. Nothing was saved. Try again in a moment.';
  end;
  -- no row: the site is gone (a merge, or the cascade of a site delete)
  if not found then
    return null;
  end if;
  if v_on is not true and v_from is null then
    return null;
  end if;
  -- an older snapshot would still show a post another session has removed meanwhile
  if current_setting('transaction_isolation') <> 'read committed' then
    raise exception using errcode = 'P0001', message = 'This change needs a READ COMMITTED transaction. Nothing was saved.';
  end if;
  if not exists (select 1 from public.detachment_posts p where p.detachment_id = old.detachment_id and p.is_active) then
    raise exception using errcode = 'P0001', message = 'DAR is on at this site, so it needs at least one active post. Add another post first, or turn DAR off.';
  end if;
  return null;
end;
$fn$;
revoke execute on function public.detachment_posts_keep_one_for_dar() from public, anon, authenticated;

do $trg$
begin
  perform set_config('lock_timeout', '3s', true);
  create or replace trigger detachments_dar_needs_post_trg
    before update on public.detachments
    for each row
    when ((new.is_dar_enabled is true and old.is_dar_enabled is not true)
          or (new.dar_owns_hours_from is not null and new.dar_owns_hours_from is distinct from old.dar_owns_hours_from)
          or (new.id is distinct from old.id and (new.is_dar_enabled is true or new.dar_owns_hours_from is not null)))
    execute function public.detachments_dar_needs_post();
  -- CREATE CONSTRAINT TRIGGER has no OR REPLACE: drop it if present (a re-apply), then create it
  drop trigger if exists zz_detachments_dar_needs_post_ins_trg on public.detachments;
  create constraint trigger zz_detachments_dar_needs_post_ins_trg
    after insert on public.detachments
    deferrable initially deferred
    for each row
    when (new.is_dar_enabled is true or new.dar_owns_hours_from is not null)
    execute function public.detachments_dar_needs_post();
  drop trigger if exists zz_detachment_posts_keep_one_for_dar_trg on public.detachment_posts;
  create constraint trigger zz_detachment_posts_keep_one_for_dar_trg
    after update on public.detachment_posts
    deferrable initially deferred
    for each row
    when (old.is_active is true and (new.is_active is not true or new.detachment_id is distinct from old.detachment_id))
    execute function public.detachment_posts_keep_one_for_dar();
  drop trigger if exists zz_detachment_posts_keep_one_for_dar_del_trg on public.detachment_posts;
  create constraint trigger zz_detachment_posts_keep_one_for_dar_del_trg
    after delete on public.detachment_posts
    deferrable initially deferred
    for each row
    when (old.is_active is true)
    execute function public.detachment_posts_keep_one_for_dar();
end
$trg$;

-- Postconditions, all problems reported at once: the four triggers are installed, enabled, conditional and bound; both functions are SECURITY DEFINER with search_path "" and refuse a transaction that is not
-- READ COMMITTED, B carries its lock_timeout, and no session role may execute either.
do $post$
declare
  v_problems text[] := '{}';
  v_def boolean;
  v_cfg text[];
  v_fn text;
  v_src text;
begin
  -- tgtype bits: 1 row, 2 before, 4 insert, 8 delete, 16 update
  if not exists (select 1 from pg_trigger t where t.tgrelid = 'public.detachments'::regclass and t.tgname = 'detachments_dar_needs_post_trg' and not t.tgisinternal
                   and t.tgenabled = 'O' and t.tgfoid = to_regprocedure('public.detachments_dar_needs_post()') and t.tgtype = 19 and t.tgqual is not null) then
    v_problems := array_append(v_problems, 'detachments_dar_needs_post_trg is missing, disabled, re-bound, unconditional, or not a BEFORE UPDATE row trigger');
  end if;
  if not exists (select 1 from pg_trigger t where t.tgrelid = 'public.detachments'::regclass and t.tgname = 'zz_detachments_dar_needs_post_ins_trg' and not t.tgisinternal
                   and t.tgenabled = 'O' and t.tgfoid = to_regprocedure('public.detachments_dar_needs_post()') and t.tgtype = 5 and t.tgqual is not null
                   and t.tgconstraint <> 0 and t.tgdeferrable and t.tginitdeferred) then
    v_problems := array_append(v_problems, 'zz_detachments_dar_needs_post_ins_trg is missing, disabled, re-bound, unconditional, or not a deferred AFTER INSERT row constraint trigger');
  end if;
  if not exists (select 1 from pg_trigger t where t.tgrelid = 'public.detachment_posts'::regclass and t.tgname = 'zz_detachment_posts_keep_one_for_dar_trg' and not t.tgisinternal
                   and t.tgenabled = 'O' and t.tgfoid = to_regprocedure('public.detachment_posts_keep_one_for_dar()') and t.tgtype = 17 and t.tgqual is not null
                   and t.tgconstraint <> 0 and t.tgdeferrable and t.tginitdeferred) then
    v_problems := array_append(v_problems, 'zz_detachment_posts_keep_one_for_dar_trg is missing, disabled, re-bound, unconditional, or not a deferred AFTER UPDATE row constraint trigger');
  end if;
  if not exists (select 1 from pg_trigger t where t.tgrelid = 'public.detachment_posts'::regclass and t.tgname = 'zz_detachment_posts_keep_one_for_dar_del_trg' and not t.tgisinternal
                   and t.tgenabled = 'O' and t.tgfoid = to_regprocedure('public.detachment_posts_keep_one_for_dar()') and t.tgtype = 9 and t.tgqual is not null
                   and t.tgconstraint <> 0 and t.tgdeferrable and t.tginitdeferred) then
    v_problems := array_append(v_problems, 'zz_detachment_posts_keep_one_for_dar_del_trg is missing, disabled, re-bound, unconditional, or not a deferred AFTER DELETE row constraint trigger');
  end if;
  foreach v_fn in array array['public.detachments_dar_needs_post()', 'public.detachment_posts_keep_one_for_dar()'] loop
    select p.prosecdef, p.proconfig, p.prosrc into v_def, v_cfg, v_src from pg_proc p where p.oid = to_regprocedure(v_fn);
    if strpos(coalesce(v_src, ''), 'current_setting(''transaction_isolation'') <> ''read committed''') = 0 then
      v_problems := array_append(v_problems, format('%s no longer refuses a transaction that is not READ COMMITTED', v_fn));
    end if;
    if v_def is not true or not coalesce('search_path=""' = any (v_cfg), false) then
      v_problems := array_append(v_problems, format('%s is not SECURITY DEFINER with search_path "" (%s)', v_fn, v_cfg));
    end if;
    if has_function_privilege('authenticated', v_fn, 'EXECUTE') or has_function_privilege('anon', v_fn, 'EXECUTE') or has_function_privilege('public', v_fn, 'EXECUTE') then
      v_problems := array_append(v_problems, format('%s is executable by a session role or PUBLIC', v_fn));
    end if;
  end loop;
  if not exists (select 1 from pg_proc p where p.oid = to_regprocedure('public.detachment_posts_keep_one_for_dar()') and 'lock_timeout=800ms' = any (p.proconfig)) then
    v_problems := array_append(v_problems, 'detachment_posts_keep_one_for_dar lost its 800ms lock_timeout');
  end if;
  if cardinality(v_problems) > 0 then
    raise exception 'dar_needs_active_post postconditions not met: %', array_to_string(v_problems, '; ');
  end if;
end
$post$;
