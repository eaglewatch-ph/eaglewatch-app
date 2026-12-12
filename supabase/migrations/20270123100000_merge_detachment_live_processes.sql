-- supabase/migrations/20270123100000_merge_detachment_live_processes.sql
-- EW #2924 PR 2 (live processes + requests, with #3145 folded in): merge_detachment(src, dst) carries every live process over instead of refusing (C10 is removed).
--
-- What changes (plan: ~/claude-notes/eaglewatch/2026-12-04-merge-detachment-2924-plan.md, Task 2; build brief 2026-12-07):
--   * guard requests (either site column) move; their open swap / consecutive-day-off votes are kept for everyone still in the projected electorate; an unused licence override follows its request's target.
--   * the licence ledger and the last status change of a moved guard are repointed in place; the merge is not a posting: a single-use 'relabel' grant (new kind + column relabel_from) lets licence_posting_guard
--     and licence_status_change_mark leave exactly that change alone.
--   * McDo reports and stores move without a send re-decision (mark + exemption); the chain key of every affected send is recomputed and the old and new groups are queued dirty; the recon-delete reset is exempt.
--   * the supervisor licence-notice outbox: pending rows are superseded, frozen / expired-lease rows move or are superseded, terminal rows move when their key is free; a live lease is refused (C5).
--   * new refusal C9 (an open day-off request whose guard is not at the kept site); new lock steps 7 (request subjects in the employee pass), 7b (the requests), 8b (the outbox), the sends of the report set (11, S), and
--     the arrival recheck covers requests.
--   * #3145 (the review relabel): the PARENT cells of the reviews being relabeled are locked FOR SHARE first, wherever they now are, before the review rows. Fixes the merge-vs-rederive_dtr_cell cycle.
--   * the 9e comment now says what apply_post_proposal does since #3178 (site row first, then the proposal).
--
-- Replaces, each md5-guarded against its newest predecessor below (body verbatim + the PR 2 lines only; signature, SECURITY, search_path, SET and ACL unchanged):
--   public.merge_detachment                      <- 20270119100100_merge_detachment_keeps_history.sql
--   public.licence_posting_guard                 <- 20261227100000_licence_posting_foundation.sql
--   public.licence_status_change_mark            <- 20270117100500_dayoff_return_status_change_record.sql
--   public.guard_uirs_mcdo_send_sync_upd         <- 20261228100200_mcdo_roving_stores.sql
--   public.stores_mcdo_post_move                 <- 20261228100200_mcdo_roving_stores.sql
--   public.mcdo_recon_franchise_reset            <- 20261228100200_mcdo_roving_stores.sql
--   public.guard_requests_seed_coguard_votes     <- 20261221100000_guard_request_filing_scope.sql
-- New: public.detachment_merge_exempt(uuid, uuid) (the Exemption binding check), public.detachment_merge_relabel_mark_stmt(), the INVOKER marks guard_requests_aa_merge_mark, trg_mcdo_aa_merge_mark (guard_uirs),
-- trg_stores_aa_merge_mark, trg_mcdo_recon_aa_merge_mark (each sorts before the trigger it serves; asserted below), the column licence_posting_grants.relabel_from and the widened kind CHECK.
--
-- Exemption binding (plan, Global constraints): an exemption fires only when ALL hold: the INVOKER mark saw current_user = the owner of merge_detachment; the merge's setting (ew.merge_relabel = '<src>><dst>') is set
-- around that one statement; this transaction has the merge record for exactly that pair; the row change is exactly src -> dst. A forged setting (a session role, or a same-owner function with no merge record) gets
-- the old behaviour.
--
-- Rollback ORDER: (1) the merge body first (re-run the predecessor's function section of 20270119100100, so no merge runs against old triggers while expecting the binding), (2) then the trigger functions (re-run each
-- predecessor's function section named above), (3) the marks may stay (they only copy a setting), (4) the grants CHECK / column last, and only once no 'relabel' grant exists (none outlives its transaction). That restores
-- the old CODE only: it cannot undo a merge that already committed - the merge record (detachment_merges / detachment_merge_rows) holds every row the merge's own statements deleted or overwrote (this PR adds the
-- removed vote rows and the superseded notice rows). Re-running the PR 1 body re-enables the interim C10 refusal.

-- 1. The licence grant kind 'relabel' ------------------------------------------------------------------------------------------------------------------------------------
do $ddl$
declare
  c record;
begin
  alter table public.licence_posting_grants add column if not exists relabel_from uuid;
  for c in select con.conname from pg_constraint con
            where con.conrelid = 'public.licence_posting_grants'::regclass and con.contype = 'c'
              and pg_get_constraintdef(con.oid) like '%kind%' and pg_get_constraintdef(con.oid) like '%override%' and pg_get_constraintdef(con.oid) not like '%relabel%' loop
    execute format('alter table public.licence_posting_grants drop constraint %I', c.conname);
  end loop;
  if not exists (select 1 from pg_constraint where conrelid = 'public.licence_posting_grants'::regclass and conname = 'licence_posting_grants_kind_check') then
    alter table public.licence_posting_grants add constraint licence_posting_grants_kind_check check (kind in ('override', 'reversal', 'bulk', 'label', 'op', 'relabel'));
  end if;
  if not exists (select 1 from pg_constraint where conrelid = 'public.licence_posting_grants'::regclass and conname = 'licence_posting_grants_relabel_chk') then
    alter table public.licence_posting_grants add constraint licence_posting_grants_relabel_chk check ((kind = 'relabel') = (relabel_from is not null));
  end if;
end
$ddl$;
comment on column public.licence_posting_grants.relabel_from is 'EW #2924: the site a merge_detachment relabel moves the employee away from (kind relabel only; a single-use row that lives for one statement of the merge transaction).';

-- 2. The exemption check and the INVOKER marks ----------------------------------------------------------------------------------------------------------------------------
create or replace function public.detachment_merge_exempt(p_src uuid, p_dst uuid)
returns boolean
language plpgsql
security definer
set search_path = public, pg_temp
as $fn$
declare
  v_mark text := coalesce(current_setting('ew.merge_mark', true), '');
begin
  if p_src is null or v_mark !~ '^[0-9a-f-]{36}>[0-9a-f-]{36}$' then return false; end if;
  if split_part(v_mark, '>', 1)::uuid is distinct from p_src then return false; end if;
  if p_dst is not null and split_part(v_mark, '>', 2)::uuid is distinct from p_dst then return false; end if;
  return exists (select 1 from public.detachment_merges m
                  where m.merge_txid = txid_current() and m.src_id = split_part(v_mark, '>', 1)::uuid and m.dst_id = split_part(v_mark, '>', 2)::uuid);
end
$fn$;
revoke all on function public.detachment_merge_exempt(uuid, uuid) from public, anon, authenticated, service_role;

-- statement-level twin of detachment_merge_relabel_mark() (20270119100100) for a BEFORE UPDATE statement trigger on guard_uirs
create or replace function public.detachment_merge_relabel_mark_stmt()
returns trigger
language plpgsql
set search_path = pg_catalog, pg_temp
as $fn$
begin
  perform set_config('ew.merge_mark', case
    when current_user = (select o.rolname from pg_catalog.pg_proc p join pg_catalog.pg_roles o on o.oid = p.proowner where p.oid = to_regprocedure('public.merge_detachment(uuid,uuid)'))
    then coalesce(current_setting('ew.merge_relabel', true), '') else '' end, true);
  return null;
end
$fn$;
revoke all on function public.detachment_merge_relabel_mark_stmt() from public, anon, authenticated;

drop trigger if exists guard_requests_aa_merge_mark on public.guard_requests;
create trigger guard_requests_aa_merge_mark before update of detachment_id on public.guard_requests
  for each row when (old.detachment_id is distinct from new.detachment_id) execute function public.detachment_merge_relabel_mark();
drop trigger if exists trg_mcdo_aa_merge_mark on public.guard_uirs;
create trigger trg_mcdo_aa_merge_mark before update of detachment_id on public.guard_uirs
  for each statement execute function public.detachment_merge_relabel_mark_stmt();
drop trigger if exists trg_stores_aa_merge_mark on public.stores;
create trigger trg_stores_aa_merge_mark before update of detachment_id on public.stores
  for each row when (old.detachment_id is distinct from new.detachment_id) execute function public.detachment_merge_relabel_mark();
drop trigger if exists trg_mcdo_recon_aa_merge_mark on public.mcdo_detachment_recon;
create trigger trg_mcdo_recon_aa_merge_mark before delete on public.mcdo_detachment_recon
  for each row execute function public.detachment_merge_relabel_mark();

-- 3. The restated trigger functions ---------------------------------------------------------------------------------------------------------------------------------------
do $pre_lpg$
begin
  if (select md5(p.prosrc) from pg_proc p where p.oid = 'public.licence_posting_guard()'::regprocedure) is distinct from '3923d09d601b5029e3d6e3097616278c' then
    raise exception 'public.licence_posting_guard() is not the body its newest migration left: restate from the current definition';
  end if;
end
$pre_lpg$;

CREATE OR REPLACE FUNCTION public.licence_posting_guard() RETURNS trigger
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = public, pg_temp
AS $$
DECLARE
  v_move_changed boolean := false;
  v_has_note boolean := false;
  v_mv uuid; v_rq uuid;
  v_live public.licence_applied_ops%ROWTYPE;
  v_new_id bigint;
  v_inverse boolean;
  v_has_live boolean := false;
  v_mode text;
  v_today date := public.licence_posting_today();
  v_state text;
  v_found boolean := false;
  v_kind text; v_path text; v_actor uuid; v_reason text;
  v_bulk boolean := false;
