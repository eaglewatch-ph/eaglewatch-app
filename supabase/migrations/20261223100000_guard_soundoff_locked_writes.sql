-- supabase/migrations/20261223100000_guard_soundoff_locked_writes.sql
-- EW #2355 (plan ~/claude-notes/plans/2026-11-19-ew-bulk-trash-locked-delete-plan.md, Revisions 1-3). Per-guard LOCKED writes for guard sound-offs.
--
-- WHY. Trash (single, silent and bulk), edit / type change and super-admin Restore judged their right, the payroll-period lock and the DTR neighbours
-- from un-locked reads, then wrote in a separate statement. Two such writers on the SAME guard's rows each judge a neighbourhood that still holds the
-- other's row, both pass, and together re-anchor an End onto a closed payroll cell. The app keeps judging (lib/soundoff: edit-lock.ts anchoring is
-- NOT re-implemented in SQL); the DB now COMMITS under a per-guard lock that PINS everything the judgment read.
--
--   1. public.guard_soundoff_pin_check(...)           private helper (service_role only): row lock, snapshot pin, DTR-cell pin, period re-check, right re-check.
--   2. public.trash_guard_soundoff_locked(...)        soft-delete one row under the guard lock.
--   3. public.edit_guard_soundoff_locked(...)         patch one row (per-right allow-list) under the guard lock; the DMC un-confirm in the SAME transaction.
--   4. public.restore_guard_soundoff_locked(...)      super-admin Restore of one trashed row under the guard lock.
--   5. soundoff_delete_duplicate_copy / soundoff_keep_earliest_delete_rest / soundoff_delete_quick_repeats   RESTATED, guard-branch lock added at the top.
--   6. guard_soundoffs_period_backstop()               RESTATED: a session Start / End / day-off INSERT takes the guard lock first; a staff-filed End is period-checked.
--
-- CONTRACT (all RPCs: LANGUAGE plpgsql, SECURITY INVOKER, search_path pinned to '', lock_timeout 5s set local in the body; EXECUTE revoked from PUBLIC,
-- anon and authenticated, granted to service_role; they return jsonb {"status": ...}):
--   status   ok | gone | conflict | period_closed | unknown | refused
--   raises   55P03 lock_timeout and 40P01 deadlock (the app maps both to "busy"), 23505 one-day-off unique index (edit / restore), 22023 bad arguments or a
--            patch key the right may not set.
--   p_right  trash: admin | own-report | own-site;  edit: admin | super-admin | own-report | own-site | cover.  The period lock is DERIVED here (p_right <> 'admin' and <> 'super-admin'), never
--            sent. Re-verified UNDER the lock: admin = active profile + has_admin_tier_role(roles); super-admin (edit only, R2-B4: the duplicates retag, a super-admin tool) = active profile + the super_admin
--            role, with the admin right's patch keys and no period lock; own-report = the row's submitter AND NOT filed_on_behalf
--            (active); own-site = active sa / supervisor AND the row's store in actor_scope_detachment_ids(actor) (a trash also needs EVERY judged cell
--            there; for an End also its anchoring Start's store, as the app's own-site right requires, R2-B1); cover = active supervisor AND an unrevoked dar_supervisor_coverage row of the row's store covering its anchored date (R1-B4: a site
--            assignment or coverage revoked between the app's judgment and the lock is refused). Restore: an active super admin.
--   p_expected_row {guard_id, type, detachment_id, submitted_at, submitted_by, filed_on_behalf} of the target as judged; any difference => conflict. An edit form also sends the
--            shift and hours_rendered it LOADED (R6-B2): when those keys are present they are pinned too, so a correction that landed since the form opened is a conflict, never overwritten.
--   p_rows   the neighbourhood the app judged: [{id, type, submitted_at, detachment_id}]. The DB recomputes the window from the target's STORED submitted_at
--            at full microsecond precision, [t - 31 days, t + 2 days] inclusive, plus the latest live Start and the latest live End before it (order
--            submitted_at DESC, id DESC), live start / end rows only, and compares the sets (timestamps as timestamptz, so a PostgREST microsecond string
--            round-trips). Any difference => conflict. (The re-derive trigger rebuilds submitted_at +/- 2 days at microsecond precision.)
--   p_cells / p_dates  the DTR cells the app judged [{detachment_id, work_date}] and every date they touch. Every dtr_entries row of the guard on a
--            p_dates date that carries a NON-NULL detachment must be in p_cells, else conflict (a no-detachment cell is open by the owner rule).
--            With a period lock: a cell in a closed payroll period => period_closed; a cell whose detachment row is missing => unknown.
--   trash only (R1-B2 / B3): every live day-off of the guard on a p_dates date must be among p_cells (the re-derive replays it); a non-admin delete of a Start / End
--            whose NEXT live Start / End is an End more than 2 days later is 'unknown' (the re-anchored End's cell lies outside the trigger's rebuild window).
--   restore audit (R6-B4, R7-B7): the soundoff.restore audit_log row is written in the restore's own transaction (a lost response can no longer leave a committed restore unaudited); the app does not write a second one.
--            The app passes the request's client ip and user agent (p_ip, p_user_agent); an ip that is not a valid address is stored as NULL, never an abort.
--   edit patch keys: shift, hours_rendered, edit_reason_code, edit_reason_detail (any right); detachment_id (admin, super-admin, own-report); type (admin, super-admin). Any other
--            key, or a key the right may not set => 22023, nothing written. The server sets updated_at and last_edited_by.
--
-- LOCK ORDER (global, every writer that takes more than one):  per-SA advisory locks (sa_payroll_sa:<sa_id>, ascending)
--   -> per-guard advisory locks  pg_advisory_xact_lock(hashtextextended('guard_soundoff_guard:' || guard_id::text, 0))  (ascending)
--   -> row locks.
-- No UPDATE / DELETE trigger takes the guard lock (a BEFORE UPDATE trigger would invert it: the row lock is already held). The one trigger that takes it is the
-- BEFORE INSERT backstop, which holds no row lock of guard_soundoffs.
--
-- WHAT THE LOCK COVERS: the three delete paths, the edit paths, super-admin Restore, the three duplicates tools, and session Start / End / day-off INSERTs (R2-B2: a day-off is replayed by the re-derive, so it must not commit inside a locked delete).
-- BOUNDARY (stated, not fixed here): service-role INSERTs (the backstop skips them), super-admin Purge (a hard delete of an already-trashed row: the derive
-- trigger skips it), an OWN-REPORT End INSERT (submitGuardSoundoff does not refuse an End in a closed payroll period, and the backstop only judges a
-- staff-filed End) and admin edits of stores / assignments / payroll periods.
--
-- Restated from the LIVE bodies (read-only pg_get_functiondef on production 2026-11-19, md5 of the text, equal to the body this repo's migrations produce):
--   soundoff_delete_duplicate_copy(text,uuid,uuid)            f1246b72159dfa9034ec60db1c570911  (INVOKER, search_path=public, pg_temp)
--   soundoff_keep_earliest_delete_rest(text,uuid,uuid[],uuid)  4387031e491c933227753469242e5edb  (INVOKER, search_path=public, pg_temp)
--   soundoff_delete_quick_repeats(uuid[],uuid,integer)         25a2810f7edc97beede2d48042b1a847  (INVOKER, search_path=public, pg_temp)
--   guard_soundoffs_period_backstop()                          2674cd1b58771e25c7ad5bf3e07ec225  (DEFINER, search_path="")
-- Each restatement changes ONLY what is marked "-- #2355". Signatures, return types, search_path (h33) and grants are carried over unchanged.
--
-- #2355 round 1 additions: the End-insert backstop also refuses a staff-filed End whose anchored day its (terminated) store did not serve (R1-B3, 'soundoff_store_not_served'); trash writes its soft_delete audit row in its own transaction (R1-B9; new args p_actor_role, p_ip, p_user_agent, all defaulted); restore and the guard
-- duplicates tools re-check the row's guard after the lock (R1-B7: restore -> conflict, copy -> not_found, keep-earliest -> changed); the edit's un-confirm touches only a judged
-- cell (R1-B4); rederive_dtr_neighborhood also rebuilds the date each neighbouring End anchored to before the change, reconstructed from the changed row's id and OLD values (R1-B2, R3-B1, R4-B1, R4-F1; section 5b, with its trigger function). NOT repaired here (stated): DTR cells already left stale by
-- the old rebuild: finding them needs a production-sized scan and fixing them rewrites hours / confirmations in possibly closed periods, so it is a separate, owner-reviewed repair.
--
-- ROLLBACK of section 5b (R4): re-run the rederive_dtr_neighborhood body of 20260702190000_guard_soundoffs_soft_delete.sql section 2d (create it again with its (uuid, timestamptz) signature: the same SELECT DISTINCT over the anchored dates,
-- without the prior-anchor UNION), THEN the rederive_dtr_from_soundoff_change body of that file's section 3 (its calls take two arguments), THEN drop function public.rederive_dtr_neighborhood(uuid, timestamptz, uuid, text, timestamptz); grants as that file's end.
--
-- APPLY ORDER: this migration BEFORE the app that calls the RPCs. ROLLBACK ORDER: revert / redeploy the app first, THEN run the block below; a drop function
-- alone breaks the deployed deletes.
--
-- ROLLBACK (the prior bodies are the LIVE ones listed above):
--   drop function if exists public.restore_guard_soundoff_locked(uuid, uuid, text, text);
--   drop function if exists public.edit_guard_soundoff_locked(uuid, uuid, text, jsonb, jsonb, jsonb, jsonb, date[], date);
--   drop function if exists public.trash_guard_soundoff_locked(uuid, uuid, text, jsonb, jsonb, jsonb, date[], text, text, text);
--   drop function if exists public.guard_soundoff_pin_check(uuid, uuid, uuid, text, jsonb, jsonb, jsonb, date[]);
--   -- then re-run the four bodies below (CREATE OR REPLACE; grants are untouched by a replace):
--   CREATE OR REPLACE FUNCTION public.soundoff_delete_duplicate_copy(p_source text, p_id uuid, p_actor uuid)
--    RETURNS text
--    LANGUAGE plpgsql
--    SET search_path TO 'public', 'pg_temp'
--   AS $function$
--   declare
--     t record;
--     v_n integer;
--     v_locked uuid[];
--     v_codes text[];
--   begin
--     if p_actor is null then
--       raise exception 'soundoff_delete_duplicate_copy: p_actor is required';
--     end if;
--
--     if p_source = 'guard' then
--       select s.guard_id, s.type, s.shift,
--              case when s.type = 'day_off' then null else s.detachment_id end as det_key,
--              (s.submitted_at at time zone 'Asia/Manila')::date as pday
--         into t
--       from public.guard_soundoffs s where s.id = p_id and s.deleted_at is null;
--       if not found then return 'not_found'; end if;
--
--       select count(*), array_agg(l.id) into v_n, v_locked
--       from (
--         select r.id from public.guard_soundoffs r
--         where r.guard_id = t.guard_id and r.type = t.type and r.shift is not distinct from t.shift
--           and (case when r.type = 'day_off' then null else r.detachment_id end) is not distinct from t.det_key
--           and (r.submitted_at at time zone 'Asia/Manila')::date = t.pday
--           and r.deleted_at is null
--         order by r.id
--         for update
--       ) l;
--
--       -- The target itself may have been deleted while we waited for the lock.
--       if v_locked is null or not (p_id = any (v_locked)) then return 'not_found'; end if;
--       if v_n < 2 then return 'last_copy'; end if;
--
--       update public.guard_soundoffs set deleted_at = now(), deleted_by = p_actor
--       where id = p_id and deleted_at is null;
--       return 'deleted';
--
--     elsif p_source = 'sa' then
--       select s.sa_id, s.type, s.shift,
--              (s.submitted_at at time zone 'Asia/Manila')::date as pday
--         into t
--       from public.sa_soundoffs s where s.id = p_id and s.deleted_at is null;
--       if not found then return 'not_found'; end if;
--
--       -- The SA's lock BEFORE any row lock (the key submit_sa_payroll_dmc and the other SA writers take).
--       perform pg_advisory_xact_lock(hashtext('sa_payroll_sa:' || t.sa_id::text));
--
--       select count(*), array_agg(l.id) into v_n, v_locked
--       from (
--         select r.id from public.sa_soundoffs r
--         where r.sa_id = t.sa_id and r.type = t.type and r.shift is not distinct from t.shift
--           and (r.submitted_at at time zone 'Asia/Manila')::date = t.pday
--           and r.deleted_at is null
--         order by r.id
--         for update
--       ) l;
--
--       if v_locked is null or not (p_id = any (v_locked)) then return 'not_found'; end if;
--       if v_n < 2 then return 'last_copy'; end if;
--
--       -- Interchangeability under the lock (the group query above already guarantees SA / type / shift / PHT day; same-day is NOT "copy":
--       -- Start 08:00, End 12:00, Start 16:00 are all legitimate). Deleting this row is safe only when SOME other row of the group stands in
--       -- for it: no live row of the opposite pairing type lies between the two, instants INCLUDED (compared rows are of one type, so
--       -- an inclusive bound never catches a compared row; an opposite-type row TIED with one of them is caught). Copies with nothing of the
--       -- other type around them pass.
--       if t.type in ('start', 'end') and not exists (
--            select 1
--            from public.sa_soundoffs me, public.sa_soundoffs c
--            where me.id = p_id and c.id = any (v_locked) and c.id <> p_id
--              and not exists (select 1 from public.sa_soundoffs o
--                              where o.sa_id = t.sa_id and o.deleted_at is null
--                                and o.type = case t.type when 'start' then 'end' else 'start' end
--                                and o.submitted_at >= least(c.submitted_at, me.submitted_at)
--                                and o.submitted_at <= greatest(c.submitted_at, me.submitted_at))) then
--         raise exception 'sa_duplicate_not_interchangeable' using errcode = 'P0001';
--       end if;
--
--       -- Padded settled rule UNDER the lock: deleting a row of a settled period (or its pad zone) changes pay.
--       v_codes := public.sa_correction_settled_periods(t.sa_id, array(select r.submitted_at from public.sa_soundoffs r where r.id = p_id));
--       if v_codes is not null then
--         raise exception 'sa_settled_window' using errcode = 'P0001', detail = array_to_string(v_codes, ',');
--       end if;
--
--       update public.sa_soundoffs set deleted_at = now(), deleted_by = p_actor
--       where id = p_id and deleted_at is null;
--       return 'deleted';
--     end if;
--
--     raise exception 'soundoff_delete_duplicate_copy: p_source must be guard or sa';
--   end
--   $function$
--
--   CREATE OR REPLACE FUNCTION public.soundoff_keep_earliest_delete_rest(p_source text, p_keep_id uuid, p_delete_ids uuid[], p_actor uuid)
--    RETURNS jsonb
--    LANGUAGE plpgsql
--    SET search_path TO 'public', 'pg_temp'
--   AS $function$
--   declare
--     t record;
--     v_earliest uuid;
--     v_locked uuid[];
--     v_edited uuid[];
--     v_deleted uuid[];
--     v_skipped uuid[] := '{}';
--     v_del_ts timestamptz[];
--     v_codes text[];
--   begin
--     if p_actor is null then
--       raise exception 'soundoff_keep_earliest_delete_rest: p_actor is required';
--     end if;
--     if p_source is distinct from 'guard' and p_source is distinct from 'sa' then
--       raise exception 'soundoff_keep_earliest_delete_rest: p_source must be guard or sa';
--     end if;
--
--     if p_source = 'guard' then
--       select s.guard_id, s.type, s.shift,
--              case when s.type = 'day_off' then null else s.detachment_id end as det_key,
--              (s.submitted_at at time zone 'Asia/Manila')::date as pday
--         into t
--       from public.guard_soundoffs s where s.id = p_keep_id and s.deleted_at is null;
--       if not found then
--         return jsonb_build_object('status', 'not_found');
--       end if;
--
--       -- Lock and measure in ONE statement: every figure describes the locked rows.
--       select (array_agg(l.id order by l.submitted_at, l.id))[1],
--              array_agg(l.id),
--              coalesce(array_agg(l.id) filter (where l.last_edited_by is not null), '{}')
--         into v_earliest, v_locked, v_edited
--       from (
--         select r.id, r.submitted_at, r.last_edited_by from public.guard_soundoffs r
--         where r.guard_id = t.guard_id and r.type = t.type and r.shift is not distinct from t.shift
--           and (case when r.type = 'day_off' then null else r.detachment_id end) is not distinct from t.det_key
--           and (r.submitted_at at time zone 'Asia/Manila')::date = t.pday
--           and r.deleted_at is null
--         order by r.id
--         for update
--       ) l;
--
--       -- The keeper itself may have been deleted while we waited for the lock.
--       if v_locked is null or not (p_keep_id = any (v_locked)) then
--         return jsonb_build_object('status', 'not_found');
--       end if;
--       if v_earliest <> p_keep_id then
--         return jsonb_build_object('status', 'changed');
--       end if;
--
--       with u as (
--         update public.guard_soundoffs r
--            set deleted_at = now(), deleted_by = p_actor
--          where r.id = any (v_locked)
--            and r.id = any (coalesce(p_delete_ids, '{}'))
--            and r.id <> p_keep_id
--            and r.last_edited_by is null
--            and r.deleted_at is null
--         returning r.id
--       )
--       select coalesce(array_agg(u.id), '{}') into v_deleted from u;
--
--     else
--       select s.sa_id, s.type, s.shift,
--              (s.submitted_at at time zone 'Asia/Manila')::date as pday
--         into t
--       from public.sa_soundoffs s where s.id = p_keep_id and s.deleted_at is null;
--       if not found then
--         return jsonb_build_object('status', 'not_found');
--       end if;
--
--       -- The SA's lock BEFORE any row lock. Every row this call can delete sits in the keeper's group, so it is one SA.
--       perform pg_advisory_xact_lock(hashtext('sa_payroll_sa:' || t.sa_id::text));
--
--       select (array_agg(l.id order by l.submitted_at, l.id))[1],
--              array_agg(l.id),
--              coalesce(array_agg(l.id) filter (where l.last_edited_by is not null), '{}')
--         into v_earliest, v_locked, v_edited
--       from (
--         select r.id, r.submitted_at, r.last_edited_by from public.sa_soundoffs r
--         where r.sa_id = t.sa_id and r.type = t.type and r.shift is not distinct from t.shift
--           and (r.submitted_at at time zone 'Asia/Manila')::date = t.pday
--           and r.deleted_at is null
--         order by r.id
--         for update
--       ) l;
--
--       if v_locked is null or not (p_keep_id = any (v_locked)) then
--         return jsonb_build_object('status', 'not_found');
--       end if;
--       if v_earliest <> p_keep_id then
--         return jsonb_build_object('status', 'changed');
--       end if;
--
--       -- The rows that would go (locked now), exact copies of the keeper's group. Padded settled rule UNDER the lock: raise only when
--       -- something would actually be deleted.
--       -- A row that is NOT interchangeable with the keeper (a live opposite-type row lies between them, instants included: Start 08:00, End 12:00,
--       -- Start 16:00) is a real second duty, not a copy: it is skipped and reported, never deleted.
--       select coalesce(array_agg(r.id), '{}') into v_skipped
--       from public.sa_soundoffs r
--       where r.id = any (v_locked) and r.id = any (coalesce(p_delete_ids, '{}')) and r.id <> p_keep_id
--         and r.last_edited_by is null and r.deleted_at is null
--         and r.sa_id = t.sa_id and r.type = t.type and (r.submitted_at at time zone 'Asia/Manila')::date = t.pday
--         and exists (select 1 from public.sa_soundoffs kp, public.sa_soundoffs o
--                     where kp.id = p_keep_id and o.sa_id = r.sa_id and o.deleted_at is null
--                       and o.type = case r.type when 'start' then 'end' when 'end' then 'start' end
--                       and o.submitted_at >= least(kp.submitted_at, r.submitted_at) and o.submitted_at <= greatest(kp.submitted_at, r.submitted_at));
--       select coalesce(array_agg(r.submitted_at), '{}') into v_del_ts
--       from public.sa_soundoffs r
--       where r.id = any (v_locked) and r.id = any (coalesce(p_delete_ids, '{}')) and r.id <> p_keep_id
--         and r.last_edited_by is null and r.deleted_at is null
--         and r.sa_id = t.sa_id and r.type = t.type and (r.submitted_at at time zone 'Asia/Manila')::date = t.pday
--         and not (r.id = any (v_skipped));
--       if cardinality(v_del_ts) > 0 then
--         v_codes := public.sa_correction_settled_periods(t.sa_id, v_del_ts);
--         if v_codes is not null then
--           raise exception 'sa_settled_window' using errcode = 'P0001', detail = array_to_string(v_codes, ',');
--         end if;
--       end if;
--
--       with u as (
--         update public.sa_soundoffs r
--            set deleted_at = now(), deleted_by = p_actor
--          where r.id = any (v_locked)
--            and r.id = any (coalesce(p_delete_ids, '{}'))
--            and r.id <> p_keep_id
--            and r.last_edited_by is null
--            and r.deleted_at is null
--            and r.sa_id = t.sa_id
--            and r.type = t.type
--            and (r.submitted_at at time zone 'Asia/Manila')::date = t.pday
--            and not (r.id = any (v_skipped))
--         returning r.id
--       )
--       select coalesce(array_agg(u.id), '{}') into v_deleted from u;
--     end if;
--
--     return jsonb_build_object(
--       'status', 'ok',
--       'kept_id', p_keep_id,
--       'deleted_ids', to_jsonb(v_deleted),
--       'skipped_edited_ids', to_jsonb(array(
--         select e from unnest(v_edited) e where e = any (coalesce(p_delete_ids, '{}')) and e <> p_keep_id
--       )),
--       'skipped_not_interchangeable_ids', to_jsonb(v_skipped)
--     );
--   end
--   $function$
--
--   CREATE OR REPLACE FUNCTION public.soundoff_delete_quick_repeats(p_delete_ids uuid[], p_actor uuid, p_max_gap_seconds integer DEFAULT 60)
--    RETURNS TABLE(source text, deleted_id uuid, kept_id uuid)
--    LANGUAGE plpgsql
--    SET search_path TO 'public', 'pg_temp'
--   AS $function$
--   #variable_conflict use_column
--   declare
--     k record;
--     v_n integer;
--     v_gap integer;
--     v_edited boolean;
--     v_keep uuid;
--     v_locked uuid[];
--     v_sa_ids uuid[];
--     v_sa uuid;
--     v_del_ts timestamptz[];
--     v_codes text[];
--   begin
--     if p_actor is null then
--       raise exception 'soundoff_delete_quick_repeats: p_actor is required';
--     end if;
--     if p_max_gap_seconds is null or p_max_gap_seconds < 1 or p_max_gap_seconds > 300 then
--       raise exception 'soundoff_delete_quick_repeats: p_max_gap_seconds must be 1..300';
--     end if;
--     if p_delete_ids is null or cardinality(p_delete_ids) = 0 then
--       return;
--     end if;
--
--     -- The SAs whose rows this call may delete (a plain read), and their per-SA advisory locks, ascending by sa_id, BEFORE any row lock of
--     -- either table: the guard loop below locks guard_soundoffs rows, and an SA lock requested after that would invert the order of every
--     -- other writer [F8]. One lock per distinct SA, not per id.
--     select coalesce(array_agg(x.sa_id order by x.sa_id), '{}') into v_sa_ids
--     from (select distinct s.sa_id from public.sa_soundoffs s
--           where s.id = any (p_delete_ids) and s.deleted_at is null) x;
--     foreach v_sa in array v_sa_ids loop
--       perform pg_advisory_xact_lock(hashtext('sa_payroll_sa:' || v_sa::text));
--     end loop;
--
--     for k in
--       select distinct s.guard_id, s.type, s.shift,
--              case when s.type = 'day_off' then null else s.detachment_id end as det_key,
--              (s.submitted_at at time zone 'Asia/Manila')::date as pday
--       from public.guard_soundoffs s
--       where s.id = any (p_delete_ids) and s.deleted_at is null
--     loop
--       -- Lock and measure in ONE statement: every figure below describes exactly
--       -- the locked rows.
--       select count(*),
--              extract(epoch from max(l.submitted_at) - min(l.submitted_at))::integer,
--              bool_or(l.last_edited_by is not null),
--              (array_agg(l.id order by (l.photo_url is not null) desc,
--                                       (l.latitude is not null and l.longitude is not null) desc,
--                                       l.submitted_at, l.id))[1],
--              array_agg(l.id)
--         into v_n, v_gap, v_edited, v_keep, v_locked
--       from (
--         select r.id, r.submitted_at, r.photo_url, r.latitude, r.longitude, r.last_edited_by
--         from public.guard_soundoffs r
--         where r.guard_id = k.guard_id and r.type = k.type and r.shift is not distinct from k.shift
--           and (case when r.type = 'day_off' then null else r.detachment_id end) is not distinct from k.det_key
--           and (r.submitted_at at time zone 'Asia/Manila')::date = k.pday
--           and r.deleted_at is null
--         order by r.id
--         for update
--       ) l;
--
--       continue when v_n < 2 or v_gap >= p_max_gap_seconds or v_edited;
--
--       return query
--         with u as (
--           update public.guard_soundoffs r
--              set deleted_at = now(), deleted_by = p_actor
--            where r.id = any (v_locked)
--              and r.id = any (p_delete_ids)
--              and r.id <> v_keep
--              and r.deleted_at is null
--           returning r.id
--         )
--         select 'guard'::text, u.id, v_keep from u;
--     end loop;
--
--     for k in
--       select distinct s.sa_id, s.type, s.shift,
--              (s.submitted_at at time zone 'Asia/Manila')::date as pday
--       from public.sa_soundoffs s
--       where s.id = any (p_delete_ids) and s.deleted_at is null
--     loop
--       -- Re-validation after the locks: a row that moved to an SA whose lock this call does not hold is skipped, never locked.
--       continue when not (k.sa_id = any (v_sa_ids));
--
--       select count(*),
--              extract(epoch from max(l.submitted_at) - min(l.submitted_at))::integer,
--              bool_or(l.last_edited_by is not null),
--              (array_agg(l.id order by (l.photo_url is not null) desc,
--                                       (l.latitude is not null and l.longitude is not null) desc,
--                                       l.submitted_at, l.id))[1],
--              array_agg(l.id)
--         into v_n, v_gap, v_edited, v_keep, v_locked
--       from (
--         select r.id, r.submitted_at, r.photo_url, r.latitude, r.longitude, r.last_edited_by
--         from public.sa_soundoffs r
--         where r.sa_id = k.sa_id and r.type = k.type and r.shift is not distinct from k.shift
--           and (r.submitted_at at time zone 'Asia/Manila')::date = k.pday
--           and r.deleted_at is null
--         order by r.id
--         for update
--       ) l;
--
--       continue when v_n < 2 or v_gap >= p_max_gap_seconds or v_edited;
--
--       -- The rows that would go (locked now): exact copies of the group they were judged in. A SETTLED SA's rows (padded rule, any window
--       -- they touch) are skipped: not deleted, not returned (the action reports them as skipped).
--       select coalesce(array_agg(r.submitted_at), '{}') into v_del_ts
--       from public.sa_soundoffs r
--       where r.id = any (v_locked) and r.id = any (p_delete_ids) and r.id <> v_keep and r.deleted_at is null
--         and r.sa_id = k.sa_id and r.type = k.type and (r.submitted_at at time zone 'Asia/Manila')::date = k.pday
--         -- interchangeable with the keeper: no live row of the opposite pairing type lies between them, instants INCLUDED (a Start/End/Start inside the
--         -- gap is a real sequence, not a copy; deleting its second Start would orphan the End)
--         and not exists (select 1 from public.sa_soundoffs kp, public.sa_soundoffs o
--                       where kp.id = v_keep and o.sa_id = r.sa_id and o.deleted_at is null
--                         and o.type = case r.type when 'start' then 'end' when 'end' then 'start' end
--                         and o.submitted_at >= least(kp.submitted_at, r.submitted_at) and o.submitted_at <= greatest(kp.submitted_at, r.submitted_at));
--       continue when cardinality(v_del_ts) = 0;
--       v_codes := public.sa_correction_settled_periods(k.sa_id, v_del_ts);
--       continue when v_codes is not null;
--
--       return query
--         with u as (
--           update public.sa_soundoffs r
--              set deleted_at = now(), deleted_by = p_actor
--            where r.id = any (v_locked)
--              and r.id = any (p_delete_ids)
--              and r.id <> v_keep
--              and r.deleted_at is null
--              and r.sa_id = k.sa_id
--              and r.type = k.type
--              and (r.submitted_at at time zone 'Asia/Manila')::date = k.pday
--              and not exists (select 1 from public.sa_soundoffs kp, public.sa_soundoffs o
--                       where kp.id = v_keep and o.sa_id = r.sa_id and o.deleted_at is null
--                         and o.type = case r.type when 'start' then 'end' when 'end' then 'start' end
--                         and o.submitted_at >= least(kp.submitted_at, r.submitted_at) and o.submitted_at <= greatest(kp.submitted_at, r.submitted_at))
--           returning r.id
--         )
--         select 'sa'::text, u.id, v_keep from u;
--     end loop;
--   end
--   $function$
--
--   CREATE OR REPLACE FUNCTION public.guard_soundoffs_period_backstop()
--    RETURNS trigger
--    LANGUAGE plpgsql
--    SECURITY DEFINER
--    SET search_path TO ''
--   AS $function$
--   declare
--     v_work_date date;
--   begin
--     if auth.uid() is null or coalesce(auth.role(), '') = 'service_role' then
--       return new;
--     end if;
--     if not new.filed_on_behalf or new.type not in ('start', 'day_off') or new.detachment_id is null then
--       return new;
--     end if;
--     if (select public.is_admin_tier()) then
--       return new;
--     end if;
--     v_work_date := (new.submitted_at at time zone 'Asia/Manila')::date;
--     if exists (select 1
--                  from public.detachments d
--                  join public.payroll_periods p on p.batch_id = d.batch_id
--                 where d.id = new.detachment_id
--                   and p.status = 'closed'
--                   and v_work_date between p.start_date and p.end_date) then
--       raise exception 'soundoff_period_closed';
--     end if;
--     return new;
--   end;
--   $function$

set local lock_timeout = '5s';

-- BEGIN LOCKED WRITES
-- admin-tier-ok: guard_soundoff_pin_check — 'admin' is the p_right LABEL of the contract, not a role check; the admin tier itself is has_admin_tier_role(profiles.roles)
-- admin-tier-ok: trash_guard_soundoff_locked — 'admin' is a p_right label; the tier check lives in guard_soundoff_pin_check (has_admin_tier_role)
-- admin-tier-ok: edit_guard_soundoff_locked — 'admin' is a p_right label; the tier check lives in guard_soundoff_pin_check (has_admin_tier_role)
-- 1. The private pin helper. The caller has ALREADY taken the guard lock. Returns the status text; 'ok' means every pin holds and the right is still valid.
--    EXECUTE: service_role only (it takes a caller-supplied actor and right, so it must never be reachable by a session).
create or replace function public.guard_soundoff_pin_check(
  p_guard uuid, p_id uuid, p_actor uuid, p_right text,
  p_expected_row jsonb, p_rows jsonb, p_cells jsonb, p_dates date[])
returns text
language plpgsql
security invoker
set search_path = ''
as $$
declare
  v_t    record;
  v_prof record;
  v_ok   boolean;
  v_from timestamptz;
  v_to   timestamptz;
  v_diff boolean;
  v_found boolean;
  v_anchor_out boolean;