BEGIN
  IF TG_OP = 'UPDATE' THEN
    IF NEW.status IS NOT DISTINCT FROM OLD.status AND NEW.detachment_id IS NOT DISTINCT FROM OLD.detachment_id
       AND NEW.employee_type IS NOT DISTINCT FROM OLD.employee_type AND NEW.is_placeholder IS NOT DISTINCT FROM OLD.is_placeholder THEN
      RETURN NEW;
    END IF;
    -- #2924 PR 2: a store merge is not a posting. Exact: this transaction's single-use 'relabel' grant for this employee and src -> dst AND this transaction's merge record, and nothing but the site changed.
    IF NEW.status IS NOT DISTINCT FROM OLD.status AND NEW.employee_type IS NOT DISTINCT FROM OLD.employee_type AND NEW.is_placeholder IS NOT DISTINCT FROM OLD.is_placeholder
       AND OLD.detachment_id IS NOT NULL AND NEW.detachment_id IS DISTINCT FROM OLD.detachment_id
       AND EXISTS (SELECT 1 FROM public.licence_posting_grants g WHERE g.txid = txid_current() AND g.kind = 'relabel' AND g.employee_id = NEW.id
                    AND g.new_detachment_id IS NOT DISTINCT FROM NEW.detachment_id AND g.relabel_from = OLD.detachment_id)
       AND EXISTS (SELECT 1 FROM public.detachment_merges m WHERE m.merge_txid = txid_current() AND m.src_id = OLD.detachment_id AND m.dst_id = NEW.detachment_id) THEN
      RETURN NEW;
    END IF;
    v_move_changed := NEW.status IS DISTINCT FROM OLD.status OR NEW.detachment_id IS DISTINCT FROM OLD.detachment_id;
  END IF;

  -- 1. provenance ledger (UPDATE with a real status/store change)
  IF v_move_changed THEN
    WITH d AS (
      DELETE FROM public.licence_posting_grants g
       WHERE g.txid = txid_current() AND g.kind = 'op' AND g.employee_id = NEW.id
      RETURNING g.id, g.op_movement_id, g.op_request_id)
    SELECT d.op_movement_id, d.op_request_id INTO v_mv, v_rq FROM d ORDER BY d.id DESC LIMIT 1;
    v_has_note := FOUND;

    SELECT * INTO v_live FROM public.licence_applied_ops l WHERE l.employee_id = NEW.id AND l.superseded_at IS NULL;
    v_has_live := FOUND;

    IF v_has_note THEN
      -- rule 1: a noted change takes the new row's id first, supersedes the live row with superseded_by = that id, then inserts it
      v_new_id := nextval(pg_get_serial_sequence('public.licence_applied_ops', 'id'));
      IF v_has_live THEN
        UPDATE public.licence_applied_ops SET superseded_at = now(), superseded_by = v_new_id WHERE id = v_live.id;
      END IF;
      INSERT INTO public.licence_applied_ops (id, employee_id, movement_id, request_id, prior_status, prior_detachment_id, applied_status, applied_detachment_id, applied_txid)
      VALUES (v_new_id, NEW.id, v_mv, v_rq, OLD.status, OLD.detachment_id, NEW.status, NEW.detachment_id, txid_current());
    ELSIF v_has_live THEN
      v_inverse := OLD.status IS NOT DISTINCT FROM v_live.applied_status AND OLD.detachment_id IS NOT DISTINCT FROM v_live.applied_detachment_id
        AND ((NEW.status IS NOT DISTINCT FROM v_live.prior_status AND NEW.detachment_id IS NOT DISTINCT FROM v_live.prior_detachment_id)
             OR (NEW.status IS NOT DISTINCT FROM v_live.prior_status AND NEW.detachment_id IS NULL AND public.is_permanent_out_status(v_live.applied_status)));
      IF v_inverse THEN
        -- rule 2: the exact inverse spends the live row (spend before re-activate) and re-activates the row it had superseded
        UPDATE public.licence_applied_ops SET superseded_at = now() WHERE id = v_live.id;
        UPDATE public.licence_applied_ops SET superseded_at = NULL, superseded_by = NULL
         WHERE superseded_by = v_live.id AND applied_status IS NOT DISTINCT FROM NEW.status AND applied_detachment_id IS NOT DISTINCT FROM NEW.detachment_id;
      ELSIF v_live.applied_txid = txid_current() THEN
        -- rule 3: the operation finishing its own write (the lifecycle trigger's nested store clearing after an exit)
        UPDATE public.licence_applied_ops SET applied_status = NEW.status, applied_detachment_id = NEW.detachment_id WHERE id = v_live.id;
      ELSE
        -- rule 4: anything else supersedes; such a row is never re-activated
        UPDATE public.licence_applied_ops SET superseded_at = now() WHERE id = v_live.id;
      END IF;
    END IF;
  END IF;

  -- 2. not a posting: done (a scope flip of a posted, formerly exempt person is judged and logged, never refused)
  IF NOT public.licence_is_posting(CASE WHEN TG_OP = 'UPDATE' THEN OLD.status END, CASE WHEN TG_OP = 'UPDATE' THEN OLD.detachment_id END,
                                   NEW.status, NEW.detachment_id, TG_OP = 'INSERT') THEN
    IF TG_OP = 'UPDATE' AND (NEW.employee_type IS DISTINCT FROM OLD.employee_type OR NEW.is_placeholder IS DISTINCT FROM OLD.is_placeholder)
       AND NEW.status IN ('on_duty', 'borrowed', 'issued_assignment_order')
       AND (OLD.employee_type NOT IN ('guard', 'supervisor', 'sa') OR coalesce(OLD.is_placeholder, false)) THEN
      v_state := public.licence_posting_verdict(NEW.id, NEW.employee_type, NEW.is_placeholder, NEW.license_expiry_date, v_today);
      IF v_state IN ('expired', 'missing') THEN
        INSERT INTO public.licence_posting_events (employee_id, path, outcome, state, licence_expiry_date)
        VALUES (NEW.id, 'trigger', CASE WHEN public.licence_posting_mode() = 'enforce' THEN 'entered_scope_flagged' ELSE 'would_block' END, v_state, NEW.license_expiry_date);
      END IF;
    END IF;
    RETURN NEW;
  END IF;

  -- 3. consume one grant for exactly this write (single use); a bulk grant is looked up, never consumed
  DELETE FROM public.licence_posting_grants g
   WHERE g.id = (SELECT x.id FROM public.licence_posting_grants x
                  WHERE x.txid = txid_current() AND x.kind NOT IN ('bulk', 'op', 'relabel') AND x.employee_id = NEW.id
                    AND x.new_status IS NOT DISTINCT FROM NEW.status AND x.new_detachment_id IS NOT DISTINCT FROM NEW.detachment_id
                  ORDER BY (x.kind = 'label'), x.id LIMIT 1)
  RETURNING g.kind, g.path, g.actor_id, g.reason INTO v_kind, v_path, v_actor, v_reason;
  v_found := FOUND;
  IF NOT v_found THEN
    v_bulk := EXISTS (SELECT 1 FROM public.licence_posting_grants x WHERE x.txid = txid_current() AND x.kind = 'bulk');
  END IF;

  -- 4. verdict on NEW.* (INSERT and UPDATE alike)
  v_state := public.licence_posting_verdict(NEW.id, NEW.employee_type, NEW.is_placeholder, NEW.license_expiry_date, v_today);
  v_mode := public.licence_posting_mode();
  IF v_state IN ('valid', 'pending_renewal') THEN
    IF v_mode = 'report' AND NOT v_found AND NOT v_bulk THEN
      INSERT INTO public.licence_posting_events (employee_id, path, outcome, state, licence_expiry_date)
      VALUES (NEW.id, 'trigger', 'unlabelled_posting', v_state, NEW.license_expiry_date);
    END IF;
    RETURN NEW;
  END IF;

  -- 5. blocked
  IF v_found AND v_kind = 'override' THEN
    INSERT INTO public.licence_posting_events (employee_id, path, outcome, state, licence_expiry_date, actor_id, reason)
    VALUES (NEW.id, v_path, 'overridden', v_state, NEW.license_expiry_date, v_actor, v_reason);
    RETURN NEW;
  ELSIF v_found AND v_kind = 'reversal' THEN
    INSERT INTO public.licence_posting_events (employee_id, path, outcome, state, licence_expiry_date, actor_id)
    VALUES (NEW.id, v_path, 'restored_flagged', v_state, NEW.license_expiry_date, v_actor);
    RETURN NEW;
  ELSIF v_bulk THEN
    RETURN NEW;
  ELSIF v_mode = 'report' THEN
    INSERT INTO public.licence_posting_events (employee_id, path, outcome, state, licence_expiry_date)
    VALUES (NEW.id, CASE WHEN v_found THEN v_path ELSE 'trigger' END, 'would_block', v_state, NEW.license_expiry_date);
    RETURN NEW;
  END IF;
  RAISE EXCEPTION '%', CASE WHEN v_state = 'missing' THEN 'No licence expiry date on file'
                            ELSE 'Licence expired on ' || to_char(NEW.license_expiry_date, 'FMDD Mon YYYY') END
    USING ERRCODE = 'EWL01';
END
$$;
REVOKE ALL ON FUNCTION public.licence_posting_guard() FROM PUBLIC, anon, authenticated, service_role;

do $pre_lsm$
begin
  if (select md5(p.prosrc) from pg_proc p where p.oid = 'public.licence_status_change_mark()'::regprocedure) is distinct from 'a00fe98f5317dbf3939f1866d29d34e0' then
    raise exception 'public.licence_status_change_mark() is not the body its newest migration left: restate from the current definition';
  end if;
end
$pre_lsm$;

CREATE OR REPLACE FUNCTION public.licence_status_change_mark()
 RETURNS trigger
 LANGUAGE plpgsql
 VOLATILE SECURITY DEFINER
 SET search_path TO 'public', 'pg_catalog', 'pg_temp'
AS $function$
DECLARE
  v_claims text;
  v_role   text;
  v_uid    uuid;
  v_bad    boolean := false;
  v_writer text;
  v_op     record;
  v_n      int;
  v_inel   boolean;
  v_wmv    uuid;
  v_kind   text;
  v_src_op bigint;
  v_src_mv uuid;
BEGIN
  -- #2924 PR 2: a store merge is not a posting. Exact: this transaction's single-use 'relabel' grant for this employee and src -> dst AND this transaction's merge record, and nothing but the site changed.
  IF NEW.status IS NOT DISTINCT FROM OLD.status AND NEW.employee_type IS NOT DISTINCT FROM OLD.employee_type AND NEW.is_placeholder IS NOT DISTINCT FROM OLD.is_placeholder
     AND OLD.detachment_id IS NOT NULL AND NEW.detachment_id IS DISTINCT FROM OLD.detachment_id
     AND EXISTS (SELECT 1 FROM public.licence_posting_grants g WHERE g.txid = txid_current() AND g.kind = 'relabel' AND g.employee_id = NEW.id
                  AND g.new_detachment_id IS NOT DISTINCT FROM NEW.detachment_id AND g.relabel_from = OLD.detachment_id)
     AND EXISTS (SELECT 1 FROM public.detachment_merges m WHERE m.merge_txid = txid_current() AND m.src_id = OLD.detachment_id AND m.dst_id = NEW.detachment_id) THEN
    RETURN NULL;
  END IF;
  BEGIN
    v_claims := nullif(current_setting('request.jwt.claims', true), '');
    v_role := coalesce(v_claims::json ->> 'role', '');
    v_uid := auth.uid();
  EXCEPTION WHEN invalid_text_representation THEN
    v_uid := NULL;
    v_bad := true;
  END;
  v_writer := CASE
    WHEN v_bad THEN 'untrusted'
    WHEN v_uid IS NULL AND (v_claims IS NULL OR v_role = 'service_role') THEN 'system'
    WHEN public.licence_can_override() THEN 'deployment_editor'
    ELSE 'untrusted' END;

  -- the source. v_op = the rule-1 ledger row of THIS change (written by the BEFORE trigger of this transaction, tuples equal OLD / NEW)
  SELECT l.id, l.movement_id, l.request_id INTO v_op
  FROM   public.licence_applied_ops l
  WHERE  l.employee_id = NEW.id AND l.superseded_at IS NULL AND l.applied_txid = txid_current()
  AND    l.prior_status IS NOT DISTINCT FROM OLD.status AND l.prior_detachment_id IS NOT DISTINCT FROM OLD.detachment_id
  AND    l.applied_status IS NOT DISTINCT FROM NEW.status AND l.applied_detachment_id IS NOT DISTINCT FROM NEW.detachment_id;
  IF FOUND THEN
    IF v_op.request_id IS NOT NULL THEN
      v_kind := 'request'; v_src_op := v_op.id;                                   -- K3 never applies; K0 / K1 judge it
    ELSIF v_op.movement_id IS NOT NULL AND EXISTS (
            SELECT 1 FROM public.licence_movement_apply_witness w
            WHERE w.movement_id = v_op.movement_id AND w.guard_id = NEW.id AND w.movement_type = NEW.status AND w.applied_txid = txid_current() AND NOT w.ineligible) THEN
      v_kind := 'movement'; v_src_op := v_op.id; v_src_mv := v_op.movement_id;
    ELSE
      v_kind := 'unverified'; v_src_op := v_op.id;                                -- a note naming a movement nobody witnessed applied here
    END IF;
  ELSE
    -- every witness of this guard in this transaction is judged, whatever its type: an ineligible one, or one of another type than the status written (a duplicate retyped, then applied under the
    -- other status), is never the trusted 'unnoted' (R3-B1)
    SELECT count(*), min(w.movement_id::text)::uuid, coalesce(bool_or(w.ineligible OR w.movement_type IS DISTINCT FROM NEW.status), false) INTO v_n, v_wmv, v_inel
    FROM   public.licence_movement_apply_witness w
    WHERE  w.guard_id = NEW.id AND w.applied_txid = txid_current();
    IF v_inel THEN
      v_kind := 'unverified';                                                     -- an ineligible or other-typed movement was applied here: never trusted, with or without a ledger note
    ELSIF v_n = 1 THEN
      v_kind := 'movement'; v_src_mv := v_wmv;
    ELSIF v_n > 1 THEN
      v_kind := 'unverified';
    ELSE
      v_kind := 'unnoted';                                                        -- HR, reseed status grant, bare admin edit, bulk undo
    END IF;
  END IF;

  INSERT INTO public.licence_status_changes AS c (employee_id, change_id, prior_status, prior_detachment_id, new_status, new_detachment_id, writer, changed_by,
                                                  source_kind, source_op_id, source_movement_id, changed_txid, changed_on, changed_at)
  VALUES (NEW.id, nextval('public.licence_status_change_seq'), OLD.status, OLD.detachment_id, NEW.status, NEW.detachment_id, v_writer, v_uid,
          v_kind, v_src_op, v_src_mv, txid_current(), (clock_timestamp() AT TIME ZONE 'Asia/Manila')::date, now())
  ON CONFLICT (employee_id) DO UPDATE SET
    change_id = EXCLUDED.change_id, prior_status = EXCLUDED.prior_status, prior_detachment_id = EXCLUDED.prior_detachment_id, new_status = EXCLUDED.new_status,
    new_detachment_id = EXCLUDED.new_detachment_id, writer = EXCLUDED.writer, changed_by = EXCLUDED.changed_by, source_kind = EXCLUDED.source_kind,
    source_op_id = EXCLUDED.source_op_id, source_movement_id = EXCLUDED.source_movement_id, changed_txid = EXCLUDED.changed_txid, changed_on = EXCLUDED.changed_on,
    changed_at = EXCLUDED.changed_at;
  RETURN NULL;
END;
$function$;
REVOKE ALL ON FUNCTION public.licence_status_change_mark() FROM PUBLIC, anon, authenticated, service_role;

do $pre_gsu$
begin
  if (select md5(p.prosrc) from pg_proc p where p.oid = 'public.guard_uirs_mcdo_send_sync_upd()'::regprocedure) is distinct from '964dcf73282c20cf66146e2bb48f2249' then
    raise exception 'public.guard_uirs_mcdo_send_sync_upd() is not the body its newest migration left: restate from the current definition';
  end if;
end
$pre_gsu$;

create or replace function public.guard_uirs_mcdo_send_sync_upd() returns trigger
language plpgsql security definer set search_path = public, pg_temp as $fn$
declare
  v_rows jsonb;
  v_mark text := coalesce(current_setting('ew.merge_mark', true), '');
  v_src uuid;
  v_dst uuid;
  v_exempt boolean := false;
begin
  -- #2924 PR 2 (Exemption binding): a row whose ONLY watched change is detachment_id src -> dst is not a send change when the INVOKER mark saw the merge's owner, the merge's setting is set around this statement
  -- and this transaction has the merge record for exactly that pair; a row the client-id trigger changed in the same UPDATE differs in another watched column and stays a real change
  if v_mark ~ '^[0-9a-f-]{36}>[0-9a-f-]{36}$' then
    v_src := split_part(v_mark, '>', 1)::uuid;
    v_dst := split_part(v_mark, '>', 2)::uuid;
    v_exempt := public.detachment_merge_exempt(v_src, v_dst);
  end if;
  select coalesce(jsonb_agg(jsonb_build_object(
           'id', n.id,
           'sent', ((o.who_text, o.what_text, o.when_text, o.where_text, o.why_text, o.how_text, o.risk_category, o.incident_type,
                     o.store_id, (case when v_exempt and o.detachment_id = v_src then v_dst else o.detachment_id end), o.incident_date, o.guard_id, o.client_id, o.filed_at, o.mcdo_store_id)
                    is distinct from
                    (n.who_text, n.what_text, n.when_text, n.where_text, n.why_text, n.how_text, n.risk_category, n.incident_type,
                     n.store_id, n.detachment_id, n.incident_date, n.guard_id, n.client_id, n.filed_at, n.mcdo_store_id)),
           'type', ((o.risk_category, o.incident_type) is distinct from (n.risk_category, n.incident_type))) order by n.id), '[]'::jsonb)
    into v_rows
    from new_rows n join old_rows o on o.id = n.id
   where (o.who_text, o.what_text, o.when_text, o.where_text, o.why_text, o.how_text, o.risk_category, o.incident_type,
          o.store_id, (case when v_exempt and o.detachment_id = v_src then v_dst else o.detachment_id end), o.incident_date, o.guard_id, o.client_id, o.review_status, o.deleted_at, o.filed_at, o.mcdo_store_id)
         is distinct from
         (n.who_text, n.what_text, n.when_text, n.where_text, n.why_text, n.how_text, n.risk_category, n.incident_type,
          n.store_id, n.detachment_id, n.incident_date, n.guard_id, n.client_id, n.review_status, n.deleted_at, n.filed_at, n.mcdo_store_id);
  if v_rows = '[]'::jsonb then return null; end if;
  perform public.mcdo_sync_guard_rows(v_rows);
  return null;
end
$fn$;
revoke all on function public.guard_uirs_mcdo_send_sync_upd() from public, anon, authenticated;
grant execute on function public.guard_uirs_mcdo_send_sync_upd() to service_role;

do $pre_spm$
begin
  if (select md5(p.prosrc) from pg_proc p where p.oid = 'public.stores_mcdo_post_move()'::regprocedure) is distinct from '7feef72d6e2fa0aa846ef796925d792e' then
    raise exception 'public.stores_mcdo_post_move() is not the body its newest migration left: restate from the current definition';
  end if;
end
$pre_spm$;

create or replace function public.stores_mcdo_post_move() returns trigger
language plpgsql security definer set search_path = public, pg_temp as $fn$
begin
  if old.detachment_id is not distinct from new.detachment_id then return null; end if;
  -- #2924 PR 2 (Exemption binding): the merge moving a store src -> dst is not a store moving between posts: the merge re-keys the sends of its reports itself
  if public.detachment_merge_exempt(old.detachment_id, new.detachment_id) then return null; end if;
  -- The destination post's row FOR SHARE (a list edit holds it FOR NO KEY UPDATE): an edit of the destination list either committed before this point
  -- (its reports are re-decided below with the new list) or waits for this move, so its report selection sees the moved site. New edge: stores -> detachments
  -- (the same one mcdo_link_store and the code-sync trigger already take); taken BEFORE the report pre-lock, as every list-edit path does.
  if new.detachment_id is not null then perform 1 from public.detachments d where d.id = new.detachment_id for share; end if;
  perform 1 from public.guard_uirs g where g.store_id = new.id and g.detachment_id is null order by g.id for share of g;
  perform public.invalidate_mcdo_sends(
    p_uir_ids => coalesce(array(select g.id from public.guard_uirs g where g.store_id = new.id and g.detachment_id is null order by g.id), '{}'::uuid[]),
    p_reason => 'store_post_move');
  return null;
end
$fn$;
revoke all on function public.stores_mcdo_post_move() from public, anon, authenticated;
grant execute on function public.stores_mcdo_post_move() to service_role;

do $pre_rfr$
begin
  if (select md5(p.prosrc) from pg_proc p where p.oid = 'public.mcdo_recon_franchise_reset()'::regprocedure) is distinct from '249d14d1a5795c2b8ade38f44c5d2a43' then
    raise exception 'public.mcdo_recon_franchise_reset() is not the body its newest migration left: restate from the current definition';
  end if;
end
$pre_rfr$;

create or replace function public.mcdo_recon_franchise_reset() returns trigger
language plpgsql security definer set search_path = public, pg_temp as $fn$
declare
  v_old text;
  v_new text;
  v_det uuid;
begin
  v_old := case when TG_OP <> 'INSERT' then OLD.classification end;
  v_new := case when TG_OP <> 'DELETE' then NEW.classification end;
  -- #2924 PR 2 (Exemption binding): the merge dropping src's own mark and list (its reports already moved): nothing to reset
  if TG_OP = 'DELETE' and public.detachment_merge_exempt(OLD.detachment_id, null) then return null; end if;
  if v_old is not distinct from v_new then return null; end if;
  if coalesce(v_old, '') not in ('franchise', 'roving') and coalesce(v_new, '') not in ('franchise', 'roving') then return null; end if;
  v_det := case when TG_OP = 'DELETE' then OLD.detachment_id else NEW.detachment_id end;
  -- the FK cascade of a deleted post: the detachments row is already gone (and took its list rows), so there is nothing to reset
  if not exists (select 1 from public.detachments d where d.id = v_det) then return null; end if;
  if v_old = 'roving' then
    delete from public.mcdo_roving_stores where detachment_id = v_det;
    perform 1 from public.guard_uirs g left join public.stores st on st.id = g.store_id
     where coalesce(g.detachment_id, st.detachment_id) = v_det order by g.id for share of g;
  end if;
  perform public.invalidate_mcdo_sends(p_detachment_id => v_det,
    p_reason => case when v_old = 'franchise' or v_new = 'franchise' then 'franchise' else 'roving' end);
  return null;
end
$fn$;
revoke all on function public.mcdo_recon_franchise_reset() from public, anon, authenticated;

do $pre_sev$
begin
  if (select md5(p.prosrc) from pg_proc p where p.oid = 'public.guard_requests_seed_coguard_votes()'::regprocedure) is distinct from '7172e7a757be426c28bc7434a6c34f2a' then
    raise exception 'public.guard_requests_seed_coguard_votes() is not the body its newest migration left: restate from the current definition';
  end if;
end
$pre_sev$;

CREATE OR REPLACE FUNCTION public.guard_requests_seed_coguard_votes()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
SET lock_timeout = '5s'
AS $$
DECLARE
  -- the exclusion list of lib/guard-requests/notifications.ts COGUARD_EXCLUDED_STATUSES (parity test: coguard-excluded-parity.test.ts)
  c_excluded constant text[] := ARRAY['dismissed','backout','resigned','awol_permanent','deceased','awol_unverified','awol_confirmed','awol_notice_sent'];
  v_judge    boolean;
  v_agree    integer;
  v_disagree integer;
  v_merge    uuid;
  v_kept     integer;
  v_removed  integer;
BEGIN
  -- only an OPEN swap / consecutive-DO request has co-guards; a closed request is never seeded, re-seeded or judged (its votes are history)
  IF NEW.request_type NOT IN ('swap_day_off', 'consecutive_day_off') OR NEW.status NOT IN ('pending', 'flagged') THEN
    RETURN NULL;
  END IF;
  -- #2924 PR 2 (Exemption binding): a store merge relabelling an OPEN request src -> dst (owner mark + the merge's setting + this transaction's merge record + nothing else changed) keeps the vote rows (cast or not) of
  -- everyone in the PROJECTED electorate (the filter of the INSERT below, evaluated after the employees moved), records and deletes the rows of everyone else (no voting authority survives a transfer) and seeds
  -- no_response for electorate members with no row; no re-judging of the subject (the merge's C9 check did), no reset of cast votes.
  IF TG_OP = 'UPDATE' AND OLD.detachment_id IS DISTINCT FROM NEW.detachment_id
     AND (OLD.start_date, OLD.end_date, OLD.subject_guard_id) IS NOT DISTINCT FROM (NEW.start_date, NEW.end_date, NEW.subject_guard_id)
     AND public.detachment_merge_exempt(OLD.detachment_id, NEW.detachment_id) THEN
    SELECT m.id INTO v_merge FROM public.detachment_merges m WHERE m.merge_txid = txid_current() AND m.src_id = OLD.detachment_id AND m.dst_id = NEW.detachment_id;
    WITH d AS (
           DELETE FROM public.guard_request_coguard_votes v
            WHERE v.request_id = NEW.id
              AND NOT EXISTS (SELECT 1 FROM public.employees e WHERE e.id = v.coguard_id AND e.detachment_id = NEW.detachment_id AND e.id <> NEW.subject_guard_id AND e.status <> ALL (c_excluded))
            RETURNING v.*),
         r AS (
           INSERT INTO public.detachment_merge_rows (merge_id, table_name, action, row_id, row)
             SELECT v_merge, 'guard_request_coguard_votes', 'deleted', d.id::text, to_jsonb(d) FROM d
             RETURNING 1)
    SELECT count(*) INTO v_removed FROM d;
    SELECT count(*) INTO v_kept FROM public.guard_request_coguard_votes v WHERE v.request_id = NEW.id;
    INSERT INTO public.guard_request_coguard_votes (request_id, coguard_id, vote)
    SELECT NEW.id, e.id, 'no_response'
      FROM public.employees e
     WHERE e.detachment_id = NEW.detachment_id AND e.id <> NEW.subject_guard_id AND e.status <> ALL (c_excluded)
       AND NOT EXISTS (SELECT 1 FROM public.guard_request_coguard_votes v WHERE v.request_id = NEW.id AND v.coguard_id = e.id);
    IF v_kept + v_removed > 0 THEN
      INSERT INTO public.guard_request_audit (request_id, from_status, to_status, actor_id, actor_role, reason)
      VALUES (NEW.id, NEW.status, NEW.status, auth.uid(), 'cron', format('votes kept: store merged (%s kept, %s removed)', v_kept, v_removed));
    END IF;
    RETURN NULL;
  END IF;
  -- R1-F1: the store that defines the co-guards must be the SUBJECT GUARD's store, for every role (the filer's only check used to be the server action's).
  -- Judged on INSERT and when the subject / store CHANGES (never on a date-only edit, so an existing row, or a guard moved to another store since filing,
  -- keeps its unrelated edits). The AFTER trigger raises inside the statement: nothing is written. #2321: judged ONLY for an OPEN request (pending / flagged: the
  -- only ones that have an electorate), AFTER the closed-request return above, so a hand repair or a store merge that re-points a closed (approved / cancelled)
  -- swap / consecutive-DO request to another store or guard no longer aborts on a guard who has since moved.
  v_judge := TG_OP = 'INSERT';
  IF TG_OP = 'UPDATE' THEN
    v_judge := (OLD.subject_guard_id, OLD.detachment_id) IS DISTINCT FROM (NEW.subject_guard_id, NEW.detachment_id);
  END IF;
  IF v_judge AND NEW.request_type IN ('swap_day_off', 'consecutive_day_off')
     AND (SELECT e.detachment_id FROM public.employees e WHERE e.id = NEW.subject_guard_id) IS DISTINCT FROM NEW.detachment_id THEN
    RAISE EXCEPTION 'guard request: the subject guard does not belong to the request''s store' USING ERRCODE = '42501';
  END IF;

  IF TG_OP = 'UPDATE' THEN
    -- R1-B1: the re-seed discards every vote; when any agree / disagree was cast, ONE audit row records who did it and how many (counts only). The rows
    -- are counted from the DELETE itself, so no vote can land between the count and the delete. R2-F1: actor_id is the caller (who did it), but
    -- actor_role is always the system label 'cron' (the admin activity view shows "System"): the audit INSERT policy admits no session-written 'cron' row (its
    -- admin branch excludes 'cron', its supervisor branch needs 'supervisor'), so neither the filer nor an admin-tier user can fabricate this row. The
    -- reason prefix matches none of the materialize cron's anchored LIKEs.
    WITH d AS (DELETE FROM public.guard_request_coguard_votes WHERE request_id = NEW.id RETURNING vote)
    SELECT count(*) FILTER (WHERE d.vote = 'agree'), count(*) FILTER (WHERE d.vote = 'disagree') INTO v_agree, v_disagree FROM d;
    IF v_agree + v_disagree > 0 THEN
      INSERT INTO public.guard_request_audit (request_id, from_status, to_status, actor_id, actor_role, reason)
      VALUES (NEW.id, NEW.status, NEW.status, auth.uid(),
              'cron',
              format('coguard votes reset: %s agree and %s disagree vote(s) discarded when the request dates, store or subject changed', v_agree, v_disagree));
    END IF;
  END IF;
  INSERT INTO public.guard_request_coguard_votes (request_id, coguard_id, vote)
  SELECT NEW.id, e.id, 'no_response'
    FROM public.employees e
   WHERE e.detachment_id = NEW.detachment_id
     AND e.id <> NEW.subject_guard_id
     AND e.status <> ALL (c_excluded);
  RETURN NULL;
END
$$;
REVOKE ALL ON FUNCTION public.guard_requests_seed_coguard_votes() FROM PUBLIC, anon, authenticated, service_role;

-- 4. merge_detachment ------------------------------------------------------------------------------------------------------------------------------------------------------
do $pre_merge$
begin
  if (select md5(p.prosrc) from pg_proc p where p.oid = 'public.merge_detachment(uuid,uuid)'::regprocedure) is distinct from '462baa7381a7bf716c4cfb6cdfdbaf42' then
    raise exception 'public.merge_detachment(uuid,uuid) is not the body its newest migration left: restate from the current definition';
  end if;
end
$pre_merge$;

create or replace function public.merge_detachment(src uuid, dst uuid)
 returns void
 language plpgsql
 security definer
 set search_path to 'public', 'extensions', 'pg_temp'
as $function$
declare
  v_guards  uuid[] := '{}';
  v_g       uuid;
  v_emps    uuid[] := '{}';
  v_r       record;
  v_src     detachments%rowtype;
  v_dst     detachments%rowtype;
  v_merge   uuid;
  v_actor   uuid;
  v_n       integer;
  v_max     integer;
  v_rn      integer;
  v_code    text;
  v_name    text;
  v_used    text[];
  v_drop_role boolean;
  v_pcodes  text[];
  v_proles  text[];
  v_pieces  daterange[];
  v_p       daterange;
  v_first   boolean;
  v_stpl    uuid;
  v_dtpl    uuid;
  v_scur    uuid;
  v_dcur    uuid;
  v_src_linked boolean;
  v_dst_linked boolean;
  v_src_cls text;
  v_dst_cls text;
  v_mcdo    text := 'none';
  v_tbl     text;
  v_cond    text;
  v_dstset  text;
  v_uirs    uuid[] := '{}';
  v_pickrep uuid[] := '{}';
  v_newpick uuid[] := '{}';
  v_reqsubj uuid[] := '{}';
  v_dstlocked uuid[] := '{}';
  v_reqs    uuid[] := '{}';
  v_grants  bigint[] := '{}';
  v_chain   text[] := '{}';
  v_uirset  uuid[] := '{}';
  v_keep    boolean;
begin
  ---- Phase L: locks, one order for every writer ---------------------------------------------------------------------------------------------------------------------
  -- 1. isolation (every "wait on a lock, then re-scan" step below needs a fresh snapshot per statement) and the ids
  if current_setting('transaction_isolation') <> 'read committed' then
    raise exception 'Run the merge on its own, not inside a repeatable-read or serializable transaction.' using errcode = 'P0001';
  end if;
  -- #2857 R1-B1: a NULL makes `src = dst` NULL (the guard is skipped) and the notice FK allows NULL: refuse before any lock or move
  if src is null or dst is null then raise exception 'src and dst must not be null'; end if;
  if src = dst then raise exception 'src and dst are equal'; end if;

  -- 2. the store-group renumber advisory, unconditionally (single-argument hashtext: the key every other taker uses)
  perform pg_advisory_xact_lock(hashtext('store_group_renumber'));

  -- 3. #2573: the guard locks first (ascending, the key every locked writer takes), then the moves below are restricted to that locked set
  for v_g in
    select x.g from (select guard_id as g from guard_soundoffs where detachment_id = src
                     union select guard_id from dtr_entries where detachment_id = src) x order by x.g
  loop
    perform pg_advisory_xact_lock(hashtextextended('guard_soundoff_guard:' || v_g::text, 0));
    v_guards := v_guards || v_g;
  end loop;

  -- 4. mcdo_stores: ONE ascending loop over the rows linked to either site (FOR UPDATE) and the stores on either site's roving list (FOR KEY SHARE)
  for v_r in
    select x.id, bool_or(x.lnk) as lnk
      from (select s.id, true as lnk from mcdo_stores s where s.detachment_id in (src, dst)
            union all select rs.mcdo_store_id, false from mcdo_roving_stores rs where rs.detachment_id in (src, dst)) x
     group by x.id order by x.id
  loop
    if v_r.lnk then
      perform 1 from mcdo_stores where id = v_r.id for update;
    else
      perform 1 from mcdo_stores where id = v_r.id for key share;
    end if;
  end loop;

  -- 5. the store rows of both sites (a filer holds a store FOR SHARE and then waits on the site row: lock them first, ascending)
  perform 1 from stores where detachment_id in (src, dst) order by id for no key update;

  -- 6. DMC documents of src (all) and dst (live)
  perform 1 from dmc_documents where detachment_id = src or (detachment_id = dst and voided_at is null) order by id for update;

  -- 7. ONE ascending FOR NO KEY UPDATE pass over the employees at src UNION the subject guard of every request that names src in either column (any status), before any site row (a transfer holds the
  --    employee and then wants the site; a request writer holds its guard and then the request). v_emps stays the employees AT src (it feeds the letter loop and the arrival recheck); the request subjects are kept apart.
  select coalesce(array_agg(e.id order by e.id) filter (where e.detachment_id = src), '{}'),
         coalesce(array_agg(e.id order by e.id) filter (where e.id in (select r.subject_guard_id from guard_requests r where r.detachment_id = src or r.admin_assigned_detachment_id = src)), '{}'),
         coalesce(array_agg(e.id order by e.id) filter (where e.detachment_id = dst), '{}')
    into v_emps, v_reqsubj, v_dstlocked
    from (select id, detachment_id from employees
           where detachment_id = src
              or id in (select r.subject_guard_id from guard_requests r where r.detachment_id = src or r.admin_assigned_detachment_id = src)
              -- (R1-B7) the kept site's own guards when an open swap / consecutive-DO request moves across: the vote trigger seeds each of them a vote row, whose co-guard foreign key wants a guard lock a
              -- materialization already holds (guard FOR UPDATE, then the site row in its movement insert, which this merge holds from step 9): lock the projected electorate before any site row
              or (detachment_id = dst and exists (select 1 from guard_requests r where r.detachment_id = src and r.request_type in ('swap_day_off', 'consecutive_day_off') and r.status in ('pending', 'flagged')))
              -- (R1-F1) the guards whose ledger / status-change rows name src (a guard transferred out of src earlier): the relabel below rewrites those rows, and a direct employee update of such a guard
              -- supersedes its live ledger row before its site foreign key wants the site row this merge holds
              or id in (select o.employee_id from licence_applied_ops o where o.prior_detachment_id = src or o.applied_detachment_id = src)
              or id in (select c.employee_id from licence_status_changes c where c.prior_detachment_id = src or c.new_detachment_id = src)
           order by id for no key update) e;

  -- 7b. the requests that name src (either column, any status), FOR NO KEY UPDATE ascending, right after the employees and before the letters (guard -> request: the order of materialize_one_request,
  --     gm_revert_request_restoring_guard and licence_dayoff_return_grant). A vote writer cannot close a cycle: guard_request_coguard_votes_open_lock locks the vote row (its own UPDATE) and then the request
  --     FOR SHARE NOWAIT, so against a merge that holds the request it fails at once (55P03, "try again"); a vote that got there first makes the merge wait here until it commits.
  select coalesce(array_agg(r.id order by r.id), '{}') into v_reqs
    from (select id from guard_requests where detachment_id = src or admin_assigned_detachment_id = src order by id for no key update) r;

  -- 8. letter serialization (#2948): the resignation advisory of each src employee ascending, THEN the letter rows filed at src
  foreach v_g in array v_emps loop
    perform resignation_lock(v_g);
  end loop;
  perform 1 from employee_document_records where filing_site_id = src order by id for update;

  -- 8b. the licence-notice outbox (enqueue takes this advisory and then its outbox rows; claim is SKIP LOCKED; deliver_in_app locks its outbox row and then inserts a supervisor_notifications row, whose foreign
  --     key wants the site row): the advisory, then the supervisor rows of src / dst ascending (their members follow their outbox row), all BEFORE the site rows. None of those three functions takes an employee,
  --     a resignation lock, a letter or a request row while it holds the advisory or an outbox row (read s44: enqueue 20261231100300, claim 20261231100300, deliver_in_app 20261227100200), so this step closes no cycle.
  perform pg_advisory_xact_lock(hashtextextended('doc201_licence_notice', 0));
  perform 1 from doc201_licence_notice_outbox where recipient_role = 'supervisor' and detachment_id in (src, dst) order by id for update;

  -- 9. detachments: ONE ascending loop over {src, dst} (FOR UPDATE) and, when src's client numbers its sites without gaps, every other site of that client (FOR NO KEY UPDATE:
  --    the commit-time renumber updates their store_group)
  for v_r in
    select d.id, (d.id in (src, dst)) as strong
      from detachments d
     where d.id in (src, dst)
        or (d.client_id is not null
            and d.client_id = (select s.client_id from detachments s where s.id = src)
            and coalesce((select c.gapless_store_groups from clients c where c.id = d.client_id), false))
     order by d.id
  loop
    if v_r.strong then
      perform 1 from detachments where id = v_r.id for update;
    else
      perform 1 from detachments where id = v_r.id for no key update;
    end if;
  end loop;
  select * into v_src from detachments where id = src;
  if not found then raise exception 'Detachment % was not found — check the ID.', src using errcode = 'P0001'; end if;
  select * into v_dst from detachments where id = dst;
  if not found then raise exception 'Detachment % was not found — check the ID.', dst using errcode = 'P0001'; end if;

  -- 9b. the supervisor-write advisory is TRIED, never waited for (two existing writers take it in opposite orders relative to the site / employee rows)
  if not pg_try_advisory_xact_lock(hashtext('sa_territory_write')) then
    raise exception 'Someone is changing supervisor assignments right now — run the merge again in a minute.' using errcode = 'P0001';
  end if;

  -- 9c. (R1-B3) the DAR clash recorder inserts a clash naming a site with only the guard-day advisory (no foreign key, no lock on the site): an uncommitted one is invisible to C3
  --     and would outlive the deleted site. A SHARE lock on the clash table waits out every in-flight writer and holds new ones back until this transaction ends. It is TRIED, never
  --     waited for: a DAR save that holds its clash row and then wants a site row FOR SHARE would otherwise wait on this merge (which holds the site rows) while the merge waits on it.
  --     B order (the recorder arrived first and is waiting for this lock): dar_record_claim_clash now takes the attempt site FOR KEY SHARE before it writes (2b), so it either waited
  --     for step 9 above (and finds the site gone) or holds the row and this merge waited at step 9 for its commit, before this lock.
  begin
    lock table public.dar_claim_clashes in share mode nowait;
  exception when lock_not_available then
    raise exception 'Someone is saving a DAR clash right now — run the merge again in a minute.' using errcode = 'P0001';
  end;

  -- 9d. (R1-B6) the McDo lock order is MS -> D -> RC -> R -> G -> S -> C (20270116100200): the reports (guard_uirs, G) of both sites, ascending id, after the site rows; then (11, S) the sends of that report set
  --     through mcdo_lock_send_rows (the report FOR SHARE, then the send row FOR UPDATE, report-major ascending), so an approval that creates a send waits here or has committed it before the chain keys are read below.
  select coalesce(array_agg(x.id order by x.id), '{}') into v_uirset
    from (select g.id from guard_uirs g left join stores st on st.id = g.store_id
           where g.detachment_id in (src, dst) or (g.detachment_id is null and st.detachment_id in (src, dst))
           order by g.id for no key update of g) x;
  perform mcdo_lock_send_rows(v_uirset);

  -- 9e. (R3-B4, R5-F1; owner 12-05: refuse while src has an open proposal) the source's open proposals and the kept site's open non-template proposal are locked together (ascending id) before any
  --     write: apply_post_proposal now takes the proposal's site row FOR KEY SHARE first and then the proposal (20270122100000, #3178), so it waits at step 9 before it holds any proposal; save_post_proposal_draft still locks the proposal and then its items / posts, which is why the proposals are locked here before any post (taking the posts first could deadlock with a draft save that holds its proposal), and a
  --     draft save of the kept site committed after the item read below would change the codes and roles this merge reserves. The same pass makes check C11 hold: a source proposal that is open
  --     now stays open (a submit, withdraw, approve or reject waits here) and none can be created behind the check: a new draft is an insert, whose foreign key to the site waits for the site row locked FOR UPDATE at
  --     step 9, and then fails because the site is gone.
  perform 1 from detachment_post_proposals
   where status in ('draft', 'submitted') and (detachment_id = src or (detachment_id = dst and template_name is null)) order by id for update;

  -- 10. arrival rechecks: anything that reached src after steps 3 / 7 was not locked
  if exists (select 1 from employees where detachment_id = src and id <> all (v_emps))
     or exists (select 1 from guard_soundoffs where detachment_id = src and guard_id <> all (v_guards))
     or exists (select 1 from dtr_entries where detachment_id = src and guard_id <> all (v_guards))
     or exists (select 1 from guard_requests where (detachment_id = src or admin_assigned_detachment_id = src) and id <> all (v_reqs)) then
    raise exception 'New filings arrived at this store during the merge — run it again.' using errcode = 'P0001';
  end if;
  -- (R2-B3, R2-F1) the kept site's guards are locked at step 7 only when an open swap / consecutive-DO request at src was visible to that statement, and only those already at dst when it ran: a guard that reached dst since,
  -- or a request filed while step 7 waited on its subject (so v_reqs now holds it), leaves a vote-seed target no lock covers (the R1-B7 deadlock with a materialization). Refuse the same way as an arrival at src.
  if exists (select 1 from guard_requests where id = any (v_reqs) and detachment_id = src and request_type in ('swap_day_off', 'consecutive_day_off') and status in ('pending', 'flagged'))
     and exists (select 1 from employees where detachment_id = dst and id <> all (v_dstlocked)) then
    raise exception 'New filings arrived at this store during the merge — run it again.' using errcode = 'P0001';
  end if;

  ---- Phase C: checks (nothing has been written) ----------------------------------------------------------------------------------------------------------------------
  -- C2: the same client (both null = same)
  if v_src.client_id is distinct from v_dst.client_id then
    raise exception 'These sites belong to different clients — they are not duplicates, so they can''t be merged.' using errcode = 'P0001';
  end if;
  -- C3 (owner Q1): DAR lines at src need a payroll review; so does an unresolved clash and a decided "count at the attempt site" that waits for its filing (resolved, not moved).
  -- (R2-B6) "decided" is the office's newest decision for the guard-day (dar__claim_decision, the one definition): a count_at_attempt row a later decision superseded is history, never moved.
  if exists (select 1 from dar_entries where detachment_id = src)
     or exists (select 1 from dar_handover_notes where detachment_id = src)
     or exists (select 1 from dar_payroll_claims where detachment_id = src)
     or exists (select 1 from dtr_entries where detachment_id = src and source = 'dar')
     or exists (select 1 from dar_claim_clashes where resolved_at is null and (holder_detachment_id = src or attempt_detachment_id = src))
     or exists (select 1 from (select distinct c.guard_id, c.work_date from dar_claim_clashes c
                                where c.resolution = 'count_at_attempt' and c.moved_at is null and (c.holder_detachment_id = src or c.attempt_detachment_id = src)) x
                 cross join lateral dar__claim_decision(x.guard_id, x.work_date) d
                where d.resolution = 'count_at_attempt' and d.moved_at is null and (d.holder_detachment_id = src or d.attempt_detachment_id = src)) then
    raise exception 'This site has DAR lines — merging it needs a payroll review; not supported.' using errcode = 'P0001';
  end if;
  -- C4: one site linked to a McDo store and the other marked franchise
  v_src_linked := exists (select 1 from mcdo_stores where detachment_id = src);
  v_dst_linked := exists (select 1 from mcdo_stores where detachment_id = dst);
  select classification into v_src_cls from mcdo_detachment_recon where detachment_id = src;
  select classification into v_dst_cls from mcdo_detachment_recon where detachment_id = dst;
  if (v_src_linked and v_dst_cls = 'franchise') or (v_dst_linked and v_src_cls = 'franchise') then
    raise exception 'One site is linked to a McDo store and the other is marked franchise — fix it on the McDo page first.' using errcode = 'P0001';
  end if;
  -- C5: a supervisor licence notice of src is being sent right now (live lease, colliding or not): its frozen email was addressed for src's supervisors, and a move would let the worker send it under dst
  if exists (select 1 from doc201_licence_notice_outbox where recipient_role = 'supervisor' and detachment_id = src and state = 'sending' and claimed_at >= now() - interval '15 minutes') then
    raise exception 'A licence notice for this site is being sent right now — run the merge again in a few minutes.' using errcode = 'P0001';
  end if;
  -- C9: an open (pending / flagged) swap or consecutive-day-off request at src whose subject guard's PROJECTED site (src becomes dst) is not dst, a guard with no site included: the request would name a store its guard is not at
  if exists (select 1 from guard_requests r left join employees e on e.id = r.subject_guard_id
              where r.detachment_id = src and r.request_type in ('swap_day_off', 'consecutive_day_off') and r.status in ('pending', 'flagged')
                and (case when e.detachment_id = src then dst else e.detachment_id end) is distinct from dst) then
    raise exception 'An open day-off request at this site is for a guard who is not at the kept site — decide or cancel it first.' using errcode = 'P0001';
  end if;
  -- C11 (owner 12-05: refuse while src has an open proposal): a draft or submitted post proposal at the source (a named template is not one) is decided by staff first (submit a draft, then approve or reject it; withdrawing a submitted one only returns it to draft); the rows were locked at 9e.
  -- Rejected and approved proposals are history and move with the rest.
  if exists (select 1 from detachment_post_proposals where detachment_id = src and status in ('draft', 'submitted') and template_name is null) then
    raise exception '% has an open post proposal. Approve or reject it (submit a draft first) before merging.', v_src.name using errcode = 'P0001';
  end if;

  ---- Phase W: the writes ------------------------------------------------------------------------------------------------------------------------------------------------
  -- the merge record is the first write
  v_actor := nullif(nullif(current_setting('request.jwt.claims', true), '')::jsonb ->> 'sub', '')::uuid;
  insert into detachment_merges (src_id, src_name, src_snapshot, dst_id, dst_name, merged_by)
  values (src, v_src.name, to_jsonb(v_src), dst, v_dst.name, v_actor)
  returning id into v_merge;

  -- detachment_supervisors, BEFORE stores (the SA store-assignment triggers on stores read dst's final SA set): Q3 (dst has a Security Assistant: src's is removed; a Security
  -- Assistant is employee_type 'sa' OR position 'Security Assistant' on both sides, the reclassify_employee test, 20261112100000:269), then a
  -- person already supervising dst is dropped from src; both recorded
  with d as (
    delete from detachment_supervisors s
     where s.detachment_id = src
       and ((exists (select 1 from detachment_supervisors x join employees xe on xe.id = x.employee_id
                      where x.detachment_id = dst and (xe.employee_type = 'sa' or x.position = 'Security Assistant'))
             and exists (select 1 from employees se where se.id = s.employee_id and (se.employee_type = 'sa' or s.position = 'Security Assistant')))
            or exists (select 1 from detachment_supervisors x where x.detachment_id = dst and x.employee_id = s.employee_id))
    returning s.*)
  insert into detachment_merge_rows (merge_id, table_name, action, row_id, row)
    select v_merge, 'detachment_supervisors', 'deleted', d.id::text, to_jsonb(d) from d;
  UPDATE detachment_supervisors  SET detachment_id = dst WHERE detachment_id = src;

  UPDATE augmentation_reports    SET detachment_id = dst WHERE detachment_id = src;
  -- branch_guard_slots has UNIQUE(detachment_id, slot_number): the clash is recorded, then dropped
  with d as (
    delete from branch_guard_slots s where s.detachment_id = src
       and s.slot_number in (select x.slot_number from branch_guard_slots x where x.detachment_id = dst)
    returning s.*)
  insert into detachment_merge_rows (merge_id, table_name, action, row_id, row)
    select v_merge, 'branch_guard_slots', 'deleted', d.id::text, to_jsonb(d) from d;
  UPDATE branch_guard_slots      SET detachment_id = dst WHERE detachment_id = src;

  -- (R3-B1) a date both sites have a snapshot on, where the source's row is its pool MAIN and the kept site's row a sub-site of that pool: the collision step below drops the source's row, and
  -- the kept row (no figures of its own: the writer fills the pool columns on the main row only) is then re-stamped as its own main (below), which readSnapshotAtom reads as figures of 0.
  -- It takes the dropped main's pool figures first (its pre-image recorded)
  -- (R4-B1) compute_demand_snapshot upserts today's row of each site without touching a detachments row, so the site lock does not hold it back: both rows of each such date are locked (FOR UPDATE,
  -- ascending) before the copy, so the pre-image and the figures are the rows as the last refresh left them, never the version the refresh was about to replace
  perform 1 from demand_snapshots
   where detachment_id in (src, dst)
     and snapshot_date in (select m.snapshot_date from demand_snapshots m where m.detachment_id = src and m.pool_detachment_id = src)
   order by snapshot_date, detachment_id for update;
  insert into detachment_merge_rows (merge_id, table_name, action, row_id, row)
    select v_merge, 'demand_snapshots', 'before_update', d.id::text, to_jsonb(d)
      from demand_snapshots d join demand_snapshots s on s.snapshot_date = d.snapshot_date
     where d.detachment_id = dst and d.pool_detachment_id = src and s.detachment_id = src and s.pool_detachment_id = src;
  update demand_snapshots d
     set pool_on_duty = s.pool_on_duty, pool_incoming = s.pool_incoming, pool_reg_ds = s.pool_reg_ds, pool_reg_ns = s.pool_reg_ns, pool_aug_ds = s.pool_aug_ds, pool_aug_ns = s.pool_aug_ns,
         pool_week_peak_ds = s.pool_week_peak_ds, pool_week_peak_ns = s.pool_week_peak_ns, pool_week_red = s.pool_week_red, pool_today_red = s.pool_today_red,
         pool_k = s.pool_k, pool_reliever_demand_frac = s.pool_reliever_demand_frac, pool_member_count = s.pool_member_count
    from demand_snapshots s
   where s.snapshot_date = d.snapshot_date and d.detachment_id = dst and d.pool_detachment_id = src and s.detachment_id = src and s.pool_detachment_id = src;
  -- KEEP-DST: a src row whose key already exists at dst is recorded and dropped (the kept site's row wins), the rest move
  for v_tbl, v_cond in
    select * from (values
      ('detachment_roster_snapshots',     'x.snapshot_date = s.snapshot_date'),
      ('demand_snapshots',                'x.snapshot_date = s.snapshot_date'),
      ('dar_escalations',                 'x.work_date = s.work_date'),
      ('admin_notifications',             's.type = ''dar.empty_pool_blocked'' and x.type = s.type and (x.payload ->> ''work_date'') is not distinct from (s.payload ->> ''work_date'')'),
      ('dmc_added_guards',                'x.guard_id = s.guard_id and x.period_start = s.period_start and x.period_end = s.period_end'),
      ('doc201_detachment_targets',       'true'),
      ('screening_criteria',              'true'),
      ('inspection_configs',              'true'),
      ('inspection_round_windows',        'x.shift = s.shift and x.round_no = s.round_no'),
      ('training_cadence_overrides',      'x.curriculum_id is not distinct from s.curriculum_id and x.module_id is not distinct from s.module_id and x.client_id is not distinct from s.client_id'),
      ('training_curriculum_assignments', 'x.curriculum_id = s.curriculum_id'),
      ('training_retro_exemptions',       'x.curriculum_id = s.curriculum_id'),
      ('master_sheet_auto_pair_blocks',   'x.sheet_row_id = s.sheet_row_id'),
      ('ddo_regen_requests',              's.status = ''open'' and x.status = ''open''')
    ) t(tbl, cond)
  loop
    execute format($f$with d as (delete from public.%1$I s where s.detachment_id = $1 and exists (select 1 from public.%1$I x where x.detachment_id = $2 and %2$s) returning s.*)
        insert into public.detachment_merge_rows (merge_id, table_name, action, row_id, row) select $3, %1$L, 'deleted', to_jsonb(d) ->> 'id', to_jsonb(d) from d$f$,
      v_tbl, v_cond) using src, dst, v_merge;
  end loop;
  UPDATE detachment_roster_snapshots     SET detachment_id = dst WHERE detachment_id = src;
  -- (R1-B7) readSnapshotAtom reads pool_detachment_id <> detachment_id as "a sub-site, no figures": a moved main row of the source keeps its figures only when its pool follows it
  -- (R2-B4) and so do the other members of the source's pool, on every date: they name the source as their pool, also where the source's own row was dropped for the kept site's (lib/demand/totals.ts
  -- groups members by that stamp and returns no total when the count it finds disagrees)
  UPDATE demand_snapshots                SET pool_detachment_id = dst WHERE pool_detachment_id = src;
  UPDATE demand_snapshots                SET detachment_id = dst WHERE detachment_id = src;
  UPDATE dar_escalations                 SET detachment_id = dst WHERE detachment_id = src;
  UPDATE admin_notifications             SET detachment_id = dst WHERE detachment_id = src;
  UPDATE dmc_added_guards                SET detachment_id = dst WHERE detachment_id = src;
  UPDATE doc201_detachment_targets       SET detachment_id = dst WHERE detachment_id = src;
  UPDATE screening_criteria              SET detachment_id = dst WHERE detachment_id = src;
  UPDATE inspection_configs              SET detachment_id = dst WHERE detachment_id = src;
  UPDATE inspection_round_windows        SET detachment_id = dst WHERE detachment_id = src;
  UPDATE training_cadence_overrides      SET detachment_id = dst WHERE detachment_id = src;
  UPDATE training_curriculum_assignments SET detachment_id = dst WHERE detachment_id = src;
  UPDATE training_retro_exemptions       SET detachment_id = dst WHERE detachment_id = src;
  UPDATE master_sheet_auto_pair_blocks   SET detachment_id = dst WHERE detachment_id = src;
  UPDATE ddo_regen_requests              SET detachment_id = dst WHERE detachment_id = src;

  -- manhour_period_totals PK(detachment_id, period_start): a period both sites have is ADDED to the kept site's row (both rows recorded), the rest move (Q2). Both sites' rows are
  -- locked (ascending key) before the pre-images are copied: the snapshot backfill (temporary_hours) cannot commit between the copy and the sum (R1-B9). billed / actual are NOT NULL;
  -- temporary_hours is the one nullable column and NULL means "not computed": a sum with a NULL side stays NULL, never the other side alone (R1-B8).
  perform 1 from manhour_period_totals where detachment_id in (src, dst) order by detachment_id, period_start for update;
  insert into detachment_merge_rows (merge_id, table_name, action, row_id, row)
    select v_merge, 'manhour_period_totals', 'before_update', d.period_start::text, to_jsonb(d)
      from manhour_period_totals d
     where d.detachment_id = dst and exists (select 1 from manhour_period_totals s where s.detachment_id = src and s.period_start = d.period_start);
  with s as (
    delete from manhour_period_totals s where s.detachment_id = src
       and exists (select 1 from manhour_period_totals x where x.detachment_id = dst and x.period_start = s.period_start)
    returning s.*),
  r as (
    insert into detachment_merge_rows (merge_id, table_name, action, row_id, row)
      select v_merge, 'manhour_period_totals', 'deleted', s.period_start::text, to_jsonb(s) from s)
  update manhour_period_totals d
     set billed_hours = d.billed_hours + s.billed_hours,
         actual_hours = d.actual_hours + s.actual_hours,
         temporary_hours = case when d.temporary_hours is null or s.temporary_hours is null then null else d.temporary_hours + s.temporary_hours end,
         computed_at = now()
    from s where d.detachment_id = dst and d.period_start = s.period_start;
  UPDATE manhour_period_totals   SET detachment_id = dst WHERE detachment_id = src;

  -- unmanned_post_reviews (detachment_id, work_date, shift): a decided src review beats a pending dst one; otherwise the kept site's row wins
  with d as (
    delete from unmanned_post_reviews x where x.detachment_id = dst and x.review_status = 'pending'
       and exists (select 1 from unmanned_post_reviews s where s.detachment_id = src and s.work_date = x.work_date and s.shift = x.shift and s.review_status <> 'pending')
    returning x.*)
  insert into detachment_merge_rows (merge_id, table_name, action, row_id, row)
    select v_merge, 'unmanned_post_reviews', 'deleted', d.id::text, to_jsonb(d) from d;
  with d as (
    delete from unmanned_post_reviews s where s.detachment_id = src
       and exists (select 1 from unmanned_post_reviews x where x.detachment_id = dst and x.work_date = s.work_date and x.shift = s.shift)
    returning s.*)
  insert into detachment_merge_rows (merge_id, table_name, action, row_id, row)
    select v_merge, 'unmanned_post_reviews', 'deleted', d.id::text, to_jsonb(d) from d;
  UPDATE unmanned_post_reviews   SET detachment_id = dst WHERE detachment_id = src;

  -- dq_notify_claims PK(detachment_id, shift): the later claim is kept, the other recorded
  with d as (
    delete from dq_notify_claims x where x.detachment_id = dst
       and exists (select 1 from dq_notify_claims s where s.detachment_id = src and s.shift = x.shift and s.claimed_at > x.claimed_at)
    returning x.*)
  insert into detachment_merge_rows (merge_id, table_name, action, row_id, row)
    select v_merge, 'dq_notify_claims', 'deleted', d.shift, to_jsonb(d) from d;
  with d as (
    delete from dq_notify_claims s where s.detachment_id = src
       and exists (select 1 from dq_notify_claims x where x.detachment_id = dst and x.shift = s.shift)
    returning s.*)
  insert into detachment_merge_rows (merge_id, table_name, action, row_id, row)
    select v_merge, 'dq_notify_claims', 'deleted', d.shift, to_jsonb(d) from d;
  UPDATE dq_notify_claims        SET detachment_id = dst WHERE detachment_id = src;

  -- detachment_coverage_health: a cache the next run rebuilds: src's row is dropped (not recorded); a pool that pointed at src now points at dst
  delete from detachment_coverage_health where detachment_id = src;
  update detachment_coverage_health set pooled_into_detachment_id = dst where pooled_into_detachment_id = src;

  -- detachment_supervisor_allowance: survivor wins. Each src row's date range MINUS everything the same person has at dst = zero or more pieces; no piece: not moved (recorded);
  -- otherwise the row takes the first piece and moves, each further piece is inserted as a copy
  for v_r in select * from detachment_supervisor_allowance where detachment_id = src order by employee_id, effective_from, id loop
    select array_agg(p order by lower(p)) into v_pieces
      from unnest(datemultirange(daterange(v_r.effective_from, v_r.effective_to, '[]'))
                  - coalesce((select range_agg(daterange(d.effective_from, d.effective_to, '[]')) from detachment_supervisor_allowance d
                               where d.detachment_id = dst and d.employee_id = v_r.employee_id), '{}'::datemultirange)) p;
    if v_pieces is null or cardinality(v_pieces) = 0 then
      insert into detachment_merge_rows (merge_id, table_name, action, row_id, row) values (v_merge, 'detachment_supervisor_allowance', 'not_moved', v_r.id::text, to_jsonb(v_r));
      delete from detachment_supervisor_allowance where id = v_r.id;
    else
      if cardinality(v_pieces) > 1 or lower(v_pieces[1]) is distinct from v_r.effective_from
         or (case when upper_inf(v_pieces[1]) then null else upper(v_pieces[1]) - 1 end) is distinct from v_r.effective_to then
        insert into detachment_merge_rows (merge_id, table_name, action, row_id, row) values (v_merge, 'detachment_supervisor_allowance', 'before_update', v_r.id::text, to_jsonb(v_r));
      end if;
      v_first := true;
      foreach v_p in array v_pieces loop
        if v_first then
          update detachment_supervisor_allowance
             set detachment_id = dst, effective_from = lower(v_p), effective_to = case when upper_inf(v_p) then null else upper(v_p) - 1 end
           where id = v_r.id;
          v_first := false;
        else
          insert into detachment_supervisor_allowance (detachment_id, employee_id, client_subsidized, agency_subsidized, count_override, standard_override, updated_by, effective_from, effective_to)
          values (dst, v_r.employee_id, v_r.client_subsidized, v_r.agency_subsidized, v_r.count_override, v_r.standard_override, v_r.updated_by,
                  lower(v_p), case when upper_inf(v_p) then null else upper(v_p) - 1 end);
        end if;
      end loop;
    end if;
  end loop;

  -- detachment_posts: a clashing post_code becomes <code>-M<n>; the code and the site are written in ONE update per row; display order goes after dst's last; a dc / adc
  -- role dst already holds (or its open proposal assigns, R5-F1) is dropped; a code its open proposal writes counts as a clash (R5-B2). Pre-images recorded for the changed rows.
  -- (owner 12-05: refuse while src has an open proposal, C11) the source has no open post proposal here: its draft / submitted ones were refused above, so the rejected and approved ones that
  -- remain move below with the rest as history, unchanged. The proposals were locked at 9e (the kept site's open one too).
  -- (R5-B2, R5-F1) the kept site's own open proposal survives the merge, so what it will hold after it applies is reserved: the codes its create and update items write (apply: create btrim(post_code),
  -- update COALESCE(btrim(post_code), post_code)) and the command roles they set (a create item's role, an update item's role - null clears), in the lower(btrim) form validateProposal compares
  v_pcodes := array(select lower(btrim(coalesce(i.post_code, q.post_code))) from detachment_post_proposal_items i
                      join detachment_post_proposals p on p.id = i.proposal_id left join detachment_posts q on q.id = i.post_id
                     where p.detachment_id = dst and p.status in ('draft', 'submitted') and p.template_name is null and i.op in ('create', 'update') and coalesce(i.post_code, q.post_code) is not null);
  v_proles := array(select i.command_role from detachment_post_proposal_items i join detachment_post_proposals p on p.id = i.proposal_id
                     where p.detachment_id = dst and p.status in ('draft', 'submitted') and p.template_name is null and i.op in ('create', 'update') and i.command_role is not null);
  select coalesce(max(display_order), 0) into v_max from detachment_posts where detachment_id = dst;
  -- (R4-B5) codes are compared as lower(btrim(code)), as validateProposal does (lib/post-proposals/validate.ts:75): approval refuses two codes that differ by case only
  v_used := array(select lower(btrim(post_code)) from detachment_posts where detachment_id in (src, dst)) || v_pcodes;
  v_rn := 0;
  -- (R2-B2) each post is locked as the cursor reaches it (FOR UPDATE, the row as the last commit left it): an admin edit committed after a plain read would otherwise be overwritten by the update below
  for v_r in select * from detachment_posts where detachment_id = src order by display_order, id for update loop
    v_rn := v_rn + 1;
    v_code := v_r.post_code;
    if exists (select 1 from detachment_posts where detachment_id = dst and lower(btrim(post_code)) = lower(btrim(v_r.post_code))) or lower(btrim(v_r.post_code)) = any (v_pcodes) then
      v_n := 1;
      while lower(btrim(v_r.post_code || '-M' || v_n)) = any (v_used) loop v_n := v_n + 1; end loop;
      v_code := v_r.post_code || '-M' || v_n;
      v_used := v_used || lower(btrim(v_code));
    end if;
    v_drop_role := v_r.command_role is not null and (exists (select 1 from detachment_posts where detachment_id = dst and command_role = v_r.command_role) or v_r.command_role = any (v_proles));
    if v_code <> v_r.post_code or v_drop_role or v_r.display_order is distinct from v_max + 10 * v_rn then
      insert into detachment_merge_rows (merge_id, table_name, action, row_id, row) values (v_merge, 'detachment_posts', 'before_update', v_r.id::text, to_jsonb(v_r));
    end if;
    update detachment_posts
       set detachment_id = dst, post_code = v_code, display_order = v_max + 10 * v_rn, command_role = case when v_drop_role then null else command_role end
     where id = v_r.id;
  end loop;

  -- dar_templates: a clashing name becomes '<name> (from <src name>)', then ' 2', ' 3'...; src templates are no longer the default when dst has one
  v_used := array(select name from dar_templates where detachment_id = dst);
  for v_r in select * from dar_templates where detachment_id = src order by created_at, id loop
    v_name := v_r.name;
    if v_name = any (v_used) then
      v_name := v_r.name || ' (from ' || v_src.name || ')';
      v_n := 1;
      while v_name = any (v_used) or exists (select 1 from dar_templates where detachment_id = src and id <> v_r.id and name = v_name) loop
        v_n := v_n + 1;
        v_name := v_r.name || ' (from ' || v_src.name || ') ' || v_n;
      end loop;
    end if;
    v_drop_role := v_r.is_default and exists (select 1 from dar_templates where detachment_id = dst and is_default);
    if v_name <> v_r.name or v_drop_role then
      insert into detachment_merge_rows (merge_id, table_name, action, row_id, row) values (v_merge, 'dar_templates', 'before_update', v_r.id::text, to_jsonb(v_r));
    end if;
    update dar_templates set detachment_id = dst, name = v_name, is_default = (is_default and not v_drop_role) where id = v_r.id;
    v_used := v_used || v_name;
  end loop;

  -- inspection_quadrants: same name allocation
  v_used := array(select name from inspection_quadrants where detachment_id = dst);
  for v_r in select * from inspection_quadrants where detachment_id = src order by sort_order, id loop
    v_name := v_r.name;
    if v_name = any (v_used) then
      v_name := v_r.name || ' (from ' || v_src.name || ')';
      v_n := 1;
      while v_name = any (v_used) or exists (select 1 from inspection_quadrants where detachment_id = src and id <> v_r.id and name = v_name) loop
        v_n := v_n + 1;
        v_name := v_r.name || ' (from ' || v_src.name || ') ' || v_n;
      end loop;
      insert into detachment_merge_rows (merge_id, table_name, action, row_id, row) values (v_merge, 'inspection_quadrants', 'before_update', v_r.id::text, to_jsonb(v_r));
    end if;
    update inspection_quadrants set detachment_id = dst, name = v_name where id = v_r.id;
    v_used := v_used || v_name;
  end loop;

  -- inspection template: one per site. src only: it moves. Both: src's draft is dropped when dst has one (recorded with its questions), src's versions are re-parented under dst's
  -- template above dst's highest version number (version and question ids unchanged, so submissions still read their answers), dst's current version stays, src's empty template goes
  -- both template rows are locked where they are read (R1-B10): a draft saved against either (its foreign key takes a key share) lands before the version scan or fails
  -- (R2-B1, R2-F1) the VERSIONS of both templates are locked first, ascending, and kept to the end: the question editor (replace_inspection_draft_questions) locks only its version row, so
  -- a set it saved after the pre-images below were copied would be deleted unrecorded. Version, then template is the order publish_inspection_template_version takes (20260704110000:249-268),
  -- so the two cannot deadlock. The ids are read unlocked for this; the locked reads that follow are the ones used, and a second pass locks a version created in between.
  select id into v_stpl from inspection_templates where detachment_id = src;
  select id into v_dtpl from inspection_templates where detachment_id = dst;
  perform 1 from inspection_template_versions where template_id in (v_stpl, v_dtpl) order by id for update;
  select id, current_version_id into v_stpl, v_scur from inspection_templates where detachment_id = src for update;
  select id, current_version_id into v_dtpl, v_dcur from inspection_templates where detachment_id = dst for update;
  perform 1 from inspection_template_versions where template_id in (v_stpl, v_dtpl) order by id for update;
  if v_stpl is not null and v_dtpl is null then
    UPDATE inspection_templates    SET detachment_id = dst WHERE detachment_id = src;
  elsif v_stpl is not null then
    if exists (select 1 from inspection_template_versions where template_id = v_dtpl and published_at is null) then
      insert into detachment_merge_rows (merge_id, table_name, action, row_id, row)
        select v_merge, 'inspection_questions', 'deleted', q.id::text, to_jsonb(q)
          from inspection_questions q join inspection_template_versions v on v.id = q.version_id where v.template_id = v_stpl and v.published_at is null;
      insert into detachment_merge_rows (merge_id, table_name, action, row_id, row)
        select v_merge, 'inspection_template_versions', 'deleted', v.id::text, to_jsonb(v)
          from inspection_template_versions v where v.template_id = v_stpl and v.published_at is null;
      delete from inspection_questions q using inspection_template_versions v where v.id = q.version_id and v.template_id = v_stpl and v.published_at is null;
      delete from inspection_template_versions where template_id = v_stpl and published_at is null;
    end if;
    select coalesce(max(version_no), 0) into v_max from inspection_template_versions where template_id = v_dtpl;
    -- (R1-B11) pre-images before anything is re-parented or nulled: the versions (template_id, version_no) and the source template as it was (its current version)
    insert into detachment_merge_rows (merge_id, table_name, action, row_id, row)
      select v_merge, 'inspection_template_versions', 'before_update', v.id::text, to_jsonb(v) from inspection_template_versions v where v.template_id = v_stpl;
    insert into detachment_merge_rows (merge_id, table_name, action, row_id, row)
      select v_merge, 'inspection_templates', 'deleted', t.id::text, to_jsonb(t) from inspection_templates t where t.id = v_stpl;
    update inspection_template_versions v set template_id = v_dtpl, version_no = v_max + x.rn
      from (select id, row_number() over (order by version_no) as rn from inspection_template_versions where template_id = v_stpl) x
     where v.id = x.id;
    if v_dcur is null and v_scur is not null and exists (select 1 from inspection_template_versions where id = v_scur) then
      insert into detachment_merge_rows (merge_id, table_name, action, row_id, row)
        select v_merge, 'inspection_templates', 'before_update', t.id::text, to_jsonb(t) from inspection_templates t where t.id = v_dtpl;
      update inspection_templates set current_version_id = v_scur where id = v_dtpl;
    end if;
    update inspection_templates set current_version_id = null where id = v_stpl;
    delete from inspection_templates where id = v_stpl;
  end if;
  UPDATE inspection_submissions  SET detachment_id = dst WHERE detachment_id = src;
  UPDATE inspection_findings     SET detachment_id = dst WHERE detachment_id = src;
  UPDATE inspection_assignments  SET detachment_id = dst WHERE detachment_id = src;

  -- detachment_duplicate_dismissals (a < b): a pair naming both sites, or one whose projected pair already exists, is recorded and dropped; the rest are re-sorted in one update
  with d as (
    delete from detachment_duplicate_dismissals s
     where (s.detachment_a_id = src or s.detachment_b_id = src)
       and ((s.detachment_a_id in (src, dst) and s.detachment_b_id in (src, dst))
            or exists (select 1 from detachment_duplicate_dismissals x
                        where x.detachment_a_id <> src and x.detachment_b_id <> src
                          and x.detachment_a_id = least(case when s.detachment_a_id = src then dst else s.detachment_a_id end, case when s.detachment_b_id = src then dst else s.detachment_b_id end)
                          and x.detachment_b_id = greatest(case when s.detachment_a_id = src then dst else s.detachment_a_id end, case when s.detachment_b_id = src then dst else s.detachment_b_id end)))
    returning s.*)
  insert into detachment_merge_rows (merge_id, table_name, action, row_id, row)
    select v_merge, 'detachment_duplicate_dismissals', 'deleted', d.detachment_a_id::text || '|' || d.detachment_b_id::text, to_jsonb(d) from d;
  -- (R1-B16) the name snapshots travel with their ids: when the re-sort flips the pair, name_a / name_b swap in the same update
  update detachment_duplicate_dismissals
     set detachment_a_id = least(case when detachment_a_id = src then dst else detachment_a_id end, case when detachment_b_id = src then dst else detachment_b_id end),
         detachment_b_id = greatest(case when detachment_a_id = src then dst else detachment_a_id end, case when detachment_b_id = src then dst else detachment_b_id end),
         name_a = case when case when detachment_a_id = src then dst else detachment_a_id end > case when detachment_b_id = src then dst else detachment_b_id end then name_b else name_a end,
         name_b = case when case when detachment_a_id = src then dst else detachment_a_id end > case when detachment_b_id = src then dst else detachment_b_id end then name_a else name_b end
   where detachment_a_id = src or detachment_b_id = src;

  -- detachment_grouping_dismissals (main <> sub): projected self-pairs and projected duplicates are recorded and dropped FIRST, then both columns move
  with d as (
    delete from detachment_grouping_dismissals s
     where (s.main_id = src or s.sub_id = src)
       and (case when s.main_id = src then dst else s.main_id end = case when s.sub_id = src then dst else s.sub_id end
            or exists (select 1 from detachment_grouping_dismissals x
                        where x.main_id <> src and x.sub_id <> src
                          and x.main_id = case when s.main_id = src then dst else s.main_id end
                          and x.sub_id = case when s.sub_id = src then dst else s.sub_id end))
    returning s.*)
  insert into detachment_merge_rows (merge_id, table_name, action, row_id, row)
    select v_merge, 'detachment_grouping_dismissals', 'deleted', d.main_id::text || '|' || d.sub_id::text, to_jsonb(d) from d;
  update detachment_grouping_dismissals
     set main_id = case when main_id = src then dst else main_id end, sub_id = case when sub_id = src then dst else sub_id end
   where main_id = src or sub_id = src;

  -- sa_territory_proposal_rows PK(proposal_id, detachment_id): a projected duplicate in the same proposal is recorded and dropped, the rest move. The row guard refuses changes to
  -- non-draft proposals: the setting is set around each statement only and the guard checks this transaction's merge row.
  perform set_config('ew.merge_relabel', src::text || '>' || dst::text, true);
  with d as (
    delete from sa_territory_proposal_rows s where s.detachment_id = src
       and exists (select 1 from sa_territory_proposal_rows x where x.proposal_id = s.proposal_id and x.detachment_id = dst)
    returning s.*)
  insert into detachment_merge_rows (merge_id, table_name, action, row_id, row)
    select v_merge, 'sa_territory_proposal_rows', 'deleted', d.proposal_id::text, to_jsonb(d) from d;
  perform set_config('ew.merge_relabel', '', true);
  perform set_config('ew.merge_relabel', src::text || '>' || dst::text, true);
  UPDATE sa_territory_proposal_rows SET detachment_id = dst WHERE detachment_id = src;
  perform set_config('ew.merge_relabel', '', true);

  -- detachment_post_proposals: the source has no open proposal (C11, owner 12-05); named templates get the '(from <src>)' / n allocation; then everything moves
  v_used := array(select lower(template_name) from detachment_post_proposals where detachment_id = dst and template_name is not null);
  for v_r in select * from detachment_post_proposals where detachment_id = src and template_name is not null order by created_at, id loop
    v_name := v_r.template_name;
    if lower(v_name) = any (v_used) then
      v_name := v_r.template_name || ' (from ' || v_src.name || ')';
      v_n := 1;
      while lower(v_name) = any (v_used) or exists (select 1 from detachment_post_proposals where detachment_id = src and id <> v_r.id and lower(template_name) = lower(v_name)) loop
        v_n := v_n + 1;
        v_name := v_r.template_name || ' (from ' || v_src.name || ') ' || v_n;
      end loop;
      insert into detachment_merge_rows (merge_id, table_name, action, row_id, row) values (v_merge, 'detachment_post_proposals', 'before_update', v_r.id::text, to_jsonb(v_r));
      update detachment_post_proposals set template_name = v_name where id = v_r.id;
    end if;
    v_used := v_used || lower(v_name);
  end loop;
  UPDATE detachment_post_proposals SET detachment_id = dst WHERE detachment_id = src;

  -- (R2-B5) the reports that are the source's now (their post is src by their own column or by their store): a union of two roving lists changes no pick of theirs
  select coalesce(array_agg(g.id), '{}') into v_uirs
    from guard_uirs g left join stores st on st.id = g.store_id
   where coalesce(g.detachment_id, st.detachment_id) = src;
  -- (R1-B3) which of them have an effective roving pick BEFORE the mark and list move
  select coalesce(array_agg(g.id), '{}') into v_pickrep from guard_uirs g where g.id = any (v_uirs) and mcdo_effective_pick(g.detachment_id, g.store_id, g.mcdo_store_id) is not null;

  -- today's moves (the sound-off pair keeps its relabel flag: the one-store trigger maps src -> dst in its BEFORE set, so this never makes a legacy pair "new")
  UPDATE beyond_12_hours          SET detachment_id = dst WHERE detachment_id = src;
  UPDATE client_exam_scores       SET detachment_id = dst WHERE detachment_id = src;
  UPDATE dar_supervisor_coverage  SET detachment_id = dst WHERE detachment_id = src;
  UPDATE detachment_ddos          SET detachment_id = dst WHERE detachment_id = src;
  UPDATE detachment_shift_change_requests SET detachment_id = dst WHERE detachment_id = src;
  UPDATE deviation_actions        SET detachment_id = dst WHERE detachment_id = src;
  UPDATE doc201_renewal_submissions SET detachment_id = dst WHERE detachment_id = src;
  UPDATE dtr_conflict_resolutions SET detachment_id = dst WHERE detachment_id = src;
  UPDATE dtr_entries             SET detachment_id = dst WHERE detachment_id = src AND guard_id = ANY (v_guards);
  -- #2968: the history stamps follow the cells to dst (src is deleted below, so a stamp left on it would hide the history from the merged site for good). AFTER the cells move (R1-B5 / B6): the cells
  -- are held first, so a confirmation or a first review that lands from here on stamps dst, and one that landed earlier is re-pointed here; and the review writer's order (the cell, then the review row:
  -- its BEFORE INSERT trigger runs before the upsert's conflict arbitration) is the merge's order too. The flag lets the review trigger accept the re-point (it keeps every other UPDATE's stamp).
  -- R13-B1: the re-point overwrites the site each event was recorded at, so the merge record keeps every re-pointed row's pre-image (an audit row confirmed at src and one confirmed at dst
  -- would otherwise be indistinguishable afterwards). Taken after the cells move, so the rows are the ones the UPDATEs below change.
  -- (R14-B1) the reviews are locked first (FOR UPDATE, the rows as the last commit left them): a review whose cell sits at a third site is not held by the cell move above, so an admin edit
  -- committed after a plain read would reach the re-point below while the merge record kept the older values. Only review rows are locked here (no cell), so the writer's cell-then-review order holds.
  -- (#3145) the PARENT cells of those reviews first, wherever the cells now are (src, dst or a third site), ascending, FOR SHARE (the mode the review trigger itself takes, so its own take for the relabel UPDATE
  -- below is re-entrant). The review writer (ladder #13, 20270118130000:34-66) and rederive_dtr_cell (#10; its DELETE of the cell cascades to the review) both take the cell (L6) and then the review row; taking the review
  -- row first wanted the cell through that trigger later, a cycle with either. A cell a rederive deleted before we got here is gone and its review cascaded with it. NOT the guard-day advisory (L3): this merge already
  -- holds L6 cells here, so taking L3 now would descend the ladder and could deadlock with a sound-off writer (#8) that holds L3 and waits for one of those cells. Residual (a) of the ladder (two L6+ flag recomputes at
  -- the same site-date crossing) is unchanged: the remaining liveness residual.
  perform 1 from dtr_entries c where c.id in (select r.dtr_entry_id from sa_coverup_reviews r where r.recorded_detachment_id = src) order by c.id for share;
  perform 1 from sa_coverup_reviews where recorded_detachment_id = src order by dtr_entry_id for update;
  insert into detachment_merge_rows (merge_id, table_name, action, row_id, row)
    select v_merge, 'sa_coverup_reviews', 'before_update', r.dtr_entry_id::text, to_jsonb(r) from sa_coverup_reviews r where r.recorded_detachment_id = src;
  insert into detachment_merge_rows (merge_id, table_name, action, row_id, row)
    select v_merge, 'dtr_confirmation_audit', 'before_update', a.id::text, to_jsonb(a) from dtr_confirmation_audit a where a.recorded_detachment_id = src or a.detachment_id = src;
  PERFORM set_config('ew.review_site_relabel', src::text || '>' || dst::text, true);
  UPDATE sa_coverup_reviews SET recorded_detachment_id = dst WHERE recorded_detachment_id = src;
  PERFORM set_config('ew.review_site_relabel', '', true);
  UPDATE dtr_confirmation_audit SET recorded_detachment_id = dst WHERE recorded_detachment_id = src;
  UPDATE dtr_confirmation_audit SET detachment_id = dst WHERE detachment_id = src;
  UPDATE dtr_source_conflicts     SET detachment_id = dst WHERE detachment_id = src;
  UPDATE duty_extensions         SET detachment_id = dst WHERE detachment_id = src;
  UPDATE employee_classification_changes SET detachment_id = dst WHERE detachment_id = src;
  UPDATE employee_employment_episodes SET detachment_id = dst WHERE detachment_id = src;
  -- the licence relabel (a merge is not a posting): one single-use 'relabel' grant per employee at src (bound to this transaction, the employee, src -> dst), deleted by id right after the move. licence_posting_guard and
  -- licence_status_change_mark leave exactly that change alone (the live ledger row and the last status change are repointed in place below); a relabel row is never consumed as an ordinary grant.
  with g as (
    insert into licence_posting_grants (kind, employee_id, new_detachment_id, relabel_from, path)
      select 'relabel', e.id, dst, src, 'merge_detachment' from employees e where e.detachment_id = src order by e.id
      returning id)
  select coalesce(array_agg(g.id), '{}') into v_grants from g;
  UPDATE employees               SET detachment_id = dst WHERE detachment_id = src;
  delete from licence_posting_grants where id = any (v_grants);
  -- (R1-B1) a ledger row / status change whose two stores are src and dst (one write moved the guard between the two sites) is left as written: relabelling both sides would make the stores equal, and the
  -- day-off return proofs (20270117100500:340-342, 20270113100200:85-87, the posted test of licence_posting_state) hold exactly such a "simultaneous status-and-store change". Neither column has a foreign key,
  -- so the old src id stays a harmless non-match. Every other row follows the merge; both columns of a row are read in ONE statement (the right-hand sides see the pre-update row).
  -- (R2-B4) A loan row ('borrowed') is NOT left as written: licence_posting_report and the grant reversal want a borrowed guard's applied site to equal its current site, which is dst after the move, so
  -- both columns of a loan follow the merge (the carve-out exists for the day-off and leave proofs only).
  UPDATE licence_applied_ops     SET prior_detachment_id = case when prior_detachment_id = src and (applied_status = 'borrowed' or applied_detachment_id is distinct from dst) then dst else prior_detachment_id end,
                                     applied_detachment_id = case when applied_detachment_id = src and (applied_status = 'borrowed' or prior_detachment_id is distinct from dst) then dst else applied_detachment_id end
   WHERE (prior_detachment_id = src and (applied_status = 'borrowed' or applied_detachment_id is distinct from dst)) or (applied_detachment_id = src and (applied_status = 'borrowed' or prior_detachment_id is distinct from dst));
  UPDATE licence_status_changes  SET prior_detachment_id = case when prior_detachment_id = src and (new_status = 'borrowed' or new_detachment_id is distinct from dst) then dst else prior_detachment_id end,
                                     new_detachment_id = case when new_detachment_id = src and (new_status = 'borrowed' or prior_detachment_id is distinct from dst) then dst else new_detachment_id end
   WHERE (prior_detachment_id = src and (new_status = 'borrowed' or new_detachment_id is distinct from dst)) or (new_detachment_id = src and (new_status = 'borrowed' or prior_detachment_id is distinct from dst));

  -- guard requests (locked at 7 / 7b), AFTER the employees moved: the co-guard vote trigger keeps the votes of the projected electorate under the merge exemption (the setting around that statement only); the
  -- transfer column fires no vote trigger. An unused licence override follows its request's target.
  perform set_config('ew.merge_relabel', src::text || '>' || dst::text, true);
  UPDATE guard_requests          SET detachment_id = dst WHERE detachment_id = src;
  perform set_config('ew.merge_relabel', '', true);
  perform set_config('ew.merge_mark', '', true);
  -- (R1-B2, R2-B2, R3-B1) an unused override follows its request's target ONLY when that request itself targets src (materialization compares the override target with the request's admin_assigned_detachment_id): an
  -- override left over from a request since re-targeted to dst stays refused. The mirror case: an unused override for dst behind a request that was re-targeted to src would match again once the request moves
  -- to dst with nobody re-approving, and re-pointing it would credit its approver with a site they never approved - so it is revoked: its pre-image goes to the merge record and the row is deleted. The pre-image drops the editor's free-text `reason` (R4-B1: the override table is closed to every role, service_role included; the merge record is
  -- service_role-readable). Both judged BEFORE the request column moves.
  insert into detachment_merge_rows (merge_id, table_name, action, row_id, row)
    select v_merge, 'guard_request_licence_overrides', 'deleted', o.request_id::text, to_jsonb(o) - 'reason'
      from guard_request_licence_overrides o join guard_requests r on r.id = o.request_id
     where r.admin_assigned_detachment_id = src and o.target_detachment_id = dst and o.used_at IS NULL;
  DELETE FROM guard_request_licence_overrides o USING guard_requests r
   WHERE r.id = o.request_id AND r.admin_assigned_detachment_id = src AND o.target_detachment_id = dst AND o.used_at IS NULL;
  UPDATE guard_request_licence_overrides o SET target_detachment_id = dst
    FROM guard_requests r WHERE r.id = o.request_id AND r.admin_assigned_detachment_id = src AND o.target_detachment_id = src AND o.used_at IS NULL;
  UPDATE guard_requests          SET admin_assigned_detachment_id = dst WHERE admin_assigned_detachment_id = src;

  -- doc201_licence_notice_outbox (supervisor rows of src; locked at 8b). Terminal rows move when their key is free (on a collision the row keeps the old id: the outbox has no site foreign key, at worst one repeat
  -- notice). A pending row, frozen or not (R1-B8: an unfrozen row's key may be consumed by a delivered twin of the other channel, so the sweep would never re-create it), or one claimed with an expired lease (a live lease is C5), moves only when
  -- its addressee is still a supervisor of dst and its key is free, otherwise it is superseded; every superseded row is recorded, with the members it overwrote (R1-B10).
  for v_r in select * from doc201_licence_notice_outbox where recipient_role = 'supervisor' and detachment_id = src order by id loop
    v_keep := not exists (select 1 from doc201_licence_notice_outbox x
                           where x.id <> v_r.id and x.stage = v_r.stage and x.recipient_role = v_r.recipient_role and x.recipient_user_id is not distinct from v_r.recipient_user_id
                             and x.employee_id is not distinct from v_r.employee_id and x.detachment_id = dst and x.channel = v_r.channel and x.batch_key = v_r.batch_key);
    if v_r.state in ('sent', 'failed', 'suppressed') then
      if v_keep then update doc201_licence_notice_outbox set detachment_id = dst where id = v_r.id; end if;
    elsif not v_keep
          or not exists (select 1 from doc201_licence_supervisor_users(dst) u where u.user_id = v_r.recipient_user_id) then
      insert into detachment_merge_rows (merge_id, table_name, action, row_id, row) values (v_merge, 'doc201_licence_notice_outbox', 'before_update', v_r.id::text, to_jsonb(v_r));
      insert into detachment_merge_rows (merge_id, table_name, action, row_id, row)
        select v_merge, 'doc201_licence_notice_members', 'before_update', m.outbox_id::text || '/' || m.employee_id::text, to_jsonb(m)
          from doc201_licence_notice_members m where m.outbox_id = v_r.id and m.dropped_reason is null;
      update doc201_licence_notice_members set dropped_reason = 'superseded' where outbox_id = v_r.id and dropped_reason is null;
      update doc201_licence_notice_outbox set state = 'suppressed', suppressed_reason = 'superseded', claim_token = null, claimed_at = null, updated_at = now() where id = v_r.id;
    else
      update doc201_licence_notice_outbox set detachment_id = dst where id = v_r.id;
    end if;
  end loop;
  UPDATE guard_fatigue_alerts     SET detachment_id = dst WHERE detachment_id = src;
  UPDATE guard_movement_reports  SET detachment_id = dst WHERE detachment_id = src;
  UPDATE guard_movement_reports  SET prior_detachment_id = dst WHERE prior_detachment_id = src;
  UPDATE guard_slot_history      SET detachment_id = dst WHERE detachment_id = src;
  PERFORM set_config('ew.one_store_relabel', src::text || '>' || dst::text, true);
  UPDATE guard_soundoffs         SET detachment_id = dst WHERE detachment_id = src AND guard_id = ANY (v_guards);
  PERFORM set_config('ew.one_store_relabel', '', true);
  IF EXISTS (SELECT 1 FROM guard_soundoffs WHERE detachment_id = src) OR EXISTS (SELECT 1 FROM dtr_entries WHERE detachment_id = src) THEN
    RAISE EXCEPTION 'New filings arrived at this store during the merge — run it again.';
  END IF;
  UPDATE idof_entries            SET detachment_id = dst WHERE detachment_id = src;
  UPDATE idof_import_aliases      SET detachment_id = dst WHERE detachment_id = src;
  -- #2857: a notice that names the store (resignation / overdue-movement / licence notices) moves with it; its FK has no delete action
  UPDATE notifications           SET related_detachment_id = dst WHERE related_detachment_id = src;
  UPDATE roster_drafts            SET detachment_id = dst WHERE detachment_id = src;
  UPDATE sa_critical_incidents    SET detachment_id = dst WHERE detachment_id = src;
  UPDATE sa_other_activities     SET detachment_id = dst WHERE detachment_id = src;
  UPDATE store_group_relievers    SET detachment_id = dst WHERE detachment_id = src;
  perform set_config('ew.merge_relabel', src::text || '>' || dst::text, true);
  UPDATE stores                  SET detachment_id = dst WHERE detachment_id = src;
  perform set_config('ew.merge_relabel', '', true);
  perform set_config('ew.merge_mark', '', true);
  UPDATE supervisor_notifications SET detachment_id = dst WHERE detachment_id = src;
  UPDATE temp_out_guards         SET detachment_id = dst WHERE detachment_id = src;
  UPDATE undertime_reports       SET detachment_id = dst WHERE detachment_id = src;
  -- the reports of src follow the merge without a send re-decision (the client-id trigger may still correct one in the same UPDATE: that row is a real change and is re-decided as today)
  -- (Fable F8) a report whose stored client differs from the client the client-id trigger will derive for it at dst (its store's client, else its store's site, else dst's) is NOT exempted: the trigger corrects
  -- the client in this UPDATE, a real change the send logic re-decides as today. The merge record lists those reports (their pre-image, the old client included) before the UPDATE.
  insert into detachment_merge_rows (merge_id, table_name, action, row_id, row)
    select v_merge, 'guard_uirs', 'before_update', g.id::text, to_jsonb(g)
      from guard_uirs g left join stores st on st.id = g.store_id left join detachments sd on sd.id = st.detachment_id
     where g.detachment_id = src and g.client_id is distinct from coalesce(st.client_id, sd.client_id, v_dst.client_id)
     order by g.id;
  perform set_config('ew.merge_relabel', src::text || '>' || dst::text, true);
  UPDATE guard_uirs               SET detachment_id = dst WHERE detachment_id = src;
  perform set_config('ew.merge_relabel', '', true);
  perform set_config('ew.merge_mark', '', true);
  -- #2948: the letters filed at src follow the merge (no foreign key; locked in step 8)
  UPDATE employee_document_records SET filing_site_id = dst WHERE filing_site_id = src;

  -- McDo mark and roving list (after the store and report moves). src linked => PR 3 (the delete below still stops it, as today). dst linked + src marked: src's mark and list
  -- are recorded and dropped (a store link beats a roving / no-store mark). Neither linked: src only => moves; same class => dst's mark kept (both roving: lists combined, src's
  -- recorded); different classes => dst's wins, src's recorded.
  if not v_src_linked and v_src_cls is not null then
    if v_dst_linked or v_dst_cls is not null then
      insert into detachment_merge_rows (merge_id, table_name, action, row_id, row)
        select v_merge, 'mcdo_detachment_recon', 'deleted', r.detachment_id::text, to_jsonb(r) from mcdo_detachment_recon r where r.detachment_id = src;
      insert into detachment_merge_rows (merge_id, table_name, action, row_id, row)
        select v_merge, 'mcdo_roving_stores', 'deleted', l.mcdo_store_id::text, to_jsonb(l) from mcdo_roving_stores l where l.detachment_id = src;
      if not v_dst_linked and v_dst_cls = 'roving' and v_src_cls = 'roving' then
        with ins as (
          insert into mcdo_roving_stores (detachment_id, mcdo_store_id, created_by, created_at)
            select dst, l.mcdo_store_id, l.created_by, l.created_at from mcdo_roving_stores l where l.detachment_id = src
            on conflict do nothing
            returning mcdo_store_id)
        select coalesce(array_agg(ins.mcdo_store_id), '{}') into v_newpick from ins;
        v_mcdo := 'lists combined';
      elsif v_dst_linked then
        v_mcdo := 'src mark dropped (dst linked to a store)';
      else
        v_mcdo := 'dst mark kept';
      end if;
      delete from mcdo_roving_stores where detachment_id = src;
      perform set_config('ew.merge_relabel', src::text || '>' || dst::text, true);
      delete from mcdo_detachment_recon where detachment_id = src;
      perform set_config('ew.merge_relabel', '', true);
      perform set_config('ew.merge_mark', '', true);
    else
      UPDATE mcdo_detachment_recon    SET detachment_id = dst WHERE detachment_id = src;
      UPDATE mcdo_roving_stores       SET detachment_id = dst WHERE detachment_id = src;
      v_mcdo := 'src mark moved';
    end if;
  end if;

  -- (R1-B5) the moves above do not fire the recon trigger (it watches classification only): once dst's final mark and list are in place its unlocked sends are re-decided, the way
  -- mcdo_recon_franchise_reset does (the reports of both sites are locked since 9d; G -> S -> chain marks)
  -- (R2-B5) 'lists combined' re-decides only the kept site's own reports whose stored pick the union just put on the list (their effective pick went from none to that store): every other
  -- report keeps its decision, so an ai_failed hold or a released "send without tidy-up" is not reset (#2722; mcdo_apply_state_rules keeps it only with a store edit in flight, which this call has not)
  if v_mcdo = 'lists combined' then
    if cardinality(v_newpick) > 0 then
      perform invalidate_mcdo_sends(
        p_uir_ids => coalesce((select array_agg(g.id) from guard_uirs g left join stores st on st.id = g.store_id
                                where coalesce(g.detachment_id, st.detachment_id) = dst and g.mcdo_store_id = any (v_newpick) and g.id <> all (v_uirs)), '{}'),
        p_detachment_id => dst, p_reason => 'roving');
    end if;
  elsif v_mcdo = 'src mark moved' and v_src_cls in ('franchise', 'roving') then
    -- (R1-B4) the moved source reports keep their class and list under the moved mark: only the kept site's own reports are re-decided
    perform invalidate_mcdo_sends(
      p_uir_ids => coalesce((select array_agg(g.id) from guard_uirs g left join stores st on st.id = g.store_id
                              where coalesce(g.detachment_id, st.detachment_id) = dst and g.id <> all (v_uirs)), '{}'),
      p_detachment_id => dst, p_reason => case when v_src_cls = 'franchise' then 'franchise' else 'roving' end);
  elsif v_mcdo = 'dst mark kept' and v_src_cls = 'franchise' and v_dst_cls is distinct from 'franchise' then
    -- (R1-B5) the source's franchise mark is gone and its reports now sit under a post that is not franchise: the recon delete above is exempt from the franchise reset, so re-decide them here (the other
    -- direction heals through the classifier)
    perform invalidate_mcdo_sends(p_uir_ids => v_uirs, p_detachment_id => dst, p_reason => 'franchise');
  end if;

  -- (R1-B3, R2-B1) a claim not yet past begin_attempt whose report's effective store changed with the merge (a dropped / combined roving list moved the pick) holds a store hash built for the former store: clear the
  -- hash so the worker's begin_attempt refuses the stale claim (a non-ongoing report has no chain key for the dirty-chain check to stop it). A claim is 'sending' from mcdo_send_claim on, so that state is cleared
  -- too unless its attempt is already dispatching; reports whose send is past that point are left as they are.
  update uir_mcdo_sends s set store_hash = null
    from guard_uirs g
   where g.id = s.uir_id and s.uir_id = any (v_uirs) and s.store_hash is not null and s.state not in ('sent', 'skipped_duplicate', 'uncertain', 'not_eligible')
     and not (s.state = 'sending' and exists (select 1 from uir_mcdo_attempts a where a.uir_id = s.uir_id and a.target = 'mcdo' and a.phase = 'dispatching'))
     and (s.uir_id = any (v_pickrep)) is distinct from (mcdo_effective_pick(g.detachment_id, g.store_id, g.mcdo_store_id) is not null);

  -- McDo chain keys (Codex recheck P1-5): the report moves above skipped their send re-decision, so the chain key of every send of the report set (locked since 9d) is recomputed with the existing mcdo_chain_group over the
  -- FINAL site, link, classification and list; a changed key is written under the S locks held here and BOTH the old and the new group are queued dirty (the joined group's new generation blocks every send in it until
  -- the classifier re-decides the whole set; state, edited_after_send and input_rev stay as they are). The flush is the last McDo statement (C).
  perform set_config('app.mcdo_dirty_batch', 'on', true);
  with k as (
    select s.uir_id, s.chain_group as old_key,
           mcdo_chain_group(g.detachment_id, g.risk_category, g.incident_type, mcdo_effective_pick(g.detachment_id, g.store_id, g.mcdo_store_id)) as new_key
      from uir_mcdo_sends s join guard_uirs g on g.id = s.uir_id
     where s.uir_id = any (v_uirset) and s.state <> 'not_eligible'),
  u as (
    update uir_mcdo_sends s set chain_group = k.new_key from k
     where s.uir_id = k.uir_id and k.new_key is distinct from k.old_key
     returning k.old_key, k.new_key)
  select coalesce(array_agg(q.x), '{}') into v_chain from (select old_key as x from u union select new_key from u) q;
  perform mcdo_chain_dirty_queue(v_chain);
  perform mcdo_chain_dirty_flush();

  -- sa_inspections (four tables): a src visit whose twin is live at dst is trashed (recorded); then every row moves. A twin is exactly what the live guards refuse
  -- (a NULL never matches, as in a unique index): a det table's own index uq_<table>_sa_visit_once (sa_id, detachment_id, visit_date, time_in, time_out) sees only its own table;
  -- the SP indexes plus enforce_sp_inspection_store_client (20270102100100, cross-form) see BOTH SP tables for one (sa_id, store_id, visit_date, start_time, end_time).
  -- A det visit is never a twin of an SP visit, nor of the other det form.
  for v_tbl, v_cond in
    select * from (values
      ('sa_inspections_det', 'detachment_id|time_in|time_out'), ('sa_inspections_planet_sports_det', 'detachment_id|time_in|time_out'),
      ('sa_inspections_sp', 'store_id|start_time|end_time'), ('sa_inspections_planet_sports_sp', 'store_id|start_time|end_time')) t(tbl, cols)
  loop
    if split_part(v_cond, '|', 1) = 'detachment_id' then
      v_dstset := format('select sa_id, visit_date, time_in as t1, time_out as t2 from public.%I where detachment_id = $2 and deleted_at is null and visit_date is not null', v_tbl);
    else
      v_dstset := 'select sa_id, visit_date, start_time as t1, end_time as t2 from public.sa_inspections_sp where store_id = $2 and deleted_at is null and visit_date is not null'
        || ' union all select sa_id, visit_date, start_time, end_time from public.sa_inspections_planet_sports_sp where store_id = $2 and deleted_at is null and visit_date is not null';
    end if;
    execute format($f$insert into public.detachment_merge_rows (merge_id, table_name, action, row_id, row)
        select $3, %1$L, 'trashed', s.id::text, to_jsonb(s) from public.%1$I s
         where s.%2$I = $1 and s.deleted_at is null and s.visit_date is not null
           and exists (select 1 from (%5$s) x where x.sa_id = s.sa_id and x.visit_date = s.visit_date and x.t1 = s.%3$I and x.t2 = s.%4$I)$f$,
      v_tbl, split_part(v_cond, '|', 1), split_part(v_cond, '|', 2), split_part(v_cond, '|', 3), v_dstset) using src, dst, v_merge;
    execute format($f$update public.%1$I s set deleted_at = now()
         where s.%2$I = $1 and s.deleted_at is null and s.visit_date is not null
           and exists (select 1 from (%5$s) x where x.sa_id = s.sa_id and x.visit_date = s.visit_date and x.t1 = s.%3$I and x.t2 = s.%4$I)$f$,
      v_tbl, split_part(v_cond, '|', 1), split_part(v_cond, '|', 2), split_part(v_cond, '|', 3), v_dstset) using src, dst;
  end loop;
  UPDATE sa_inspections_det                SET detachment_id = dst WHERE detachment_id = src;
  UPDATE sa_inspections_planet_sports_det  SET detachment_id = dst WHERE detachment_id = src;
  UPDATE sa_inspections_sp                 SET store_id = dst WHERE store_id = src;
  UPDATE sa_inspections_planet_sports_sp   SET store_id = dst WHERE store_id = src;

  -- master_sheet_differences: an open src difference whose projected key is already open at dst is resolved first (recorded); then every row moves. The key compares
  -- coalesce(sheet_row_id, '') as the open-key index does (R1-B17)
  insert into detachment_merge_rows (merge_id, table_name, action, row_id, row)
    select v_merge, 'master_sheet_differences', 'before_update', s.id::text, to_jsonb(s) from master_sheet_differences s
     where s.detachment_id = src and s.resolved_at is null
       and exists (select 1 from master_sheet_differences x where x.detachment_id = dst and x.resolved_at is null
                    and coalesce(x.sheet_row_id, '') = coalesce(s.sheet_row_id, '') and x.kind = s.kind and x.field = s.field);
  update master_sheet_differences s set resolved_at = now()
   where s.detachment_id = src and s.resolved_at is null
     and exists (select 1 from master_sheet_differences x where x.detachment_id = dst and x.resolved_at is null
                  and coalesce(x.sheet_row_id, '') = coalesce(s.sheet_row_id, '') and x.kind = s.kind and x.field = s.field);
  UPDATE master_sheet_differences SET detachment_id = dst WHERE detachment_id = src;

  -- DAR hours ownership: dst's is unchanged; src's history is recorded, then dropped (the cascade would do it)
  insert into detachment_merge_rows (merge_id, table_name, action, row_id, row)
    select v_merge, 'detachment_dar_hours_history', 'deleted', h.id::text, to_jsonb(h) from detachment_dar_hours_history h where h.detachment_id = src;
  delete from detachment_dar_hours_history where detachment_id = src;

  update detachment_merges m
     set summary = jsonb_build_object(
           'recorded', coalesce((select jsonb_object_agg(x.t, x.n) from (select table_name as t, count(*) as n from detachment_merge_rows where merge_id = v_merge group by table_name) x), '{}'::jsonb),
           'mcdo_mark', v_mcdo)
   where m.id = v_merge;

  DELETE FROM detachments WHERE id = src;
END $function$;
-- SECURITY DEFINER: closed to every session role, open to service_role only (the same ACL 20261014100000 / 20270105110100 left it with)
revoke execute on function public.merge_detachment(uuid, uuid) from public, anon, authenticated;
grant execute on function public.merge_detachment(uuid, uuid) to service_role;

-- 5. Postconditions ----------------------------------------------------------------------------------------------------------------------------------------------------------
do $post$
declare
  v_problems text[] := '{}';
  t record;
begin
  if has_function_privilege('authenticated', 'public.merge_detachment(uuid,uuid)', 'EXECUTE') or has_function_privilege('anon', 'public.merge_detachment(uuid,uuid)', 'EXECUTE')
     or not has_function_privilege('service_role', 'public.merge_detachment(uuid,uuid)', 'EXECUTE') then
    v_problems := array_append(v_problems, 'merge_detachment lost its service_role-only grant');
  end if;
  if not (select p.prosecdef from pg_proc p where p.oid = 'public.merge_detachment(uuid,uuid)'::regprocedure)
     or (select p.proconfig @> array['search_path=public, extensions, pg_temp'] from pg_proc p where p.oid = 'public.merge_detachment(uuid,uuid)'::regprocedure) is not true then
    v_problems := array_append(v_problems, 'merge_detachment lost SECURITY DEFINER or its search_path');
  end if;
  if (select p.prosrc from pg_proc p where p.oid = 'public.merge_detachment(uuid,uuid)'::regprocedure) not like '%doc201_licence_notice_outbox%'
     or (select p.prosrc from pg_proc p where p.oid = 'public.merge_detachment(uuid,uuid)'::regprocedure) not like '%mcdo_lock_send_rows%'
     or (select p.prosrc from pg_proc p where p.oid = 'public.merge_detachment(uuid,uuid)'::regprocedure) like '%C10 (interim%' then
    v_problems := array_append(v_problems, 'merge_detachment is not the PR 2 body');
  end if;
  for t in select * from (values
      ('public.guard_requests'::regclass, 'guard_requests_aa_merge_mark', 'guard_requests_seed_coguard_votes_upd'),
      ('public.guard_uirs'::regclass, 'trg_mcdo_aa_merge_mark', 'trg_mcdo_send_sync_upd'),
      ('public.stores'::regclass, 'trg_stores_aa_merge_mark', 'trg_stores_zz_mcdo_post_move'),
      ('public.mcdo_detachment_recon'::regclass, 'trg_mcdo_recon_aa_merge_mark', 'trg_mcdo_recon_franchise_reset')) v(rel, mark, served) loop
    if not exists (select 1 from pg_trigger g where g.tgrelid = t.rel and g.tgname = t.mark and not g.tgisinternal)
       or not exists (select 1 from pg_trigger g where g.tgrelid = t.rel and g.tgname = t.served and not g.tgisinternal)
       or t.mark >= t.served then
      v_problems := array_append(v_problems, format('mark trigger %s is missing or does not sort before %s', t.mark, t.served));
    end if;
  end loop;
  if (select p.prosrc from pg_proc p where p.oid = 'public.licence_posting_guard()'::regprocedure) not like '%''relabel''%'
     or (select p.prosrc from pg_proc p where p.oid = 'public.licence_status_change_mark()'::regprocedure) not like '%''relabel''%'
     or (select p.prosrc from pg_proc p where p.oid = 'public.guard_uirs_mcdo_send_sync_upd()'::regprocedure) not like '%detachment_merge_exempt%'
     or (select p.prosrc from pg_proc p where p.oid = 'public.stores_mcdo_post_move()'::regprocedure) not like '%detachment_merge_exempt%'
     or (select p.prosrc from pg_proc p where p.oid = 'public.mcdo_recon_franchise_reset()'::regprocedure) not like '%detachment_merge_exempt%'
     or (select p.prosrc from pg_proc p where p.oid = 'public.guard_requests_seed_coguard_votes()'::regprocedure) not like '%votes kept%' then
    v_problems := array_append(v_problems, 'a restated trigger function is not the PR 2 body');
  end if;
  if has_function_privilege('authenticated', 'public.detachment_merge_exempt(uuid,uuid)', 'EXECUTE') or has_function_privilege('anon', 'public.detachment_merge_exempt(uuid,uuid)', 'EXECUTE')
     or has_function_privilege('service_role', 'public.detachment_merge_exempt(uuid,uuid)', 'EXECUTE')
     or has_function_privilege('authenticated', 'public.licence_posting_guard()', 'EXECUTE') or has_function_privilege('service_role', 'public.licence_posting_guard()', 'EXECUTE')
     or has_function_privilege('authenticated', 'public.licence_status_change_mark()', 'EXECUTE') or has_function_privilege('authenticated', 'public.guard_requests_seed_coguard_votes()', 'EXECUTE') then
    v_problems := array_append(v_problems, 'a trigger or exemption function is executable by a session role');
  end if;
  if not exists (select 1 from pg_constraint where conrelid = 'public.licence_posting_grants'::regclass and conname = 'licence_posting_grants_kind_check' and pg_get_constraintdef(oid) like '%relabel%')
     or not exists (select 1 from pg_constraint where conrelid = 'public.licence_posting_grants'::regclass and conname = 'licence_posting_grants_relabel_chk') then
    v_problems := array_append(v_problems, 'licence_posting_grants does not accept the relabel kind');
  end if;
  if has_table_privilege('authenticated', 'public.licence_posting_grants', 'SELECT') or has_table_privilege('service_role', 'public.licence_posting_grants', 'SELECT') then
    v_problems := array_append(v_problems, 'licence_posting_grants gained a session grant');
  end if;
  if cardinality(v_problems) > 0 then
    raise exception 'merge_detachment_live_processes postconditions failed: %', array_to_string(v_problems, '; ');
  end if;
end
$post$;