begin
  if p_guard is null or p_id is null or p_actor is null or p_right is null or p_expected_row is null or p_rows is null or p_cells is null
     or p_dates is null or p_right not in ('admin', 'super-admin', 'own-report', 'own-site', 'cover')
     or jsonb_typeof(p_expected_row) <> 'object' or jsonb_typeof(p_rows) <> 'array' or jsonb_typeof(p_cells) <> 'array' then
    raise exception 'guard_soundoff_pin_check: bad arguments' using errcode = '22023';
  end if;

  -- the target, locked: gone / already trashed, or not what was judged
  select s.guard_id, s.type, s.detachment_id, s.submitted_at, s.submitted_by, s.filed_on_behalf, s.deleted_at, s.shift, s.hours_rendered
    into v_t from public.guard_soundoffs s where s.id = p_id for update;
  if not found or v_t.deleted_at is not null then
    return 'gone';
  end if;
  if v_t.guard_id is distinct from p_guard
     or v_t.guard_id is distinct from nullif(p_expected_row ->> 'guard_id', '')::uuid
     or v_t.type is distinct from (p_expected_row ->> 'type')
     or v_t.detachment_id is distinct from nullif(p_expected_row ->> 'detachment_id', '')::uuid
     or v_t.submitted_at is distinct from (p_expected_row ->> 'submitted_at')::timestamptz
     or v_t.submitted_by is distinct from nullif(p_expected_row ->> 'submitted_by', '')::uuid
     or v_t.filed_on_behalf is distinct from (p_expected_row ->> 'filed_on_behalf')::boolean
     -- #2355 R6-B2: the shift / hours an edit form loaded, pinned only when the caller sent them
     or (p_expected_row ? 'shift' and v_t.shift is distinct from (p_expected_row ->> 'shift'))
     or (p_expected_row ? 'hours_rendered' and v_t.hours_rendered is distinct from nullif(p_expected_row ->> 'hours_rendered', '')::numeric) then
    return 'conflict';
  end if;

  -- the right, re-verified under the lock (the row now equals what was judged, so v_t is the truth)
  select pr.status, pr.roles into v_prof from public.profiles pr where pr.id = p_actor;
  v_ok := found and v_prof.status = 'active' and case p_right
    when 'admin' then public.has_admin_tier_role(v_prof.roles)
    when 'super-admin' then 'super_admin' = any (coalesce(v_prof.roles, '{}'::text[]))
    when 'own-report' then v_t.submitted_by = p_actor and v_t.filed_on_behalf is false
    when 'own-site' then coalesce(v_prof.roles, '{}'::text[]) && array['sa', 'supervisor']::text[]
    when 'cover' then coalesce(v_prof.roles, '{}'::text[]) && array['supervisor']::text[]
    else false
  end;
  if v_ok is not true then
    return 'refused';
  end if;
  -- #2355 R1-B4: the site / coverage right the app judged is re-read here, under the lock, for the explicit actor
  if p_right = 'own-site' then
    if v_t.detachment_id is null or not (v_t.detachment_id = any (public.actor_scope_detachment_ids(p_actor))) then
      return 'refused';
    end if;
    -- #2355 R2-B1: an End's own-site right also needs the store of the Start it anchors to (the app's soundoffWriteRight); derived as soundoff_work_date does,
    -- strict on both sides. No anchoring Start = the End anchors to itself, which the check above already covered.
    if v_t.type = 'end' then
      -- #2355 R4-B1 (replaces the R3-B2 tie-break): ONE rule, no tie-break. The anchoring instant is the latest live Start strictly before the End; if ANY live Start
      -- at that instant has a store outside the actor's scope, refuse. (The app's loaders keep a different tied row inside and outside the 31-day window, so no
      -- single tied row can be the truth; refusing on any keeps this recheck fail-closed whichever row the app judged.)
      select true, bool_or(s.detachment_id is null or not (s.detachment_id = any (public.actor_scope_detachment_ids(p_actor)))) into v_found, v_anchor_out
        from public.guard_soundoffs s
       where s.guard_id = v_t.guard_id and s.type = 'start' and s.deleted_at is null and s.submitted_at < v_t.submitted_at
         and not exists (select 1 from public.guard_soundoffs e
                          where e.guard_id = v_t.guard_id and e.type = 'end' and e.deleted_at is null
                            and e.submitted_at > s.submitted_at and e.submitted_at < v_t.submitted_at)
       group by s.submitted_at
       order by s.submitted_at desc
       limit 1;
      if v_found is true and v_anchor_out is true then
        return 'refused';
      end if;
    end if;
  elsif p_right = 'cover' then
    if v_t.detachment_id is null or not exists (
      select 1 from public.dar_supervisor_coverage c
        join public.employees e on e.id = c.covering_employee_id
       where c.detachment_id = v_t.detachment_id and c.revoked_at is null
         and public.soundoff_work_date(v_t.guard_id, v_t.type, v_t.submitted_at) between c.covering_from and coalesce(c.covering_until, 'infinity'::date)
         and (p_actor = e.user_id or p_actor = any (e.linked_user_ids))
    ) then
      return 'refused';
    end if;
  end if;

  -- the neighbourhood pin: the window is computed HERE from the stored microsecond timestamp
  v_from := v_t.submitted_at - interval '31 days';
  v_to   := v_t.submitted_at + interval '2 days';
  with live as (
    select s.id, s.type, s.submitted_at, s.detachment_id
      from public.guard_soundoffs s
     where s.guard_id = p_guard and s.deleted_at is null and s.type in ('start', 'end')
       and s.submitted_at between v_from and v_to
    union all
    (select s.id, s.type, s.submitted_at, s.detachment_id
       from public.guard_soundoffs s
      where s.guard_id = p_guard and s.deleted_at is null and s.type = 'start' and s.submitted_at < v_from
      order by s.submitted_at desc, s.id desc limit 1)
    union all
    (select s.id, s.type, s.submitted_at, s.detachment_id
       from public.guard_soundoffs s
      where s.guard_id = p_guard and s.deleted_at is null and s.type = 'end' and s.submitted_at < v_from
      order by s.submitted_at desc, s.id desc limit 1)
  ), judged as (
    select (e ->> 'id')::uuid as id, e ->> 'type' as type, (e ->> 'submitted_at')::timestamptz as submitted_at,
           nullif(e ->> 'detachment_id', '')::uuid as detachment_id
      from jsonb_array_elements(p_rows) e
  )
  select exists (
    select 1 from (
      (select * from judged except select * from live)
      union all
      (select * from live except select * from judged)
    ) d
  ) into v_diff;
  if v_diff then
    return 'conflict';
  end if;

  -- the DTR-cell pin: a cell with a detachment on a touched date that the app did not judge
  if exists (
    select 1 from public.dtr_entries d
     where d.guard_id = p_guard and d.work_date = any (p_dates) and d.detachment_id is not null
       and not exists (select 1 from jsonb_array_elements(p_cells) c
                        where nullif(c ->> 'detachment_id', '')::uuid = d.detachment_id and (c ->> 'work_date')::date = d.work_date)
  ) then
    return 'conflict';
  end if;

  -- the payroll-period lock (every right but the admin tier). Same predicate as guard_soundoffs_period_backstop and lib/dtr-scope periodLockState.
  if p_right <> 'admin' and p_right <> 'super-admin' then
    if exists (
      select 1 from jsonb_array_elements(p_cells) c
        join public.detachments d on d.id = nullif(c ->> 'detachment_id', '')::uuid
        join public.payroll_periods pp on pp.batch_id = d.batch_id
       where pp.status = 'closed' and (c ->> 'work_date')::date between pp.start_date and pp.end_date
    ) then
      return 'period_closed';
    end if;
    if exists (
      select 1 from jsonb_array_elements(p_cells) c
       where not exists (select 1 from public.detachments d where d.id = nullif(c ->> 'detachment_id', '')::uuid)
    ) then
      return 'unknown';
    end if;
  end if;

  return 'ok';
end
$$;

-- 2. Trash one row.
create or replace function public.trash_guard_soundoff_locked(
  p_actor uuid, p_id uuid, p_right text, p_expected_row jsonb, p_rows jsonb, p_cells jsonb, p_dates date[],
  p_actor_role text default null, p_ip text default null, p_user_agent text default null)
returns jsonb
language plpgsql
security invoker
set search_path = ''
as $$
declare
  v_guard  uuid;
  v_status text;
  v_n      integer;
  v_type   text;
  v_at     timestamptz;
  v_next_at   timestamptz;
  v_det    uuid;
  v_email  text;
  v_ip     text;
begin
  if p_actor is null or p_id is null or p_right is null or p_expected_row is null or p_rows is null or p_cells is null or p_dates is null
     or p_right not in ('admin', 'own-report', 'own-site') then
    raise exception 'trash_guard_soundoff_locked: bad arguments' using errcode = '22023';
  end if;
  set local lock_timeout = '5s';

  select s.guard_id, s.type, s.submitted_at, s.detachment_id into v_guard, v_type, v_at, v_det from public.guard_soundoffs s where s.id = p_id;
  if v_guard is null then
    return jsonb_build_object('status', 'gone');
  end if;
  -- The per-guard lock FIRST (after any SA lock, before any row lock): see the header.
  perform pg_advisory_xact_lock(hashtextextended('guard_soundoff_guard:' || v_guard::text, 0));

  v_status := public.guard_soundoff_pin_check(v_guard, p_id, p_actor, p_right, p_expected_row, p_rows, p_cells, p_dates);
  if v_status <> 'ok' then
    return jsonb_build_object('status', v_status);
  end if;

  -- #2355 R1-B4: an own-site delete rewrites only cells at stores still in the actor's scope (re-read under the lock)
  if p_right = 'own-site' and exists (
    select 1 from jsonb_array_elements(p_cells) c
     where not (nullif(c ->> 'detachment_id', '')::uuid = any (public.actor_scope_detachment_ids(p_actor)))
  ) then
    return jsonb_build_object('status', 'refused');
  end if;
  -- #2355 R1-B2: rederive_dtr_cell replays EVERY live row anchored to a rebuilt date, day-offs included: a day-off the app did not judge
  -- (its store's site right and payroll period) would be written by this delete
  if exists (
    select 1 from public.guard_soundoffs o
     where o.guard_id = v_guard and o.type = 'day_off' and o.deleted_at is null and o.detachment_id is not null
       and (o.submitted_at at time zone 'Asia/Manila')::date = any (p_dates)
       and not exists (select 1 from jsonb_array_elements(p_cells) c
                        where nullif(c ->> 'detachment_id', '')::uuid = o.detachment_id
                          and (c ->> 'work_date')::date = (o.submitted_at at time zone 'Asia/Manila')::date)
  ) then
    return jsonb_build_object('status', 'conflict');
  end if;
  -- #2355 R1-B3: when the next live Start / End after the target is an End more than 2 days later, the delete re-anchors that End, but the
  -- re-derive trigger rebuilds only +/- 2 days: its new cell would be neither judged nor rebuilt. Fail closed for every non-admin.
  -- #2355 R2-B3: strictly later only (soundoff_work_date is strict both ways: an End at the target's own instant neither anchors to it nor closes it, so a
  -- later End still depends on it); a tie never hides the End behind it.
  if p_right <> 'admin' and v_type in ('start', 'end') then
    -- #2355 R3-B1: judged by the first later INSTANT, not one row of it: a Start tied with an End there must not hide the End (it still anchors to the target)
    select o.submitted_at into v_next_at
      from public.guard_soundoffs o
     where o.guard_id = v_guard and o.deleted_at is null and o.type in ('start', 'end') and o.submitted_at > v_at
     order by o.submitted_at limit 1;
    if v_next_at is not null and v_next_at > v_at + interval '2 days' and exists (
      select 1 from public.guard_soundoffs o
       where o.guard_id = v_guard and o.deleted_at is null and o.type = 'end' and o.submitted_at = v_next_at) then
      return jsonb_build_object('status', 'unknown');
    end if;
  end if;

  -- the existing DTR re-derive trigger runs inside this transaction, under the lock
  update public.guard_soundoffs s set deleted_at = now(), deleted_by = p_actor where s.id = p_id and s.deleted_at is null;
  get diagnostics v_n = row_count;
  if v_n <> 1 then
    raise exception 'trash_guard_soundoff_locked: wrote % rows, rolled back', v_n;
  end if;
  -- #2355 R1-B9: the soft_delete audit row commits WITH the delete (as the restore's does), so a lost response that the app recovers from a re-read can never audit one
  -- deletion twice; the app writes none. Shape = lib/audit-log logAuditEvent (actor email / role label as the app resolves them, the request's ip / user agent as arguments;
  -- a malformed ip is NULL, never an abort).
  select lower(pr.email) into v_email from public.profiles pr where pr.id = p_actor;
  begin
    v_ip := host(nullif(btrim(p_ip), '')::inet);
  exception when others then
    v_ip := null;
  end;
  insert into public.audit_log (actor_id, actor_email, actor_role, action, resource_type, resource_id, ip, user_agent, metadata)
  values (p_actor, v_email, coalesce(nullif(p_actor_role, ''), 'system'), 'soundoff.soft_delete', 'guard_soundoffs', p_id::text, v_ip, nullif(p_user_agent, ''),
          jsonb_build_object('count', 1, 'ids', jsonb_build_array(p_id), 'guard_id', v_guard, 'detachment_id', v_det));
  return jsonb_build_object('status', 'ok');
end
$$;

-- 3. Edit one row.
create or replace function public.edit_guard_soundoff_locked(
  p_actor uuid, p_id uuid, p_right text, p_patch jsonb, p_expected_row jsonb, p_rows jsonb, p_cells jsonb, p_dates date[], p_unconfirm_date date)
returns jsonb
language plpgsql
security invoker
set search_path = ''
as $$
declare
  v_guard  uuid;
  v_status text;
  v_key    text;
  v_n      integer;
begin
  if p_actor is null or p_id is null or p_right is null or p_patch is null or p_expected_row is null or p_rows is null or p_cells is null
     or p_dates is null or p_right not in ('admin', 'super-admin', 'own-report', 'own-site', 'cover')
     or jsonb_typeof(p_patch) <> 'object' or p_patch = '{}'::jsonb then
    raise exception 'edit_guard_soundoff_locked: bad arguments' using errcode = '22023';
  end if;
  -- the allow-list per right, BEFORE any lock: nothing a right may not set ever reaches the UPDATE
  for v_key in select jsonb_object_keys(p_patch) loop
    if v_key not in ('type', 'detachment_id', 'shift', 'hours_rendered', 'edit_reason_code', 'edit_reason_detail')
       or (v_key = 'type' and p_right not in ('admin', 'super-admin'))
       or (v_key = 'detachment_id' and p_right not in ('admin', 'super-admin', 'own-report')) then
      raise exception 'edit_guard_soundoff_locked: patch key not allowed for this right' using errcode = '22023';
    end if;
  end loop;
  set local lock_timeout = '5s';

  select s.guard_id into v_guard from public.guard_soundoffs s where s.id = p_id;
  if v_guard is null then
    return jsonb_build_object('status', 'gone');
  end if;
  perform pg_advisory_xact_lock(hashtextextended('guard_soundoff_guard:' || v_guard::text, 0));

  v_status := public.guard_soundoff_pin_check(v_guard, p_id, p_actor, p_right, p_expected_row, p_rows, p_cells, p_dates);
  if v_status <> 'ok' then
    return jsonb_build_object('status', v_status);
  end if;

  update public.guard_soundoffs s set
    type               = case when p_patch ? 'type' then p_patch ->> 'type' else s.type end,
    detachment_id      = case when p_patch ? 'detachment_id' then nullif(p_patch ->> 'detachment_id', '')::uuid else s.detachment_id end,
    shift              = case when p_patch ? 'shift' then p_patch ->> 'shift' else s.shift end,
    hours_rendered     = case when p_patch ? 'hours_rendered' then nullif(p_patch ->> 'hours_rendered', '')::numeric else s.hours_rendered end,
    edit_reason_code   = case when p_patch ? 'edit_reason_code' then p_patch ->> 'edit_reason_code' else s.edit_reason_code end,
    edit_reason_detail = case when p_patch ? 'edit_reason_detail' then p_patch ->> 'edit_reason_detail' else s.edit_reason_detail end,
    updated_at         = now(),
    last_edited_by     = p_actor
   where s.id = p_id and s.deleted_at is null;
  get diagnostics v_n = row_count;
  if v_n <> 1 then
    raise exception 'edit_guard_soundoff_locked: wrote % rows, rolled back', v_n;
  end if;

  -- the DMC un-confirm of the anchored cell, in the SAME transaction (it used to be a separate best-effort statement)
  -- #2355 R1-B4: a non-admin un-confirms ONLY a cell the app judged (its detachment is in p_cells, or it has none: open by the owner rule). The detachment is part of this
  -- UPDATE's predicate, so it is re-evaluated on the cell's CURRENT row version after the row lock: a DAR reassignment to another store that lands between the DTR pin and here
  -- (DAR propagation does not take the guard lock) leaves that store's confirmation alone, whatever its payroll period.
  if p_unconfirm_date is not null then
    update public.dtr_entries d set confirmed_by = null, confirmed_at = null
     where d.guard_id = v_guard and d.work_date = p_unconfirm_date and (d.confirmed_by is not null or d.confirmed_at is not null)
       and (p_right in ('admin', 'super-admin') or d.detachment_id is null
            or exists (select 1 from jsonb_array_elements(p_cells) c
                        where nullif(c ->> 'detachment_id', '')::uuid = d.detachment_id and (c ->> 'work_date')::date = d.work_date));
  end if;
  return jsonb_build_object('status', 'ok');
end
$$;

-- 4. Restore one trashed row (super-admin Restore; the app gates the caller). 'gone' = no such row, or it is not in Trash any more.
create or replace function public.restore_guard_soundoff_locked(p_actor uuid, p_id uuid, p_ip text, p_user_agent text)
returns jsonb
language plpgsql
security invoker
set search_path = ''
as $$
declare
  v_guard   uuid;
  v_deleted timestamptz;
  v_found   boolean;
  v_active  boolean;
  v_email   text;
  v_n       integer;
  v_ip      text;
  v_now_guard uuid;
begin
  if p_actor is null or p_id is null then
    raise exception 'restore_guard_soundoff_locked: bad arguments' using errcode = '22023';
  end if;
  set local lock_timeout = '5s';

  select s.guard_id into v_guard from public.guard_soundoffs s where s.id = p_id;
  if v_guard is null then
    return jsonb_build_object('status', 'gone');
  end if;
  perform pg_advisory_xact_lock(hashtextextended('guard_soundoff_guard:' || v_guard::text, 0));

  select s.deleted_at, s.guard_id into v_deleted, v_now_guard from public.guard_soundoffs s where s.id = p_id for update;
  if not found or v_deleted is null then
    return jsonb_build_object('status', 'gone');
  end if;
  -- #2355 R1-B7: the row was read for its guard BEFORE the wait for that guard's lock; an admin may have reassigned it meanwhile. Holding guard A's lock while restoring into guard
  -- B's records would race B's writers: conflict (the app judges again, once, under the right guard's lock), as the edit / trash pin does.
  if v_now_guard is distinct from v_guard then
    return jsonb_build_object('status', 'conflict');
  end if;
  -- #2355 R1-B6: only an active super admin restores (the app gates the caller; re-verified here, as trash / edit do their rights)
  select exists (select 1 from public.profiles pr where pr.id = p_actor and pr.status = 'active' and 'super_admin' = any (coalesce(pr.roles, '{}'::text[]))) into v_active;
  if not v_active then
    return jsonb_build_object('status', 'refused');
  end if;

  -- the one-day-off unique index (23505) and the settled-period freeze propagate to the app, as they do on the chunked UPDATE
  update public.guard_soundoffs s set deleted_at = null, deleted_by = null where s.id = p_id and s.deleted_at is not null;
  get diagnostics v_n = row_count;
  if v_n <> 1 then
    raise exception 'restore_guard_soundoff_locked: wrote % rows, rolled back', v_n;
  end if;
  -- #2355 R6-B4: the audit row commits WITH the restore (the app's best-effort write after the response was lost whenever the response was; a retry then sees the row live = 'gone').
  -- Same shape the app's logAuditEvent writes for this action (lib/audit-log.ts AUDIT_ACTIONS.soundoff.restore); the app no longer writes a second one for a guard sound-off.
  -- R7-B7: the request's ip and user agent ride in as arguments (the app resolves them once); a malformed ip is NULL, never an abort.
  select lower(pr.email) into v_email from public.profiles pr where pr.id = p_actor;
  begin
    v_ip := host(nullif(btrim(p_ip), '')::inet);
  exception when others then
    v_ip := null;
  end;
  insert into public.audit_log (actor_id, actor_email, actor_role, action, resource_type, resource_id, ip, user_agent, metadata)
  values (p_actor, v_email, 'super_admin', 'soundoff.restore', 'guard_soundoffs', p_id::text, v_ip, nullif(p_user_agent, ''),
          jsonb_build_object('count', 1, 'ids', jsonb_build_array(p_id)));
  return jsonb_build_object('status', 'ok');
end
$$;

revoke all on function public.guard_soundoff_pin_check(uuid, uuid, uuid, text, jsonb, jsonb, jsonb, date[]) from public, anon, authenticated;
revoke all on function public.trash_guard_soundoff_locked(uuid, uuid, text, jsonb, jsonb, jsonb, date[], text, text, text) from public, anon, authenticated;
revoke all on function public.edit_guard_soundoff_locked(uuid, uuid, text, jsonb, jsonb, jsonb, jsonb, date[], date) from public, anon, authenticated;
revoke all on function public.restore_guard_soundoff_locked(uuid, uuid, text, text) from public, anon, authenticated;
grant execute on function public.guard_soundoff_pin_check(uuid, uuid, uuid, text, jsonb, jsonb, jsonb, date[]) to service_role;
grant execute on function public.trash_guard_soundoff_locked(uuid, uuid, text, jsonb, jsonb, jsonb, date[], text, text, text) to service_role;
grant execute on function public.edit_guard_soundoff_locked(uuid, uuid, text, jsonb, jsonb, jsonb, jsonb, date[], date) to service_role;
grant execute on function public.restore_guard_soundoff_locked(uuid, uuid, text, text) to service_role;
-- END LOCKED WRITES

-- BEGIN DUPLICATES RESTATED
-- 5. The duplicates tools: the guard branch takes the guard lock at its top. SA locks stay first (quick repeats takes them, then the guard locks).
-- (CREATE OR REPLACE keeps each function's ACL; the postcondition below asserts the grants and SET lines are unchanged.)
CREATE OR REPLACE FUNCTION public.soundoff_delete_duplicate_copy(p_source text, p_id uuid, p_actor uuid)
 RETURNS text
 LANGUAGE plpgsql
 SET search_path TO 'public', 'pg_temp'
AS $$
declare
  t record;
  v_n integer;
  v_locked uuid[];
  v_codes text[];
  v_guard uuid;   -- #2355
begin
  if p_actor is null then
    raise exception 'soundoff_delete_duplicate_copy: p_actor is required';
  end if;

  if p_source = 'guard' then
    -- #2355: the per-guard lock FIRST (this branch holds no SA lock), before any guard_soundoffs row lock; the group below is then read under it.
    select s.guard_id into v_guard from public.guard_soundoffs s where s.id = p_id and s.deleted_at is null;
    if v_guard is null then return 'not_found'; end if;
    perform pg_advisory_xact_lock(hashtextextended('guard_soundoff_guard:' || v_guard::text, 0));

    select s.guard_id, s.type, s.shift,
           case when s.type = 'day_off' then null else s.detachment_id end as det_key,
           (s.submitted_at at time zone 'Asia/Manila')::date as pday
      into t
    from public.guard_soundoffs s where s.id = p_id and s.deleted_at is null;
    if not found then return 'not_found'; end if;
    -- #2355 R1-B7: reassigned to another guard while we waited for the lock: this lock no longer covers its group
    if t.guard_id is distinct from v_guard then return 'not_found'; end if;

    select count(*), array_agg(l.id) into v_n, v_locked
    from (
      select r.id from public.guard_soundoffs r
      where r.guard_id = t.guard_id and r.type = t.type and r.shift is not distinct from t.shift
        and (case when r.type = 'day_off' then null else r.detachment_id end) is not distinct from t.det_key
        and (r.submitted_at at time zone 'Asia/Manila')::date = t.pday
        and r.deleted_at is null
      order by r.id
      for update
    ) l;

    -- The target itself may have been deleted while we waited for the lock.
    if v_locked is null or not (p_id = any (v_locked)) then return 'not_found'; end if;
    if v_n < 2 then return 'last_copy'; end if;

    update public.guard_soundoffs set deleted_at = now(), deleted_by = p_actor
    where id = p_id and deleted_at is null;
    return 'deleted';

  elsif p_source = 'sa' then
    select s.sa_id, s.type, s.shift,
           (s.submitted_at at time zone 'Asia/Manila')::date as pday
      into t
    from public.sa_soundoffs s where s.id = p_id and s.deleted_at is null;
    if not found then return 'not_found'; end if;

    -- The SA's lock BEFORE any row lock (the key submit_sa_payroll_dmc and the other SA writers take).
    perform pg_advisory_xact_lock(hashtext('sa_payroll_sa:' || t.sa_id::text));

    select count(*), array_agg(l.id) into v_n, v_locked
    from (
      select r.id from public.sa_soundoffs r
      where r.sa_id = t.sa_id and r.type = t.type and r.shift is not distinct from t.shift
        and (r.submitted_at at time zone 'Asia/Manila')::date = t.pday
        and r.deleted_at is null
      order by r.id
      for update
    ) l;

    if v_locked is null or not (p_id = any (v_locked)) then return 'not_found'; end if;
    if v_n < 2 then return 'last_copy'; end if;

    -- Interchangeability under the lock (the group query above already guarantees SA / type / shift / PHT day; same-day is NOT "copy":
    -- Start 08:00, End 12:00, Start 16:00 are all legitimate). Deleting this row is safe only when SOME other row of the group stands in
    -- for it: no live row of the opposite pairing type lies between the two, instants INCLUDED (compared rows are of one type, so
    -- an inclusive bound never catches a compared row; an opposite-type row TIED with one of them is caught). Copies with nothing of the
    -- other type around them pass.
    if t.type in ('start', 'end') and not exists (
         select 1
         from public.sa_soundoffs me, public.sa_soundoffs c
         where me.id = p_id and c.id = any (v_locked) and c.id <> p_id
           and not exists (select 1 from public.sa_soundoffs o
                           where o.sa_id = t.sa_id and o.deleted_at is null
                             and o.type = case t.type when 'start' then 'end' else 'start' end
                             and o.submitted_at >= least(c.submitted_at, me.submitted_at)
                             and o.submitted_at <= greatest(c.submitted_at, me.submitted_at))) then
      raise exception 'sa_duplicate_not_interchangeable' using errcode = 'P0001';
    end if;

    -- Padded settled rule UNDER the lock: deleting a row of a settled period (or its pad zone) changes pay.
    v_codes := public.sa_correction_settled_periods(t.sa_id, array(select r.submitted_at from public.sa_soundoffs r where r.id = p_id));
    if v_codes is not null then
      raise exception 'sa_settled_window' using errcode = 'P0001', detail = array_to_string(v_codes, ',');
    end if;

    update public.sa_soundoffs set deleted_at = now(), deleted_by = p_actor
    where id = p_id and deleted_at is null;
    return 'deleted';
  end if;

  raise exception 'soundoff_delete_duplicate_copy: p_source must be guard or sa';
end
$$;

CREATE OR REPLACE FUNCTION public.soundoff_keep_earliest_delete_rest(p_source text, p_keep_id uuid, p_delete_ids uuid[], p_actor uuid)
 RETURNS jsonb
 LANGUAGE plpgsql
 SET search_path TO 'public', 'pg_temp'
AS $$
declare
  t record;
  v_earliest uuid;
  v_locked uuid[];
  v_edited uuid[];
  v_deleted uuid[];
  v_skipped uuid[] := '{}';
  v_del_ts timestamptz[];
  v_codes text[];
  v_guard uuid;   -- #2355
begin
  if p_actor is null then
    raise exception 'soundoff_keep_earliest_delete_rest: p_actor is required';
  end if;
  if p_source is distinct from 'guard' and p_source is distinct from 'sa' then
    raise exception 'soundoff_keep_earliest_delete_rest: p_source must be guard or sa';
  end if;

  if p_source = 'guard' then
    -- #2355: the per-guard lock FIRST (this branch holds no SA lock), before any guard_soundoffs row lock; the group below is then read under it.
    select s.guard_id into v_guard from public.guard_soundoffs s where s.id = p_keep_id and s.deleted_at is null;
    if v_guard is null then
      return jsonb_build_object('status', 'not_found');
    end if;
    perform pg_advisory_xact_lock(hashtextextended('guard_soundoff_guard:' || v_guard::text, 0));

    select s.guard_id, s.type, s.shift,
           case when s.type = 'day_off' then null else s.detachment_id end as det_key,
           (s.submitted_at at time zone 'Asia/Manila')::date as pday
      into t
    from public.guard_soundoffs s where s.id = p_keep_id and s.deleted_at is null;
    if not found then
      return jsonb_build_object('status', 'not_found');
    end if;
    -- #2355 R1-B7: reassigned to another guard while we waited for the lock: its group is no longer the one this lock covers
    if t.guard_id is distinct from v_guard then
      return jsonb_build_object('status', 'changed');
    end if;

    -- Lock and measure in ONE statement: every figure describes the locked rows.
    select (array_agg(l.id order by l.submitted_at, l.id))[1],
           array_agg(l.id),
           coalesce(array_agg(l.id) filter (where l.last_edited_by is not null), '{}')
      into v_earliest, v_locked, v_edited
    from (
      select r.id, r.submitted_at, r.last_edited_by from public.guard_soundoffs r
      where r.guard_id = t.guard_id and r.type = t.type and r.shift is not distinct from t.shift
        and (case when r.type = 'day_off' then null else r.detachment_id end) is not distinct from t.det_key
        and (r.submitted_at at time zone 'Asia/Manila')::date = t.pday
        and r.deleted_at is null
      order by r.id
      for update
    ) l;

    -- The keeper itself may have been deleted while we waited for the lock.
    if v_locked is null or not (p_keep_id = any (v_locked)) then
      return jsonb_build_object('status', 'not_found');
    end if;
    if v_earliest <> p_keep_id then
      return jsonb_build_object('status', 'changed');
    end if;

    with u as (
      update public.guard_soundoffs r
         set deleted_at = now(), deleted_by = p_actor
       where r.id = any (v_locked)
         and r.id = any (coalesce(p_delete_ids, '{}'))
         and r.id <> p_keep_id
         and r.last_edited_by is null
         and r.deleted_at is null
      returning r.id
    )
    select coalesce(array_agg(u.id), '{}') into v_deleted from u;

  else
    select s.sa_id, s.type, s.shift,
           (s.submitted_at at time zone 'Asia/Manila')::date as pday
      into t
    from public.sa_soundoffs s where s.id = p_keep_id and s.deleted_at is null;
    if not found then
      return jsonb_build_object('status', 'not_found');
    end if;

    -- The SA's lock BEFORE any row lock. Every row this call can delete sits in the keeper's group, so it is one SA.
    perform pg_advisory_xact_lock(hashtext('sa_payroll_sa:' || t.sa_id::text));

    select (array_agg(l.id order by l.submitted_at, l.id))[1],
           array_agg(l.id),
           coalesce(array_agg(l.id) filter (where l.last_edited_by is not null), '{}')
      into v_earliest, v_locked, v_edited
    from (
      select r.id, r.submitted_at, r.last_edited_by from public.sa_soundoffs r
      where r.sa_id = t.sa_id and r.type = t.type and r.shift is not distinct from t.shift
        and (r.submitted_at at time zone 'Asia/Manila')::date = t.pday
        and r.deleted_at is null
      order by r.id
      for update
    ) l;

    if v_locked is null or not (p_keep_id = any (v_locked)) then
      return jsonb_build_object('status', 'not_found');
    end if;
    if v_earliest <> p_keep_id then
      return jsonb_build_object('status', 'changed');
    end if;

    -- The rows that would go (locked now), exact copies of the keeper's group. Padded settled rule UNDER the lock: raise only when
    -- something would actually be deleted.
    -- A row that is NOT interchangeable with the keeper (a live opposite-type row lies between them, instants included: Start 08:00, End 12:00,
    -- Start 16:00) is a real second duty, not a copy: it is skipped and reported, never deleted.
    select coalesce(array_agg(r.id), '{}') into v_skipped
    from public.sa_soundoffs r
    where r.id = any (v_locked) and r.id = any (coalesce(p_delete_ids, '{}')) and r.id <> p_keep_id
      and r.last_edited_by is null and r.deleted_at is null
      and r.sa_id = t.sa_id and r.type = t.type and (r.submitted_at at time zone 'Asia/Manila')::date = t.pday
      and exists (select 1 from public.sa_soundoffs kp, public.sa_soundoffs o
                  where kp.id = p_keep_id and o.sa_id = r.sa_id and o.deleted_at is null
                    and o.type = case r.type when 'start' then 'end' when 'end' then 'start' end
                    and o.submitted_at >= least(kp.submitted_at, r.submitted_at) and o.submitted_at <= greatest(kp.submitted_at, r.submitted_at));
    select coalesce(array_agg(r.submitted_at), '{}') into v_del_ts
    from public.sa_soundoffs r
    where r.id = any (v_locked) and r.id = any (coalesce(p_delete_ids, '{}')) and r.id <> p_keep_id
      and r.last_edited_by is null and r.deleted_at is null
      and r.sa_id = t.sa_id and r.type = t.type and (r.submitted_at at time zone 'Asia/Manila')::date = t.pday
      and not (r.id = any (v_skipped));
    if cardinality(v_del_ts) > 0 then
      v_codes := public.sa_correction_settled_periods(t.sa_id, v_del_ts);
      if v_codes is not null then
        raise exception 'sa_settled_window' using errcode = 'P0001', detail = array_to_string(v_codes, ',');
      end if;
    end if;

    with u as (
      update public.sa_soundoffs r
         set deleted_at = now(), deleted_by = p_actor
       where r.id = any (v_locked)
         and r.id = any (coalesce(p_delete_ids, '{}'))
         and r.id <> p_keep_id
         and r.last_edited_by is null
         and r.deleted_at is null
         and r.sa_id = t.sa_id
         and r.type = t.type
         and (r.submitted_at at time zone 'Asia/Manila')::date = t.pday
         and not (r.id = any (v_skipped))
      returning r.id
    )
    select coalesce(array_agg(u.id), '{}') into v_deleted from u;
  end if;

  return jsonb_build_object(
    'status', 'ok',
    'kept_id', p_keep_id,
    'deleted_ids', to_jsonb(v_deleted),
    'skipped_edited_ids', to_jsonb(array(
      select e from unnest(v_edited) e where e = any (coalesce(p_delete_ids, '{}')) and e <> p_keep_id
    )),
    'skipped_not_interchangeable_ids', to_jsonb(v_skipped)
  );
end
$$;

CREATE OR REPLACE FUNCTION public.soundoff_delete_quick_repeats(p_delete_ids uuid[], p_actor uuid, p_max_gap_seconds integer DEFAULT 60)
 RETURNS TABLE(source text, deleted_id uuid, kept_id uuid)
 LANGUAGE plpgsql
 SET search_path TO 'public', 'pg_temp'
AS $$
#variable_conflict use_column
declare
  k record;
  v_n integer;
  v_gap integer;
  v_edited boolean;
  v_keep uuid;
  v_locked uuid[];
  v_sa_ids uuid[];
  v_sa uuid;
  v_guard_ids uuid[];   -- #2355
  v_guard uuid;         -- #2355
  v_del_ts timestamptz[];
  v_codes text[];
begin
  if p_actor is null then
    raise exception 'soundoff_delete_quick_repeats: p_actor is required';
  end if;
  if p_max_gap_seconds is null or p_max_gap_seconds < 1 or p_max_gap_seconds > 300 then
    raise exception 'soundoff_delete_quick_repeats: p_max_gap_seconds must be 1..300';
  end if;
  if p_delete_ids is null or cardinality(p_delete_ids) = 0 then
    return;
  end if;

  -- The SAs whose rows this call may delete (a plain read), and their per-SA advisory locks, ascending by sa_id, BEFORE any row lock of
  -- either table: the guard loop below locks guard_soundoffs rows, and an SA lock requested after that would invert the order of every
  -- other writer [F8]. One lock per distinct SA, not per id.
  select coalesce(array_agg(x.sa_id order by x.sa_id), '{}') into v_sa_ids
  from (select distinct s.sa_id from public.sa_soundoffs s
        where s.id = any (p_delete_ids) and s.deleted_at is null) x;
  foreach v_sa in array v_sa_ids loop
    perform pg_advisory_xact_lock(hashtext('sa_payroll_sa:' || v_sa::text));
  end loop;

  -- #2355: then the per-guard locks, ascending by guard_id, still BEFORE any row lock (global order: SA locks -> guard locks -> row locks).
  select coalesce(array_agg(x.guard_id order by x.guard_id), '{}') into v_guard_ids
  from (select distinct s.guard_id from public.guard_soundoffs s
        where s.id = any (p_delete_ids) and s.deleted_at is null) x;
  foreach v_guard in array v_guard_ids loop
    perform pg_advisory_xact_lock(hashtextextended('guard_soundoff_guard:' || v_guard::text, 0));
  end loop;

  for k in
    select distinct s.guard_id, s.type, s.shift,
           case when s.type = 'day_off' then null else s.detachment_id end as det_key,
           (s.submitted_at at time zone 'Asia/Manila')::date as pday
    from public.guard_soundoffs s
    where s.id = any (p_delete_ids) and s.deleted_at is null
  loop
    -- #2355: re-validation after the locks: a row that moved to a guard whose lock this call does not hold is skipped, never locked.
    continue when not (k.guard_id = any (v_guard_ids));

    -- Lock and measure in ONE statement: every figure below describes exactly
    -- the locked rows.
    select count(*),
           extract(epoch from max(l.submitted_at) - min(l.submitted_at))::integer,
           bool_or(l.last_edited_by is not null),
           (array_agg(l.id order by (l.photo_url is not null) desc,
                                    (l.latitude is not null and l.longitude is not null) desc,
                                    l.submitted_at, l.id))[1],
           array_agg(l.id)
      into v_n, v_gap, v_edited, v_keep, v_locked
    from (
      select r.id, r.submitted_at, r.photo_url, r.latitude, r.longitude, r.last_edited_by
      from public.guard_soundoffs r
      where r.guard_id = k.guard_id and r.type = k.type and r.shift is not distinct from k.shift
        and (case when r.type = 'day_off' then null else r.detachment_id end) is not distinct from k.det_key
        and (r.submitted_at at time zone 'Asia/Manila')::date = k.pday
        and r.deleted_at is null
      order by r.id
      for update
    ) l;

    continue when v_n < 2 or v_gap >= p_max_gap_seconds or v_edited;

    return query
      with u as (
        update public.guard_soundoffs r
           set deleted_at = now(), deleted_by = p_actor
         where r.id = any (v_locked)
           and r.id = any (p_delete_ids)
           and r.id <> v_keep
           and r.deleted_at is null
        returning r.id
      )
      select 'guard'::text, u.id, v_keep from u;
  end loop;

  for k in
    select distinct s.sa_id, s.type, s.shift,
           (s.submitted_at at time zone 'Asia/Manila')::date as pday
    from public.sa_soundoffs s
    where s.id = any (p_delete_ids) and s.deleted_at is null
  loop
    -- Re-validation after the locks: a row that moved to an SA whose lock this call does not hold is skipped, never locked.
    continue when not (k.sa_id = any (v_sa_ids));

    select count(*),
           extract(epoch from max(l.submitted_at) - min(l.submitted_at))::integer,
           bool_or(l.last_edited_by is not null),
           (array_agg(l.id order by (l.photo_url is not null) desc,
                                    (l.latitude is not null and l.longitude is not null) desc,
                                    l.submitted_at, l.id))[1],
           array_agg(l.id)
      into v_n, v_gap, v_edited, v_keep, v_locked
    from (
      select r.id, r.submitted_at, r.photo_url, r.latitude, r.longitude, r.last_edited_by
      from public.sa_soundoffs r
      where r.sa_id = k.sa_id and r.type = k.type and r.shift is not distinct from k.shift
        and (r.submitted_at at time zone 'Asia/Manila')::date = k.pday
        and r.deleted_at is null
      order by r.id
      for update
    ) l;

    continue when v_n < 2 or v_gap >= p_max_gap_seconds or v_edited;

    -- The rows that would go (locked now): exact copies of the group they were judged in. A SETTLED SA's rows (padded rule, any window
    -- they touch) are skipped: not deleted, not returned (the action reports them as skipped).
    select coalesce(array_agg(r.submitted_at), '{}') into v_del_ts
    from public.sa_soundoffs r
    where r.id = any (v_locked) and r.id = any (p_delete_ids) and r.id <> v_keep and r.deleted_at is null
      and r.sa_id = k.sa_id and r.type = k.type and (r.submitted_at at time zone 'Asia/Manila')::date = k.pday
      -- interchangeable with the keeper: no live row of the opposite pairing type lies between them, instants INCLUDED (a Start/End/Start inside the
      -- gap is a real sequence, not a copy; deleting its second Start would orphan the End)
      and not exists (select 1 from public.sa_soundoffs kp, public.sa_soundoffs o
                    where kp.id = v_keep and o.sa_id = r.sa_id and o.deleted_at is null
                      and o.type = case r.type when 'start' then 'end' when 'end' then 'start' end
                      and o.submitted_at >= least(kp.submitted_at, r.submitted_at) and o.submitted_at <= greatest(kp.submitted_at, r.submitted_at));
    continue when cardinality(v_del_ts) = 0;
    v_codes := public.sa_correction_settled_periods(k.sa_id, v_del_ts);
    continue when v_codes is not null;

    return query
      with u as (
        update public.sa_soundoffs r
           set deleted_at = now(), deleted_by = p_actor
         where r.id = any (v_locked)
           and r.id = any (p_delete_ids)
           and r.id <> v_keep
           and r.deleted_at is null
           and r.sa_id = k.sa_id
           and r.type = k.type
           and (r.submitted_at at time zone 'Asia/Manila')::date = k.pday
           and not exists (select 1 from public.sa_soundoffs kp, public.sa_soundoffs o
                    where kp.id = v_keep and o.sa_id = r.sa_id and o.deleted_at is null
                      and o.type = case r.type when 'start' then 'end' when 'end' then 'start' end
                      and o.submitted_at >= least(kp.submitted_at, r.submitted_at) and o.submitted_at <= greatest(kp.submitted_at, r.submitted_at))
        returning r.id
      )
      select 'sa'::text, u.id, v_keep from u;
  end loop;
end
$$;
-- END DUPLICATES RESTATED

-- BEGIN BACKSTOP RESTATED
-- 6. guard_soundoffs_period_backstop (BEFORE INSERT, DEFINER, search_path ''): the body of 20261219100000 section 4 plus
--    (a) the per-guard lock for EVERY session (non-service) Start / End / day-off INSERT, taken before any other work, so an INSERT of an End cannot interleave with
--        a locked delete of its Start (the End's anchor is read after the lock), nor a day-off with a locked delete whose re-derive replays it (R2-B2); and
--    (b) a staff-filed End is also refused when the day it ANCHORS to (the latest live Start before it that no live End closes, else its own PHT date; the same
--        rule as soundoff_work_date) falls in a closed period of the End's detachment or of the anchoring Start's detachment.
--    (c) the guard's existing dtr_entries cell on that day is judged as well (its detachment's period), for every staff-filed row type.
--    An own-report End is NOT judged (stated boundary in the header). The trigger sorts AFTER guard_soundoffs_derive_filed_on_behalf_trg, so filed_on_behalf
--    is the derived marker. Skipped for the service role / no auth.uid(); the admin tier is exempt from the period check but still takes the lock.
create or replace function public.guard_soundoffs_period_backstop()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_work_date date;
  v_anchor_dets uuid[];
begin
  if auth.uid() is null or coalesce(auth.role(), '') = 'service_role' then
    return new;
  end if;
  -- #2355: the per-guard lock first (global order: SA locks -> guard locks -> row locks; this trigger holds no guard_soundoffs row lock)
  if new.type in ('start', 'end', 'day_off') then
    perform pg_advisory_xact_lock(hashtextextended('guard_soundoff_guard:' || new.guard_id::text, 0));
  end if;
  if not new.filed_on_behalf or new.type not in ('start', 'day_off', 'end') or new.detachment_id is null then
    return new;
  end if;
  if new.type = 'end' then
    -- #2355: the day the End anchors to, read AFTER the lock (mirror of public.soundoff_work_date for an End)
    -- R4-B1: every live Start at the anchoring instant counts (same one rule as the own-site recheck: no tie-break), so a closed period of ANY tied Start's store blocks
    select (s.submitted_at at time zone 'Asia/Manila')::date, array_agg(s.detachment_id) into v_work_date, v_anchor_dets
      from public.guard_soundoffs s
     where s.guard_id = new.guard_id and s.type = 'start' and s.deleted_at is null and s.submitted_at < new.submitted_at
       and not exists (select 1 from public.guard_soundoffs e
                        where e.guard_id = new.guard_id and e.type = 'end' and e.deleted_at is null
                          and e.submitted_at > s.submitted_at and e.submitted_at < new.submitted_at)
     group by s.submitted_at
     order by s.submitted_at desc
     limit 1;
    if not found then
      v_work_date := (new.submitted_at at time zone 'Asia/Manila')::date;
      v_anchor_dets := null;
    end if;
  else
    v_work_date := (new.submitted_at at time zone 'Asia/Manila')::date;
    v_anchor_dets := null;
  end if;
  -- #2355 R1-B3 (T-1951): the served-day rule of the staff backfill (detachmentNotServedOn in lib/soundoff/delete-passes.ts), judged on the ANCHORED day read above, after the lock: a Start
  -- trashed between the app's check and this INSERT moves the End's day, and the End's own store must still have been served on it. Same rule as the app: only a TERMINATED store is judged
  -- (served = public.detachment_served_on: an end_date, the day on or before it, outside every detachment_closures interval); an active store, an unknown status and a missing store row are served.
  -- Judged for the admin tier too (the app backfill refuses an admin as well; only the PERIOD check below exempts the admin tier).
  if new.type = 'end' and exists (select 1 from public.detachments d
                                   where d.id = new.detachment_id and d.status = 'terminated'
                                     and not public.detachment_served_on(d.id, d.status, d.end_date, v_work_date)) then
    raise exception 'soundoff_store_not_served';
  end if;
  if (select public.is_admin_tier()) then
    return new;
  end if;
  if exists (select 1
               from public.detachments d
               join public.payroll_periods p on p.batch_id = d.batch_id
              where (d.id in (new.detachment_id,
                             -- #2355 R1-B7: the guard's existing cell of that day too (the app's precheck of a staff-filed row judges it)
                             (select e.detachment_id from public.dtr_entries e where e.guard_id = new.guard_id and e.work_date = v_work_date))
                     or d.id = any (v_anchor_dets))
                and p.status = 'closed'
                and v_work_date between p.start_date and p.end_date) then
    raise exception 'soundoff_period_closed';
  end if;
  return new;
end;
$$;
revoke execute on function public.guard_soundoffs_period_backstop() from public, anon, authenticated;
-- END BACKSTOP RESTATED

-- BEGIN REDERIVE RESTATED
-- 5b. rederive_dtr_neighborhood + its trigger function (#2355 R1-B2, R3-B1, R4-B1, R4-F1). Both restated from the LIVE bodies (20260702190000_guard_soundoffs_soft_delete.sql 2d and 3, the
--     latest definitions; DEFINER, search_path=public, extensions, pg_temp, EXECUTE service_role only: CREATE OR REPLACE keeps the ACL, restated below). Change: besides the work dates the live
--     neighbours anchor to AFTER the change, the neighbourhood rebuilds the date each neighbouring live END anchored to BEFORE it. Take Mon Start, Mon End, Tue End: the Tue End has its own Tue cell;
--     trashing the Mon End makes it close Monday's Start, and the old rebuild saw only Monday, so the old Tue cell kept its time-out and hours (the End credited on two days). The prior anchor
--     is by construction a date the app judged (analyseDelete / reanchoredCells / editJudgement anchor both sides), unlike an End's own date as such (R2-B1, R3-B1).
--     The "before" state is rebuilt from the changed row's IDENTITY and OLD values, never from a timestamp (R4-B1: an SA backfill stamps a Start and an End at one instant): it is the guard's
--     live start / end rows with that one id replaced by its OLD (type, submitted_at), and absent when the OLD row was trashed, not a start / end, of another guard (the OLD-guard call after a
--     reassignment) or does not exist (a restore, an insert). That covers a trash, a restore, a TYPE change (R4-F1) and a hard delete alike. The trigger function hands those OLD values over;
--     the neighbourhood function's signature gains (p_changed_id, p_old_type, p_old_at) and the old two-argument one is dropped (its only caller is the trigger function).
--     (A Start's own date is always its anchor, so only Ends can differ.)
create or replace function public.rederive_dtr_neighborhood(p_guard_id uuid, p_ref timestamptz, p_changed_id uuid, p_old_type text, p_old_at timestamptz)
 returns void
 language plpgsql
 security definer
 set search_path to 'public', 'extensions', 'pg_temp'
as $function$
declare
  d date;
begin
  if p_ref is null then return; end if;
  for d in
    with before_rows as (
      select b.id, b.type, b.submitted_at
        from public.guard_soundoffs b
       where b.guard_id = p_guard_id and b.type in ('start', 'end') and b.deleted_at is null and b.id is distinct from p_changed_id
      union all
      select p_changed_id, p_old_type, p_old_at where p_old_at is not null and p_old_type in ('start', 'end'))
    select public.soundoff_work_date(g.guard_id, g.type, g.submitted_at)
      from public.guard_soundoffs g
     where g.guard_id = p_guard_id
       and g.type in ('start', 'end')
       and g.deleted_at is null
       and g.submitted_at between p_ref - interval '2 days' and p_ref + interval '2 days'
    union
    -- the date each neighbouring live End anchored to before the change (the same rule as public.soundoff_work_date, over the "before" rows)
    select coalesce(
             (select (s.submitted_at at time zone 'Asia/Manila')::date
                from before_rows s
               where s.type = 'start' and s.submitted_at < g.submitted_at
                 and not exists (select 1 from before_rows e where e.type = 'end' and e.submitted_at > s.submitted_at and e.submitted_at < g.submitted_at)
               order by s.submitted_at desc
               limit 1),
             (g.submitted_at at time zone 'Asia/Manila')::date)
      from public.guard_soundoffs g
     where g.guard_id = p_guard_id
       and g.type = 'end'
       and g.deleted_at is null
       -- not the changed End itself (R5-B1): it sits at its NEW time here but at its OLD one in before_rows, so its own old self would count as an intervening End; the trigger rebuilds its old and new dates itself
       and g.id is distinct from p_changed_id
       and g.submitted_at between p_ref - interval '2 days' and p_ref + interval '2 days'
  loop
    perform public.rederive_dtr_cell(p_guard_id, d);
  end loop;
end;
$function$;
revoke execute on function public.rederive_dtr_neighborhood(uuid, timestamptz, uuid, text, timestamptz) from public, anon, authenticated;
grant execute on function public.rederive_dtr_neighborhood(uuid, timestamptz, uuid, text, timestamptz) to service_role;

-- the trigger function, from the live body: only the three rederive_dtr_neighborhood calls change (they pass the changed row's id and OLD start / end state of the guard being rebuilt)
create or replace function public.rederive_dtr_from_soundoff_change()
 returns trigger
 language plpgsql
 security definer
 set search_path to 'public', 'extensions', 'pg_temp'
as $function$
declare
  v_old_date date;
  v_new_date date;
  v_deleted_flip boolean;
begin
  if TG_OP = 'DELETE' then
    -- Purging an already-trashed row changes no derivation (it was excluded the
    -- moment it was soft-deleted). Skip so a purge never disturbs a confirmed cell.
    if OLD.deleted_at is not null then return OLD; end if;
    perform public.rederive_dtr_cell(OLD.guard_id,
      public.soundoff_work_date(OLD.guard_id, OLD.type, OLD.submitted_at));
    perform public.rederive_dtr_neighborhood(OLD.guard_id, OLD.submitted_at, OLD.id,
      case when OLD.type in ('start', 'end') then OLD.type end, OLD.submitted_at);
    return OLD;
  else  -- UPDATE
    -- Editing a row that stays trashed (deleted_at NOT NULL on both sides — e.g.
    -- a detachment merge touching a trashed row) can't change derivation. Skip.
    if OLD.deleted_at is not null and NEW.deleted_at is not null then return NEW; end if;

    -- A soft-delete (NULL->ts) or restore (ts->NULL) is anchor-moving: it can
    -- add/remove a Start that re-anchors other End rows.
    v_deleted_flip := OLD.deleted_at is distinct from NEW.deleted_at;

    v_new_date := public.soundoff_work_date(NEW.guard_id, NEW.type, NEW.submitted_at);
    perform public.rederive_dtr_cell(NEW.guard_id, v_new_date);
    -- R6-B1: the OLD date of an End is resolved over the OLD guard's other live start / end rows (OLD.id excluded: the before state, where the row is never its own intervening End or Start). Read
    -- through public.soundoff_work_date it would see the row at its NEW time: an End moved EARLIER (Mon Start, End Wed -> Tue) then sits between the Start and its old instant and the old date falls to
    -- Wednesday, a date nobody judged, whose confirmed cell the rebuild below would delete. The same rule as public.soundoff_work_date otherwise.
    if OLD.type = 'end' then
      v_old_date := coalesce(
        (select (s.submitted_at at time zone 'Asia/Manila')::date
           from public.guard_soundoffs s
          where s.guard_id = OLD.guard_id and s.type = 'start' and s.deleted_at is null and s.id <> OLD.id
            and s.submitted_at < OLD.submitted_at
            and not exists (select 1 from public.guard_soundoffs e
                             where e.guard_id = OLD.guard_id and e.type = 'end' and e.deleted_at is null and e.id <> OLD.id
                               and e.submitted_at > s.submitted_at and e.submitted_at < OLD.submitted_at)
          order by s.submitted_at desc
          limit 1),
        (OLD.submitted_at at time zone 'Asia/Manila')::date);
    else
      v_old_date := public.soundoff_work_date(OLD.guard_id, OLD.type, OLD.submitted_at);
    end if;
    if OLD.guard_id is distinct from NEW.guard_id
       or v_old_date is distinct from v_new_date then
      perform public.rederive_dtr_cell(OLD.guard_id, v_old_date);
    end if;

    -- Only a type/timestamp/guard change or a deleted_at flip can re-anchor OTHER
    -- end rows; skip the neighborhood sweep for cheap hours/shift/detachment edits.
    -- #2355 R4-B1 / R4-F1: the OLD row is a start / end of the swept guard only when it was live, a start / end and (for the NEW side) of that same guard.
    if OLD.type is distinct from NEW.type
       or OLD.submitted_at is distinct from NEW.submitted_at
       or OLD.guard_id is distinct from NEW.guard_id
       or v_deleted_flip then
      perform public.rederive_dtr_neighborhood(NEW.guard_id, NEW.submitted_at, NEW.id,
        case when OLD.deleted_at is null and OLD.guard_id = NEW.guard_id and OLD.type in ('start', 'end') then OLD.type end,
        case when OLD.deleted_at is null and OLD.guard_id = NEW.guard_id and OLD.type in ('start', 'end') then OLD.submitted_at end);
      if OLD.guard_id is distinct from NEW.guard_id
         or OLD.submitted_at is distinct from NEW.submitted_at then
        perform public.rederive_dtr_neighborhood(OLD.guard_id, OLD.submitted_at, OLD.id,
          case when OLD.deleted_at is null and OLD.type in ('start', 'end') then OLD.type end,
          case when OLD.deleted_at is null and OLD.type in ('start', 'end') then OLD.submitted_at end);
      end if;
    end if;
    return NEW;
  end if;
end;
$function$;
revoke execute on function public.rederive_dtr_from_soundoff_change() from public, anon, authenticated;
grant execute on function public.rederive_dtr_from_soundoff_change() to service_role;

-- the old two-argument neighbourhood function: its only caller was the trigger function above (now replaced), so it goes (a leftover would keep the pre-R4 reconstruction callable)
drop function if exists public.rederive_dtr_neighborhood(uuid, timestamptz);
-- END REDERIVE RESTATED

-- 7. Postconditions: the catalog proves what this migration promises.
do $post$
declare
  v_sig      text;
  v_src      text;
  v_problems text[] := '{}';
  v_adv      integer;
  v_row      integer;
begin
  -- the four new functions: INVOKER, search_path pinned to '', closed to PUBLIC / anon / authenticated, open to service_role
  foreach v_sig in array array[
    'public.guard_soundoff_pin_check(uuid, uuid, uuid, text, jsonb, jsonb, jsonb, date[])',
    'public.trash_guard_soundoff_locked(uuid, uuid, text, jsonb, jsonb, jsonb, date[], text, text, text)',
    'public.edit_guard_soundoff_locked(uuid, uuid, text, jsonb, jsonb, jsonb, jsonb, date[], date)',
    'public.restore_guard_soundoff_locked(uuid, uuid, text, text)'] loop
    if to_regprocedure(v_sig) is null then
      v_problems := v_problems || format('%s is missing', v_sig);
      continue;
    end if;
    if exists (select 1 from pg_proc where oid = to_regprocedure(v_sig) and prosecdef) then
      v_problems := v_problems || format('%s is SECURITY DEFINER', v_sig);
    end if;
    if not exists (select 1 from pg_proc where oid = to_regprocedure(v_sig) and proconfig @> array['search_path=""']) then
      v_problems := v_problems || format('%s has no pinned empty search_path', v_sig);
    end if;
    if has_function_privilege('authenticated', v_sig, 'EXECUTE') or has_function_privilege('anon', v_sig, 'EXECUTE') then
      v_problems := v_problems || format('%s is executable by a session role', v_sig);
    end if;
    if exists (select 1 from pg_proc p, aclexplode(coalesce(p.proacl, acldefault('f', p.proowner))) a
                where p.oid = to_regprocedure(v_sig) and a.grantee = 0 and a.privilege_type = 'EXECUTE') then
      v_problems := v_problems || format('%s is executable by PUBLIC', v_sig);
    end if;
    if not has_function_privilege('service_role', v_sig, 'EXECUTE') then
      v_problems := v_problems || format('%s is not executable by service_role', v_sig);
    end if;
  end loop;

  -- every RPC takes the guard lock and sets lock_timeout in its body; the pin helper keeps its row lock, derived period check and right check
  foreach v_sig in array array[
    'public.trash_guard_soundoff_locked(uuid, uuid, text, jsonb, jsonb, jsonb, date[], text, text, text)',
    'public.edit_guard_soundoff_locked(uuid, uuid, text, jsonb, jsonb, jsonb, jsonb, date[], date)',
    'public.restore_guard_soundoff_locked(uuid, uuid, text, text)'] loop
    select p.prosrc into v_src from pg_proc p where p.oid = to_regprocedure(v_sig);
    if v_src is null or v_src not like '%pg_advisory_xact_lock(hashtextextended(''guard_soundoff_guard:''%' then
      v_problems := v_problems || format('%s does not take the per-guard advisory lock', v_sig);
    end if;
    if v_src is null or v_src not like '%set local lock_timeout = ''5s''%' then
      v_problems := v_problems || format('%s does not set lock_timeout', v_sig);
    end if;
  end loop;
  -- R6-B4: the restore's audit row commits with it
  select p.prosrc into v_src from pg_proc p where p.oid = to_regprocedure('public.restore_guard_soundoff_locked(uuid, uuid, text, text)');
  if v_src is null or v_src not like '%insert into public.audit_log%' then
    v_problems := v_problems || 'restore_guard_soundoff_locked lost its in-transaction audit row'::text;
  end if;
  -- R1-B9: the trash's audit row commits with it; R1-B7: the restore re-checks the guard under the lock; R1-B2: the neighbourhood rebuild covers each End's own PHT date
  select p.prosrc into v_src from pg_proc p where p.oid = to_regprocedure('public.trash_guard_soundoff_locked(uuid, uuid, text, jsonb, jsonb, jsonb, date[], text, text, text)');
  if v_src is null or v_src not like '%insert into public.audit_log%' then
    v_problems := v_problems || 'trash_guard_soundoff_locked lost its in-transaction audit row'::text;
  end if;
  select p.prosrc into v_src from pg_proc p where p.oid = to_regprocedure('public.restore_guard_soundoff_locked(uuid, uuid, text, text)');
  if v_src is null or v_src not like '%v_now_guard is distinct from v_guard%' then
    v_problems := v_problems || 'restore_guard_soundoff_locked lost its guard re-check under the lock'::text;
  end if;
  select p.prosrc into v_src from pg_proc p where p.oid = 'public.rederive_dtr_neighborhood(uuid, timestamptz, uuid, text, timestamptz)'::regprocedure;
  if v_src is null or v_src not like '%before_rows%' or not exists (select 1 from pg_proc where oid = 'public.rederive_dtr_neighborhood(uuid, timestamptz, uuid, text, timestamptz)'::regprocedure and prosecdef
       and proconfig @> array['search_path=public, extensions, pg_temp']) or has_function_privilege('authenticated', 'public.rederive_dtr_neighborhood(uuid, timestamptz, uuid, text, timestamptz)', 'EXECUTE')
     or has_function_privilege('anon', 'public.rederive_dtr_neighborhood(uuid, timestamptz, uuid, text, timestamptz)', 'EXECUTE') then
    v_problems := v_problems || 'rederive_dtr_neighborhood lost the prior-anchor rebuild, its DEFINER / search_path, or its grants'::text;
  end if;
  if to_regprocedure('public.rederive_dtr_neighborhood(uuid, timestamptz)') is not null then
    v_problems := v_problems || 'the old two-argument rederive_dtr_neighborhood is still there'::text;
  end if;
  select p.prosrc into v_src from pg_proc p where p.oid = 'public.rederive_dtr_from_soundoff_change()'::regprocedure;
  if v_src is null or v_src not like '%OLD.id%' or not exists (select 1 from pg_proc where oid = 'public.rederive_dtr_from_soundoff_change()'::regprocedure and prosecdef
       and proconfig @> array['search_path=public, extensions, pg_temp']) or has_function_privilege('authenticated', 'public.rederive_dtr_from_soundoff_change()', 'EXECUTE') then
    v_problems := v_problems || 'rederive_dtr_from_soundoff_change lost the changed-row hand-over, its DEFINER / search_path, or its grants'::text;
  end if;
  select p.prosrc into v_src from pg_proc p where p.oid = to_regprocedure('public.edit_guard_soundoff_locked(uuid, uuid, text, jsonb, jsonb, jsonb, jsonb, date[], date)');
  if v_src is null or v_src not like '%d.detachment_id is null%jsonb_array_elements(p_cells)%' then
    v_problems := v_problems || 'edit_guard_soundoff_locked lost the judged-cell condition of its un-confirm'::text;
  end if;
  select p.prosrc into v_src from pg_proc p where p.oid = to_regprocedure('public.guard_soundoff_pin_check(uuid, uuid, uuid, text, jsonb, jsonb, jsonb, date[])');
  if v_src is null or v_src not like '%for update%' or v_src not like '%p_right <> ''admin''%' or v_src not like '%has_admin_tier_role%' then
    v_problems := v_problems || 'guard_soundoff_pin_check lost its row lock, its derived period check or its admin-tier right check'::text;
  end if;

  -- the three restated duplicates tools: return types, INVOKER + search_path (h33), grants, and the guard lock BEFORE the first row lock
  if coalesce(pg_get_function_result('public.soundoff_delete_duplicate_copy(text, uuid, uuid)'::regprocedure), '') <> 'text' then
    v_problems := v_problems || 'soundoff_delete_duplicate_copy no longer returns text'::text;
  end if;
  if coalesce(pg_get_function_result('public.soundoff_keep_earliest_delete_rest(text, uuid, uuid[], uuid)'::regprocedure), '') <> 'jsonb' then
    v_problems := v_problems || 'soundoff_keep_earliest_delete_rest no longer returns jsonb'::text;
  end if;
  if coalesce(pg_get_function_result('public.soundoff_delete_quick_repeats(uuid[], uuid, integer)'::regprocedure), '') <> 'TABLE(source text, deleted_id uuid, kept_id uuid)' then
    v_problems := v_problems || 'soundoff_delete_quick_repeats no longer returns TABLE(source text, deleted_id uuid, kept_id uuid)'::text;
  end if;
  foreach v_sig in array array[
    'public.soundoff_delete_duplicate_copy(text, uuid, uuid)',
    'public.soundoff_keep_earliest_delete_rest(text, uuid, uuid[], uuid)',
    'public.soundoff_delete_quick_repeats(uuid[], uuid, integer)'] loop
    select p.prosrc into v_src from pg_proc p where p.oid = to_regprocedure(v_sig);
    if v_src is null then
      v_problems := v_problems || format('%s is missing', v_sig);
      continue;
    end if;
    if not exists (select 1 from pg_proc where oid = to_regprocedure(v_sig) and not prosecdef and proconfig @> array['search_path=public, pg_temp']) then
      v_problems := v_problems || format('%s lost its INVOKER / search_path=public, pg_temp', v_sig);
    end if;
    if has_function_privilege('authenticated', v_sig, 'EXECUTE') or has_function_privilege('anon', v_sig, 'EXECUTE')
       or not has_function_privilege('service_role', v_sig, 'EXECUTE') then
      v_problems := v_problems || format('%s has the wrong grants', v_sig);
    end if;
    v_adv := position('pg_advisory_xact_lock(hashtextextended(''guard_soundoff_guard:''' in v_src);
    v_row := position('for update' in lower(v_src));
    if v_adv = 0 or v_row = 0 or v_adv > v_row then
      v_problems := v_problems || format('%s does not take the per-guard lock before its first row lock', v_sig);
    end if;
    -- in the one function that holds both, the per-SA locks stay ahead of the guard locks
    if v_sig like '%quick_repeats%' and position('sa_payroll_sa:' in v_src) > v_adv then
      v_problems := v_problems || 'soundoff_delete_quick_repeats takes a guard lock before the per-SA locks'::text;
    end if;
  end loop;

  -- the backstop: still a DEFINER trigger function with the empty search_path, closed to session roles, with the lock ahead of the refusal
  select p.prosrc into v_src from pg_proc p where p.oid = 'public.guard_soundoffs_period_backstop()'::regprocedure;
  if not exists (select 1 from pg_proc where oid = 'public.guard_soundoffs_period_backstop()'::regprocedure and prosecdef and proconfig @> array['search_path=""']) then
    v_problems := v_problems || 'guard_soundoffs_period_backstop is not SECURITY DEFINER with search_path ""'::text;
  end if;
  if has_function_privilege('authenticated', 'public.guard_soundoffs_period_backstop()', 'EXECUTE')
     or has_function_privilege('anon', 'public.guard_soundoffs_period_backstop()', 'EXECUTE') then
    v_problems := v_problems || 'guard_soundoffs_period_backstop is executable by a session role'::text;
  end if;
  if v_src not like '%pg_advisory_xact_lock(hashtextextended(''guard_soundoff_guard:''%' or v_src not like '%soundoff_period_closed%'
     or v_src not like '%new.type in (''start'', ''end'', ''day_off'')%' or v_src not like '%soundoff_store_not_served%'
     or position('pg_advisory_xact_lock' in v_src) > position('soundoff_period_closed' in v_src) then
    v_problems := v_problems || 'guard_soundoffs_period_backstop lost the guard lock (Start / End / day-off) or the period refusal'::text;
  end if;
  if not exists (select 1 from pg_trigger t where t.tgrelid = 'public.guard_soundoffs'::regclass and t.tgname = 'guard_soundoffs_period_backstop_trg' and not t.tgisinternal) then
    v_problems := v_problems || 'guard_soundoffs_period_backstop_trg is missing'::text;
  end if;

  if array_length(v_problems, 1) > 0 then
    raise exception 'guard_soundoff_locked_writes postcondition failed: %', array_to_string(v_problems, '; ');
  end if;
end
$post$;
