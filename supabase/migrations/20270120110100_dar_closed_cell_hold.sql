-- supabase/migrations/20270120110100_dar_closed_cell_hold.sql
-- EW #2968, PR 1b ("closed-pay hold"). PR 1a (20270118130000) fixed the lock order and the history scope; PR 2 is the screen (no migration). Plan: ~/claude-notes/plans/2026-12-04-ew-2968-dar-closed-pay-plan.md (Rev 6, layered).
--
-- PROBLEM. A guard's time record for a day can come from sound-offs at site A. When A's payroll for that day is CLOSED and site B's DAR then names the same guard on the same day, dar_apply_entry_to_dtr
--   overwrote A's cell with B's times (it never looked at the period of the cell's site), so a closed pay changed with nobody told and A's sound-off values survived only as a history row.
-- RULE (owner decision 2026-12-04, OD1 = yes): B's filing is NEVER refused. The cell stays at A, B's line and claim stay as filed, and the conflict becomes an OPEN HOLD (dtr_source_conflicts,
--   resolution 'held_closed_period') that the office decides: Keep at A (B's line is marked Borrowed), Count at B (moves the cell to B; a closed site's pay changes only with a confirm that names each closed site,
--   recorded in closed_override_sites), or Close (the hold is already sorted). Every new hold rings ONE admin bell from SQL (P2-F), so SQL / service writers are covered too.
-- PAY WHILE HELD. dtr_entries keeps A's single row, so the guard is paid once, at A (UNIQUE guard-day). B's line is saved and its dar_payroll_claims row exists, but B has no cell and pays nothing for that day.
--   A hold also stays while A REOPENS (P1-3 / P1-A: B re-filing, even on another row of the same site, refreshes the hold and never overwrites), and after Keep at A a later B filing becomes a fresh hold (P2-G).
-- EXEMPTIONS (an overwrite goes through, as before, only when the office already decided it, in THIS transaction, on a row only definer code writes):
--   1. #2923's Count-at-B move: dar_claim_clashes.moved_xid = txid_current(), attempt site = B, and the closed sites of A's cell are inside closed_ok_sites (P1-6);
--   2. this file's resolver Count at B: dtr_source_conflicts.resolved_xid = txid_current(), same line, same site, closed sites inside closed_override_sites.
--   Either one first deletes a hold this transaction created and retires an older open one (P2-a), so a move never leaves a stray hold.
--
-- WHAT THIS FILE DOES (checklist order):
--   0. md5 pre-checks (PRE-CHECK ON PRODUCTION below), then SET LOCAL lock_timeout = '5s'.
--   1. dtr_source_conflicts: new columns (hold fields, held_xid), the widened resolution CHECK, four pair CHECKs, the open-hold partial unique index.
--   2. internal helpers, all revoked from every session role: dar__hold_closed_cell (create + SQL bell / refresh), dar__closed_hold_live (P1-C), dar__closed_hold_state (held / no_time_record / sorted, P1-B),
--      dar__closed_hold_token (P1-4 + P1-C), dar__apply_preview (P3), dar__closed_hold_charts (VG-1).
--   3-5. restated: dar_apply_entry_to_dtr (1a's body: guard-day lock first, then the prior cell with a row lock, then the cross-site order of P2-G), dar_reconcile_orphan_dtr (a release keeps A's cell while the hold names
--      the releasing line), rederive_dtr_cell (1a's body + the P1-B tail: a removed cell comes back at B when B's pay is open).
--   6. RPCs: dar_closed_cell_holds (office list), dar_resolve_closed_cell_hold (Keep / Count / Close), dar_report_closed_holds (service role: B's writers and loaders), dar_source_conflict_history (read-only history).
--   7-8. grants (and the service role keeps SELECT only on dtr_source_conflicts, R1-B5 / R2-B3 / R3-B2), a postcondition DO block (catalog proof), then the ROLLBACK block (a comment).
--   Restated bodies and their md5 on a stack that has main's migrations and this file: see the PR body.
--
-- LOCK ORDER (the picture is in 20270118130000; L1..L8 as there; `*` = re-entry). New paths of this file:
--    #  path                                  sequence
--    1  DAR save, claim changes               L2 -> [peek L2(A)] -> L3 -> [move: L4 -> L5 -> L6 -> L7] -> apply: L3* -> L6 (FOR UPDATE, new) -> L7 -> L8 -> [overwrite: L6+ (B,d)] (no cell: peek, then L7 -> L8)
--    2  DAR save, claim unchanged             L2 -> apply: L3 -> L6 -> L7 -> L8 -> [L6+]
--    3/4 DAR delete / release / swap          L2 -> L3 -> reconcile: [hold names this line + the cell unedited => return] / [counted line, closed site: L6 -> L7 -> L6 delete, bell] / branch 1 apply / branch 2 L6 delete -> rederive (L3* ...)
--    6  resolver (this file)                  read hold (no lock) -> L1 (A,d),(B,d) ascending -> L2 (the hold's line) -> L3 -> L6 -> L7 (A,B) -> L8 (re-read hold; EWT01 if it was rebound) -> status-code row FOR SHARE ->
--                                             Keep: UPDATE line (L2* L3*; reconcile exception; no cell write) / Count: apply (L3* L6* L7* L8*) -> L6+ (B,d) -> audit + notice
--   10  rederive_dtr_cell                     [L0] -> L3 -> L6 delete -> replay (L3*) -> [tail: L7 (B) -> apply insert at B under L3 -> L6+ (B,d)]
--   17  1b rollback                           pay-membership EXCLUSIVE -> dtr_source_conflicts SHARE ROW EXCLUSIVE
--   L8 is only taken under L3 for the same guard-day and after L7, so no cycle passes through a hold. The resolver never takes L2 for a line it did not lock first: when the hold was rebound to another line while it waited
--   (P1-A), it answers EWT01 instead of locking the new line after L3 (that would be a cycle with the writer of that line).
-- RESIDUALS (liveness only: 40P01 aborts ONE whole transaction and changes no data; DAR writers retry once, PR 2's resolver says "try again"; not filed as issues): as in 20270118130000, (a) L6+ recompute crossings
--   (Count at B against a sound-off that moves another guard into B; two resolvers avoid each other through L1), (b) a rebuild over two dates against a two-key guard-day sync, (c) merge_detachment against a DAR writer.
--
-- THE GAP BETWEEN THIS PR AND PR 2 (P2-F): until the screen ships the office is told by the bell only and holds are drained through the resolver (see ROLLBACK, "draining without the UI"). A stays paid (a safe state).
--
-- PRE-CHECK ON PRODUCTION (read-only: supabase db query --read-only --remote=<ref>; the DO block in section 0 refuses anything else, "nothing changed"):
--   select p.oid::regprocedure, md5(p.prosrc) from pg_proc p where p.pronamespace = 'public'::regnamespace and p.proname in ('dar_apply_entry_to_dtr','dar_reconcile_orphan_dtr','rederive_dtr_cell') order by 1;
--      -- dar_apply_entry_to_dtr 02aeb128b6f1abf349b5f6850fca1c0d (1a's body: 20270118130000 section 2b; NOT c10063e5..., the pre-1a body)
--      -- dar_reconcile_orphan_dtr 5c9f8428d7a1dcb985f4d725dd9e5c30 (20260911200000, the newest definition)
--      -- rederive_dtr_cell fd84a9794a03547e7fe68599d081f868 (1a's body)
--   select conname, pg_get_constraintdef(oid) from pg_constraint where conrelid = 'public.dtr_source_conflicts'::regclass and contype = 'c';
--      -- dtr_source_conflicts_resolution_check CHECK (resolution = ANY (ARRAY['overwritten', 'kept_prior']))
--   select count(*) from public.dtr_source_conflicts;   -- 2026-12-04: 4 rows, none a hold
--
-- ROLLBACK (ONE transaction; ROLLBACK PER PR: PR 2 = revert the app commit only (holds are still created and the bell still rings); 1a cannot roll back while this file is live, it refuses).
--   Draining without the UI, in ONE SQL transaction: set local role authenticated; set local "request.jwt.claims" to a named admin's {"sub": ..., "role": "authenticated"};
--   select token, id from public.dar_closed_cell_holds(); then select public.dar_resolve_closed_cell_hold(<id>, 'keep_at_holder' | 'count_at_attempt' | 'close', <token>, <closed sites or null>);
--   the audit row written inside that transaction names that admin. Order: drain on the tab / by SQL -> revert PR 2 -> this rollback.
--   begin;
--   set local lock_timeout = '5s';
--   select pg_advisory_xact_lock(hashtextextended('dar_pay_membership', 0));   -- EXCLUSIVE: every hold writer holds it SHARED (dar__closed_sites) before its hold write, so this waits for all of them to commit
--   lock table public.dtr_source_conflicts in share row exclusive mode;
--   do $rb$ begin
--     if exists (select 1 from public.dtr_source_conflicts where resolution = 'held_closed_period' and resolved_at is null) then raise exception 'resolve open holds first'; end if;
--   end $rb$;
--   -- 1. re-run the CREATE OR REPLACE statements of the bodies below, verbatim, each with its REVOKE / GRANT lines (service_role only):
--   --      dar_apply_entry_to_dtr   20270118130000_dtr_lock_order_history_scope.sql section 2b (md5 02aeb128b6f1abf349b5f6850fca1c0d)
--   --      rederive_dtr_cell        20270118130000_dtr_lock_order_history_scope.sql section 1  (md5 fd84a9794a03547e7fe68599d081f868)
--   --      dar_reconcile_orphan_dtr 20260911200000_dar_borrowed_does_not_claim_payroll.sql section 5 (md5 5c9f8428d7a1dcb985f4d725dd9e5c30)
--   -- 2. drop the new functions:
--   drop function public.dar_closed_cell_holds();
--   drop function public.dar_resolve_closed_cell_hold(uuid, text, text, uuid[]);
--   drop function public.dar_report_closed_holds(uuid, date, uuid[]);
--   drop function public.dar_source_conflict_history(uuid, date, date, text, integer, integer);
--   drop function public.dar__closed_hold_state(public.dtr_source_conflicts);
--   drop function public.dar__closed_hold_live(public.dtr_source_conflicts);
--   drop function public.dar__closed_hold_token(public.dtr_source_conflicts, public.dtr_entries, public.dar_entries);
--   drop function public.dar__closed_hold_charts(uuid, uuid, date);
--   drop function public.dar__apply_preview(public.dar_entries);
--   drop function public.dar__hold_closed_cell(public.dtr_entries, public.dar_entries, numeric, text, uuid);   -- the restored bodies above no longer name it
--   -- 3. give the service role back the table verbs section 7 took (R1-B5, R2-B3):
--   grant all on public.dtr_source_conflicts to service_role;   -- as 20260914170100 created it
--   commit;
--   Kept on purpose: the columns, CHECKs, index, every row (resolved holds are history), the bells already sent, this file's app wording and audit constant. A writer that was still before its hold write
--   when the rollback committed fails with 42883 (function does not exist), rolls back, and A stays intact (fails closed); a retry runs the restored body (an overwrite as before).
--   Rehearsal on a private stack: (i) a writer paused at L8 (a third session holds an uncommitted row on the open-hold key): the rollback waits, the hold commits, the rollback RAISEs; (ii) a writer paused at L6
--   (a third session holds the cell): the rollback commits, the writer fails 42883, no hold, A intact; (iii) drain through SQL as an admin: the rollback succeeds and B re-saving at an open A overwrites as before;
--   (iv) with this file live 1a's rollback RAISEs and changes nothing; after (iii) it succeeds.

set local lock_timeout = '5s';

-- 0. Guard: restate the three functions only over the bodies this file was written against; the helpers it calls must exist; the CHECK it widens must carry the expected name.
do $pre$
declare
  v_fn   record;
  v_md5  text;
  v_n    int;
begin
  for v_fn in
    select * from (values
      ('dar_apply_entry_to_dtr',   '02aeb128b6f1abf349b5f6850fca1c0d'),
      ('dar_reconcile_orphan_dtr', '5c9f8428d7a1dcb985f4d725dd9e5c30'),
      ('rederive_dtr_cell',        'fd84a9794a03547e7fe68599d081f868')) as t(name, want)
  loop
    select count(*), max(md5(p.prosrc)) into v_n, v_md5 from pg_proc p where p.pronamespace = 'public'::regnamespace and p.proname = v_fn.name;
    if v_n <> 1 or v_md5 is distinct from v_fn.want then
      raise exception 'dar_closed_cell_hold: % is missing, overloaded or not the body this migration was written against (md5 %, expected %): nothing changed', v_fn.name, v_md5, v_fn.want;
    end if;
  end loop;
  if to_regprocedure('public.dar__closed_sites(uuid[],date,boolean)') is null or to_regprocedure('public.dar_claim_lock(uuid,date)') is null
     or to_regprocedure('public.dar__line_needs(text,timestamp with time zone,timestamp with time zone,uuid,date)') is null
     or to_regprocedure('public.dar__send_decided_notice(uuid,uuid,date,uuid,text,uuid)') is null or to_regprocedure('public.dar__can_edit_manhour()') is null then
    raise exception 'dar_closed_cell_hold: a helper of PR #2923 is missing: nothing changed';
  end if;
  if not exists (select 1 from pg_constraint where conrelid = 'public.dtr_source_conflicts'::regclass and conname = 'dtr_source_conflicts_resolution_check') then
    raise exception 'dar_closed_cell_hold: dtr_source_conflicts_resolution_check is missing or renamed: nothing changed';
  end if;
end
$pre$;

-- 1. The table: hold fields on dtr_source_conflicts (extending it keeps the history of every source flip in one place).
ALTER TABLE public.dtr_source_conflicts
  ADD COLUMN IF NOT EXISTS attempt_detachment_id uuid,                       -- B: the site whose line was held (no FK: history survives deletes)
  ADD COLUMN IF NOT EXISTS dar_entry_id          uuid,                       -- B's line (rebound when B moves the guard to another row of the same site, P1-A)
  ADD COLUMN IF NOT EXISTS held_by               uuid,                       -- the filer (the supervisor who is told the decision)
  ADD COLUMN IF NOT EXISTS hold_count           integer NOT NULL DEFAULT 1,
  ADD COLUMN IF NOT EXISTS last_held_at          timestamptz,
  ADD COLUMN IF NOT EXISTS version               integer NOT NULL DEFAULT 1, -- +1 only when a stored value changed
  ADD COLUMN IF NOT EXISTS resolved_at           timestamptz,
  ADD COLUMN IF NOT EXISTS resolved_by           uuid,
  ADD COLUMN IF NOT EXISTS outcome               text,
  ADD COLUMN IF NOT EXISTS closed_override_sites uuid[] NOT NULL DEFAULT '{}',
  ADD COLUMN IF NOT EXISTS resolved_xid          bigint,                     -- the resolver's Count at B: exemption 2 of the apply (a row only definer code writes)
  ADD COLUMN IF NOT EXISTS held_xid              bigint;                     -- the transaction that created the hold (P2-a)

ALTER TABLE public.dtr_source_conflicts DROP CONSTRAINT IF EXISTS dtr_source_conflicts_resolution_check;
ALTER TABLE public.dtr_source_conflicts ADD CONSTRAINT dtr_source_conflicts_resolution_check CHECK (resolution IN ('overwritten', 'kept_prior', 'held_closed_period')) NOT VALID;
ALTER TABLE public.dtr_source_conflicts DROP CONSTRAINT IF EXISTS dtr_source_conflicts_hold_shape_check;
ALTER TABLE public.dtr_source_conflicts ADD CONSTRAINT dtr_source_conflicts_hold_shape_check
  CHECK ((resolution = 'held_closed_period') = (attempt_detachment_id IS NOT NULL AND dar_entry_id IS NOT NULL)) NOT VALID;
ALTER TABLE public.dtr_source_conflicts DROP CONSTRAINT IF EXISTS dtr_source_conflicts_outcome_pair_check;
ALTER TABLE public.dtr_source_conflicts ADD CONSTRAINT dtr_source_conflicts_outcome_pair_check CHECK ((resolved_at IS NULL) = (outcome IS NULL)) NOT VALID;
ALTER TABLE public.dtr_source_conflicts DROP CONSTRAINT IF EXISTS dtr_source_conflicts_outcome_check;
ALTER TABLE public.dtr_source_conflicts ADD CONSTRAINT dtr_source_conflicts_outcome_check
  CHECK (outcome IS NULL OR (resolution = 'held_closed_period' AND outcome IN ('kept_at_holder', 'counted_at_attempt', 'closed_stale'))) NOT VALID;
ALTER TABLE public.dtr_source_conflicts DROP CONSTRAINT IF EXISTS dtr_source_conflicts_resolved_xid_check;
ALTER TABLE public.dtr_source_conflicts ADD CONSTRAINT dtr_source_conflicts_resolved_xid_check CHECK (resolved_xid IS NULL OR outcome = 'counted_at_attempt') NOT VALID;
ALTER TABLE public.dtr_source_conflicts VALIDATE CONSTRAINT dtr_source_conflicts_resolution_check;
ALTER TABLE public.dtr_source_conflicts VALIDATE CONSTRAINT dtr_source_conflicts_hold_shape_check;
ALTER TABLE public.dtr_source_conflicts VALIDATE CONSTRAINT dtr_source_conflicts_outcome_pair_check;
ALTER TABLE public.dtr_source_conflicts VALIDATE CONSTRAINT dtr_source_conflicts_outcome_check;
ALTER TABLE public.dtr_source_conflicts VALIDATE CONSTRAINT dtr_source_conflicts_resolved_xid_check;

-- One open hold per guard-day: a logic bug in the helper becomes a 23505, never a second hold.
CREATE UNIQUE INDEX IF NOT EXISTS dtr_source_conflicts_open_hold_key ON public.dtr_source_conflicts (guard_id, work_date)
  WHERE resolution = 'held_closed_period' AND resolved_at IS NULL;

COMMENT ON COLUMN public.dtr_source_conflicts.resolution IS
  'overwritten / kept_prior: a source flip on the cell (history). held_closed_period: a DAR line that would have overwritten a closed-period cell at another site; the cell stays, the office decides (outcome kept_at_holder / counted_at_attempt / closed_stale). See 20270120110100.';

-- 2. Internal helpers. definer-grant-ok: dar__hold_closed_cell, dar__closed_hold_live, dar__closed_hold_state, dar__closed_hold_token, dar__apply_preview, dar__closed_hold_charts: internal; REVOKEd from every
--   session role and from service_role below (the definer functions and triggers call them as owner).

-- P1-C: the hold's line is LIVE: it is still the line that was held (same guard, same day, B's site), it is not a draft, and it still claims the payroll row for that guard.
CREATE OR REPLACE FUNCTION public.dar__closed_hold_live(h public.dtr_source_conflicts) RETURNS boolean
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = ''
AS $fn$
  SELECT EXISTS (
    SELECT 1
      FROM public.dar_entries l
      JOIN public.dar_payroll_claims k ON k.dar_entry_id = l.id AND k.guard_id = h.guard_id
     WHERE l.id = h.dar_entry_id AND l.guard_id = h.guard_id AND l.work_date = h.work_date
       AND l.detachment_id = h.attempt_detachment_id AND l.draft_or_submitted <> 'draft')
$fn$;

-- P1-B: held = the line is live and the cell is still at A, unedited and not from the DAR; no_time_record = the line is live and there is no cell; sorted = anything else.
CREATE OR REPLACE FUNCTION public.dar__closed_hold_state(h public.dtr_source_conflicts) RETURNS text
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = ''
AS $fn$
  SELECT CASE
    WHEN h.resolved_at IS NOT NULL OR NOT public.dar__closed_hold_live(h) THEN 'sorted'
    WHEN NOT EXISTS (SELECT 1 FROM public.dtr_entries c WHERE c.guard_id = h.guard_id AND c.work_date = h.work_date) THEN 'no_time_record'
    WHEN EXISTS (SELECT 1 FROM public.dtr_entries c WHERE c.guard_id = h.guard_id AND c.work_date = h.work_date AND c.detachment_id = h.detachment_id
                  AND c.manually_edited_at IS NULL AND c.source IS DISTINCT FROM 'dar') THEN 'held'
    ELSE 'sorted'
  END
$fn$;

-- P1-4 + P1-C: what the confirm describes. Timestamps are rendered in UTC so the list and the resolver agree whatever the session's TimeZone is.
-- R1-B6: the line's status-code mapping (counts_as_present, dtr_status, propagates_to_dtr) is part of the token: it decides what Count writes, so a re-map between the list and the click fails the check.
CREATE OR REPLACE FUNCTION public.dar__closed_hold_token(h public.dtr_source_conflicts, c public.dtr_entries, l public.dar_entries) RETURNS text
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = '' SET timezone = 'UTC'
AS $fn$
  SELECT md5(ROW(h.id, h.version, c.id, c.detachment_id, c.source, c.status, c.time_in, c.time_out, c.hours_worked, c.hours_rendered, c.manually_edited_at, c.updated_at,
                 l.id, l.guard_id, l.work_date, l.detachment_id, l.status_code, l.time_in, l.time_out, l.updated_at,
                 (SELECT ROW(s.counts_as_present, s.dtr_status, s.propagates_to_dtr)::text FROM public.dar_status_codes s WHERE s.code = l.status_code))::text)
$fn$;

-- P3: what dar_apply_entry_to_dtr would write for this line (its first block), for the list and the audit: NULL = it writes nothing (draft, a status that claims no payroll, a present line with no time in).
-- hours = hours_rendered ?? hours_worked as payroll reads it (the apply writes both alike); NULL hours = time-in only at a DAR-owned site.
CREATE OR REPLACE FUNCTION public.dar__apply_preview(d public.dar_entries) RETURNS jsonb
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = ''
AS $fn$
DECLARE
  v_present boolean;
  v_status  text;
  v_prop    boolean;
  v_hours   numeric;
  v_cell    public.dtr_entries;
BEGIN
  IF d.guard_id IS NULL OR d.draft_or_submitted = 'draft' THEN RETURN NULL; END IF;
  SELECT counts_as_present, dtr_status, propagates_to_dtr INTO v_present, v_status, v_prop FROM public.dar_status_codes WHERE code = d.status_code;
  IF v_prop IS NULL OR NOT v_prop OR v_present IS NULL THEN RETURN NULL; END IF;
  IF NOT v_present THEN
    RETURN jsonb_build_object('status', v_status, 'hours', 0, 'time_in', NULL, 'time_out', NULL);
  END IF;
  IF d.time_in IS NULL THEN RETURN NULL; END IF;
  IF d.time_out IS NOT NULL THEN
    v_hours := ROUND(EXTRACT(EPOCH FROM (d.time_out - d.time_in)) / 3600.0, 2);
    IF v_hours > 999.99 THEN v_hours := NULL; END IF;
    RETURN jsonb_build_object('status', 'present', 'hours', v_hours, 'time_in', d.time_in, 'time_out', d.time_out);
  END IF;
  -- time in only: a DAR-owned date clears the out-time and the hours; elsewhere the cell keeps its own (the apply's merge)
  IF public.dar_owns_hours(d.detachment_id, d.work_date) THEN
    RETURN jsonb_build_object('status', 'present', 'hours', NULL, 'time_in', d.time_in, 'time_out', NULL);
  END IF;
  SELECT * INTO v_cell FROM public.dtr_entries c WHERE c.guard_id = d.guard_id AND c.work_date = d.work_date;
  RETURN jsonb_build_object('status', coalesce(v_cell.status, 'present'), 'hours', v_cell.hours_worked, 'time_in', d.time_in, 'time_out', v_cell.time_out);
END
$fn$;

-- VG-1: the saved DMC time charts of A and B that cover the day (a saved chart shows a difference until it is regenerated; the nightly drift sweep checks only signed ones).
CREATE OR REPLACE FUNCTION public.dar__closed_hold_charts(p_a uuid, p_b uuid, p_date date) RETURNS jsonb
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = ''
AS $fn$
  SELECT coalesce(jsonb_agg(jsonb_build_object('id', d.id, 'detachment_id', d.detachment_id, 'period_code', d.period_code, 'signed', d.signed_at IS NOT NULL,
                                               'has_snapshot', EXISTS (SELECT 1 FROM public.dmc_line_items i WHERE i.dmc_document_id = d.id))
                  ORDER BY d.detachment_id, d.period_code, d.id), '[]'::jsonb)
    FROM public.dmc_documents d
   WHERE d.detachment_id IN (p_a, p_b) AND d.voided_at IS NULL AND p_date BETWEEN d.period_start AND d.period_end
$fn$;

-- P2-F: create (p_open_hold NULL: a plain INSERT, the partial unique index turns a logic bug into 23505, then ONE admin bell) or refresh and rebind the open hold (no bell). Stamps A's cell like dtr_record_source_conflict.
CREATE OR REPLACE FUNCTION public.dar__hold_closed_cell(p_prior public.dtr_entries, p_line public.dar_entries, p_new_hours numeric, p_new_status text, p_open_hold uuid) RETURNS void
LANGUAGE plpgsql SECURITY DEFINER SET search_path = ''
AS $fn$
DECLARE
  v_id uuid;
  -- R1-B4: the filer is the verified session when there is one; updated_by_user_id is caller-supplied text on the line, so it names the filer only for a service / SQL writer (no session).
  v_by uuid := coalesce(auth.uid(), p_line.updated_by_user_id);
BEGIN
  IF p_open_hold IS NULL THEN
    INSERT INTO public.dtr_source_conflicts
      (guard_id, work_date, detachment_id, from_source, to_source, resolution, was_manually_edited,
       prior_time_in, prior_time_out, prior_hours_worked, prior_status, prior_updated_at,
       new_time_in, new_time_out, new_hours_worked, new_status,
       attempt_detachment_id, dar_entry_id, held_by, hold_count, last_held_at, version, held_xid)
    VALUES
      (p_prior.guard_id, p_prior.work_date, p_prior.detachment_id, p_prior.source, 'dar', 'held_closed_period', false,
       p_prior.time_in, p_prior.time_out, p_prior.hours_worked, p_prior.status, p_prior.updated_at,
       p_line.time_in, p_line.time_out, p_new_hours, p_new_status,
       p_line.detachment_id, p_line.id, v_by, 1, now(), 1, pg_catalog.txid_current())
    RETURNING id INTO v_id;
    INSERT INTO public.admin_notifications (type, priority, title, body, resource_type, resource_id, payload)
    VALUES ('dar.claim_clash', 'high', 'Guard''s hours held for the office',
            'A site''s report named a guard whose time that day belongs to another site with a closed payroll. The guard stays paid there until the office decides on the DAR dashboard.',
            'dtr_source_conflicts', v_id, '{}'::jsonb);
  ELSE
    UPDATE public.dtr_source_conflicts h SET
      prior_time_in = p_prior.time_in, prior_time_out = p_prior.time_out, prior_hours_worked = p_prior.hours_worked, prior_status = p_prior.status, prior_updated_at = p_prior.updated_at,
      new_time_in = p_line.time_in, new_time_out = p_line.time_out, new_hours_worked = p_new_hours, new_status = p_new_status,
      attempt_detachment_id = p_line.detachment_id, dar_entry_id = p_line.id, held_by = v_by,
      hold_count = h.hold_count + 1, last_held_at = now(),
      version = h.version + CASE WHEN (h.prior_time_in, h.prior_time_out, h.prior_hours_worked, h.prior_status, h.new_time_in, h.new_time_out, h.new_hours_worked, h.new_status,
                                       h.attempt_detachment_id, h.dar_entry_id, h.held_by)
                                      IS DISTINCT FROM (p_prior.time_in, p_prior.time_out, p_prior.hours_worked, p_prior.status, p_line.time_in, p_line.time_out, p_new_hours, p_new_status,
                                       p_line.detachment_id, p_line.id, v_by) THEN 1 ELSE 0 END
     WHERE h.id = p_open_hold AND h.resolution = 'held_closed_period' AND h.resolved_at IS NULL;
    IF NOT FOUND THEN
      RAISE EXCEPTION 'dar__hold_closed_cell: open hold % not found', p_open_hold USING ERRCODE = 'XX000';
    END IF;
  END IF;
  -- Mark the cell (source_conflict_at is not in the flag trigger's UPDATE OF list, so this cannot re-enter the recompute).
  UPDATE public.dtr_entries SET source_conflict_at = now() WHERE guard_id = p_prior.guard_id AND work_date = p_prior.work_date;
END
$fn$;

-- 3. dar_apply_entry_to_dtr: 1a's body (20270118130000 section 2b) verbatim except the prior cell is read FOR UPDATE and the cross-site order of P2-G sits between the hand-edit return and the
--   source-conflict record (marked #2968 1b). Same service_role-only grant.
CREATE OR REPLACE FUNCTION public.dar_apply_entry_to_dtr(d dar_entries)
 RETURNS void
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
DECLARE
  v_counts_as_present boolean;
  v_dtr_status        text;
  v_propagates        boolean;
  v_prescribed        numeric;
  v_hours             numeric;
  v_duty_end          timestamptz;
  v_prior             public.dtr_entries;
  v_new_status        text;
  v_closed            uuid[];
  v_hold              public.dtr_source_conflicts;
  v_kept              boolean;
BEGIN
  IF d.guard_id IS NULL OR d.draft_or_submitted = 'draft' THEN
    RETURN;
  END IF;

  SELECT counts_as_present, dtr_status, propagates_to_dtr
    INTO v_counts_as_present, v_dtr_status, v_propagates
  FROM public.dar_status_codes
  WHERE code = d.status_code;

  -- BORROWED: the guard is at another detachment today and THAT site's DAR owns
  -- their dtr_entries row. Writing anything here would overwrite real hours with
  -- this site's guess. Also the unknown-code path (no row -> NULL).
  IF v_propagates IS NULL OR NOT v_propagates THEN
    RETURN;
  END IF;

  IF v_counts_as_present IS NULL THEN
    RETURN;
  END IF;

  -- A present row with no time in writes nothing (see the final branch), so it
  -- must not raise a conflict either — a write that never happens cannot have
  -- overwritten anything. performDarSubmit refuses this shape by name anyway.
  IF v_counts_as_present AND d.time_in IS NULL THEN
    RETURN;
  END IF;

  -- What this row is about to assert, so a conflict record can state both sides.
  IF NOT v_counts_as_present THEN
    v_hours := 0;
    v_new_status := v_dtr_status;
  ELSE
    v_new_status := 'present';
    IF d.time_out IS NOT NULL THEN
      v_hours := ROUND(EXTRACT(EPOCH FROM (d.time_out - d.time_in)) / 3600.0, 2);
      -- Past numeric(5,2) the span is unstorable: leave it uncredited (NULL), never the column maximum.
      IF v_hours > 999.99 THEN v_hours := NULL; END IF;
    ELSE
      v_hours := NULL;
    END IF;
  END IF;

  -- #2968 R1-B1 (lock order, L3 before the cell): the guard-day lock BEFORE the prior cell is read or marked. A claim-UNCHANGED DAR save (a line that only adds times) takes no guard-day lock
  -- in its trigger, and the source-conflict record below UPDATEs the cell row (L6) before the upsert's INSERT trigger asks for the lock; a sound-off rebuild takes the lock first, then the
  -- cell: a cycle (40P01). Re-entry on a claim-changing save, which already holds it, waits on nothing.
  PERFORM public.dar_claim_lock(d.guard_id, d.work_date);

  -- #2968 1b (L6): the prior cell is read with a row lock, so "what is there" and "what we write over" are the same row (the upsert below takes this lock anyway). The guard-day lock above already
  -- serializes every cell INSERT, so a missing cell cannot appear between this read and the upsert.
  SELECT * INTO v_prior
  FROM public.dtr_entries
  WHERE guard_id = d.guard_id AND work_date = d.work_date
  FOR UPDATE;

  IF FOUND THEN
    -- A deliberate human correction, with a reason code and an editor. The DAR
    -- does not get to erase it silently; record what it wanted instead.
    IF v_prior.manually_edited_at IS NOT NULL THEN
      PERFORM public.dtr_record_source_conflict(
        v_prior, 'dar', 'kept_prior', d.time_in, d.time_out, v_hours, v_new_status);
      RETURN;
    END IF;

    IF v_prior.source IS DISTINCT FROM 'dar' THEN
      -- #2968 1b: a cell from another source at ANOTHER site (the cross-site order of P2-G: closed sites L7, exemptions, the open hold L8, the office's earlier Keep, then today's overwrite).
      IF v_prior.detachment_id IS NOT NULL AND v_prior.detachment_id IS DISTINCT FROM d.detachment_id THEN
        v_closed := public.dar__closed_sites(ARRAY[v_prior.detachment_id], d.work_date, true);

        IF EXISTS (SELECT 1 FROM public.dar_claim_clashes c
                    WHERE c.guard_id = d.guard_id AND c.work_date = d.work_date
                      AND c.moved_xid = pg_catalog.txid_current() AND c.attempt_detachment_id = d.detachment_id
                      AND v_closed <@ c.closed_ok_sites)
           OR EXISTS (SELECT 1 FROM public.dtr_source_conflicts x
                       WHERE x.guard_id = d.guard_id AND x.work_date = d.work_date AND x.resolution = 'held_closed_period'
                         AND x.resolved_xid = pg_catalog.txid_current() AND x.dar_entry_id = d.id AND x.detachment_id = v_prior.detachment_id
                         AND v_closed <@ x.closed_override_sites) THEN
          -- Exemption 1 (#2923 move) or 2 (the resolver's Count at B), in THIS transaction: the overwrite goes through (P2-a). A hold this transaction created was never seen, so it goes with its bell;
          -- an older open hold is retired.
          DELETE FROM public.admin_notifications n
           WHERE n.type = 'dar.claim_clash' AND n.resource_type = 'dtr_source_conflicts'
             AND n.resource_id IN (SELECT x.id FROM public.dtr_source_conflicts x
                                    WHERE x.guard_id = d.guard_id AND x.work_date = d.work_date AND x.resolution = 'held_closed_period'
                                      AND x.resolved_at IS NULL AND x.held_xid = pg_catalog.txid_current());
          DELETE FROM public.dtr_source_conflicts x
           WHERE x.guard_id = d.guard_id AND x.work_date = d.work_date AND x.resolution = 'held_closed_period'
             AND x.resolved_at IS NULL AND x.held_xid = pg_catalog.txid_current();
          UPDATE public.dtr_source_conflicts x
             SET outcome = 'closed_stale', resolved_at = clock_timestamp(), resolved_by = auth.uid(), version = x.version + 1
           WHERE x.guard_id = d.guard_id AND x.work_date = d.work_date AND x.resolution = 'held_closed_period' AND x.resolved_at IS NULL;
        ELSE
          -- L8: the open hold for this guard-day (the partial unique index allows one).
          SELECT * INTO v_hold FROM public.dtr_source_conflicts x
           WHERE x.guard_id = d.guard_id AND x.work_date = d.work_date AND x.resolution = 'held_closed_period' AND x.resolved_at IS NULL
          FOR UPDATE;
          IF FOUND THEN
            IF v_hold.detachment_id = v_prior.detachment_id AND v_hold.attempt_detachment_id = d.detachment_id THEN
              -- P1-A: the same two sites. B's line may be another row (B moved the guard to another post: lines are keyed per slot), so the hold is rebound to THIS line and refreshed, whatever the
              -- period state is now (A may have reopened): the cell stays at A until the office decides.
              PERFORM public.dar__hold_closed_cell(v_prior, d, v_hours, v_new_status, v_hold.id);
              RETURN;
            END IF;
            -- R2: another site's filing, or the cell has moved: the old hold is stale. Retire it and judge this filing fresh.
            UPDATE public.dtr_source_conflicts x
               SET outcome = 'closed_stale', resolved_at = clock_timestamp(), resolved_by = auth.uid(), version = x.version + 1
             WHERE x.id = v_hold.id;
          END IF;

          -- P2-G: the office's newest decision for this guard-day was Keep at THIS cell's site (closed_stale is not a decision): B's filing stays a hold even though A is open now.
          SELECT (x.outcome = 'kept_at_holder' AND x.detachment_id IS NOT DISTINCT FROM v_prior.detachment_id) INTO v_kept
            FROM public.dtr_source_conflicts x
           WHERE x.guard_id = d.guard_id AND x.work_date = d.work_date AND x.resolution = 'held_closed_period'
             AND x.outcome IN ('kept_at_holder', 'counted_at_attempt')
           ORDER BY x.resolved_at DESC, x.id DESC
           LIMIT 1;

          IF cardinality(v_closed) > 0 OR coalesce(v_kept, false) THEN
            PERFORM public.dar__hold_closed_cell(v_prior, d, v_hours, v_new_status, NULL);
            RETURN;   -- A's cell untouched; B's line and claim stay
          END IF;
        END IF;
      END IF;

      PERFORM public.dtr_record_source_conflict(
        v_prior, 'dar', 'overwritten', d.time_in, d.time_out, v_hours, v_new_status);
    END IF;
  ELSIF EXISTS (SELECT 1 FROM public.dtr_source_conflicts x
                 WHERE x.guard_id = d.guard_id AND x.work_date = d.work_date AND x.resolution = 'held_closed_period' AND x.resolved_at IS NULL
                   AND x.attempt_detachment_id = d.detachment_id) THEN
    -- #2968 1b R1-B1: no cell, and an open hold names THIS site (state no_time_record). Writing the line here would put the day into B's pay with no decision of the office: when B's pay is closed the hold
    --   stays (the office's Count {B} is the only way in; rederive_dtr_cell's tail does the open-B case). The peek above is safe without a lock (hold writers hold the guard-day lock L3); the closed
    --   sites are read next (L7), then the hold is locked (L8) in the order of the cell path, refreshed and rebound to this line (B may have moved the guard to another row).
    --   The resolver's Count marks the hold resolved BEFORE it applies, so it never gets here.
    v_closed := public.dar__closed_sites(ARRAY[d.detachment_id], d.work_date, true);
    IF cardinality(v_closed) > 0 THEN
      SELECT * INTO v_hold FROM public.dtr_source_conflicts x
       WHERE x.guard_id = d.guard_id AND x.work_date = d.work_date AND x.resolution = 'held_closed_period' AND x.resolved_at IS NULL
      FOR UPDATE;
      IF FOUND THEN
        UPDATE public.dtr_source_conflicts x SET
          new_time_in = d.time_in, new_time_out = d.time_out, new_hours_worked = v_hours, new_status = v_new_status,
          dar_entry_id = d.id, held_by = coalesce(auth.uid(), d.updated_by_user_id),
          hold_count = x.hold_count + 1, last_held_at = now(), version = x.version + 1
         WHERE x.id = v_hold.id;
        RETURN;   -- no cell is written; B's line and claim stay
      END IF;
    END IF;
  END IF;

  IF NOT v_counts_as_present THEN
    INSERT INTO public.dtr_entries
      (guard_id, detachment_id, work_date, status, hours_worked, source, time_from_schedule)
    VALUES
      (d.guard_id, d.detachment_id, d.work_date,
       v_dtr_status,
       0, 'dar', false)
    ON CONFLICT (guard_id, work_date) DO UPDATE SET
      status             = EXCLUDED.status,
      detachment_id      = EXCLUDED.detachment_id,
      time_in            = NULL,
      time_out           = NULL,
      hours_worked       = 0,
      hours_rendered     = NULL,
      is_extension       = false,
      is_undertime       = false,
      source             = 'dar',
      time_from_schedule = false,
      confirmed_by       = CASE WHEN public.dtr_entries.source = 'dar'
                                 AND public.dtr_entries.status IS NOT DISTINCT FROM EXCLUDED.status
                                 AND public.dtr_entries.detachment_id IS NOT DISTINCT FROM EXCLUDED.detachment_id
                                 AND public.dtr_entries.time_in IS NULL
                                 AND public.dtr_entries.time_out IS NULL
                                 AND public.dtr_entries.hours_worked IS NOT DISTINCT FROM 0
                                 AND public.dtr_entries.hours_rendered IS NULL
                            THEN public.dtr_entries.confirmed_by ELSE NULL END,
      confirmed_at       = CASE WHEN public.dtr_entries.source = 'dar'
                                 AND public.dtr_entries.status IS NOT DISTINCT FROM EXCLUDED.status
                                 AND public.dtr_entries.detachment_id IS NOT DISTINCT FROM EXCLUDED.detachment_id
                                 AND public.dtr_entries.time_in IS NULL
                                 AND public.dtr_entries.time_out IS NULL
                                 AND public.dtr_entries.hours_worked IS NOT DISTINCT FROM 0
                                 AND public.dtr_entries.hours_rendered IS NULL
                            THEN public.dtr_entries.confirmed_at ELSE NULL END,
      updated_at         = now();
    RETURN;
  END IF;

  IF d.time_in IS NOT NULL AND d.time_out IS NOT NULL THEN
    v_prescribed := public.prescribed_hours_for_shift(d.detachment_id, d.work_date, d.shift);
    v_duty_end   := public.duty_end_for_shift(d.detachment_id, d.work_date, d.shift);

    INSERT INTO public.dtr_entries
      (guard_id, detachment_id, work_date, time_in, time_out, status, shift,
       hours_worked, hours_rendered, is_extension, is_undertime, source,
       time_from_schedule)
    VALUES
      (d.guard_id, d.detachment_id, d.work_date, d.time_in, d.time_out,
       'present', d.shift, v_hours, v_hours,
       public.dtr_is_extension(v_hours, v_prescribed, d.time_in, d.time_out, v_duty_end),
       COALESCE(v_prescribed IS NOT NULL AND v_hours < v_prescribed, false),
       'dar', d.time_from_schedule)
    ON CONFLICT (guard_id, work_date) DO UPDATE SET
      time_in            = EXCLUDED.time_in,
      time_out           = EXCLUDED.time_out,
      status             = 'present',
      detachment_id      = EXCLUDED.detachment_id,
      shift              = EXCLUDED.shift,
      hours_worked       = EXCLUDED.hours_worked,
      hours_rendered     = EXCLUDED.hours_rendered,
      is_extension       = EXCLUDED.is_extension,
      is_undertime       = EXCLUDED.is_undertime,
      source             = 'dar',
      time_from_schedule = EXCLUDED.time_from_schedule,
      confirmed_by       = CASE WHEN public.dtr_entries.source = 'dar'
                                 AND public.dtr_entries.status = 'present'
                                 AND public.dtr_entries.time_in  IS NOT DISTINCT FROM EXCLUDED.time_in
                                 AND public.dtr_entries.time_out IS NOT DISTINCT FROM EXCLUDED.time_out
                                 AND public.dtr_entries.shift    IS NOT DISTINCT FROM EXCLUDED.shift
                                 AND public.dtr_entries.detachment_id IS NOT DISTINCT FROM EXCLUDED.detachment_id
                                 AND public.dtr_entries.hours_worked  IS NOT DISTINCT FROM EXCLUDED.hours_worked
                                 AND public.dtr_entries.hours_rendered IS NOT DISTINCT FROM EXCLUDED.hours_rendered
                            THEN public.dtr_entries.confirmed_by ELSE NULL END,
      confirmed_at       = CASE WHEN public.dtr_entries.source = 'dar'
                                 AND public.dtr_entries.status = 'present'
                                 AND public.dtr_entries.time_in  IS NOT DISTINCT FROM EXCLUDED.time_in
                                 AND public.dtr_entries.time_out IS NOT DISTINCT FROM EXCLUDED.time_out
                                 AND public.dtr_entries.shift    IS NOT DISTINCT FROM EXCLUDED.shift
                                 AND public.dtr_entries.detachment_id IS NOT DISTINCT FROM EXCLUDED.detachment_id
                                 AND public.dtr_entries.hours_worked  IS NOT DISTINCT FROM EXCLUDED.hours_worked
                                 AND public.dtr_entries.hours_rendered IS NOT DISTINCT FROM EXCLUDED.hours_rendered
                            THEN public.dtr_entries.confirmed_at ELSE NULL END,
      updated_at         = now();
    RETURN;
  END IF;

  -- time_in only (a DAR filed mid-shift).
  INSERT INTO public.dtr_entries
    (guard_id, detachment_id, work_date, time_in, status, shift, source,
     time_from_schedule)
  VALUES
    (d.guard_id, d.detachment_id, d.work_date, d.time_in,
     'present', d.shift, 'dar', d.time_from_schedule)
  ON CONFLICT (guard_id, work_date) DO UPDATE SET
    time_in            = EXCLUDED.time_in,
    detachment_id      = EXCLUDED.detachment_id,
    shift              = EXCLUDED.shift,
    -- At a DAR-owned date the DAR asserts the guard is present. At a non-owned
    -- date keep the live behaviour: this branch never touched status (a leave or
    -- day_off cell stays so — Decision 20).
    status             = CASE WHEN public.dar_owns_hours(EXCLUDED.detachment_id, EXCLUDED.work_date)
                              THEN 'present' ELSE public.dtr_entries.status END,
    -- At a DAR-owned date the DAR is the whole truth for the cell: a start-only
    -- DAR clears the earlier out/hours. At a non-owned date the old merge stays
    -- on every submission (a mid-shift DAR keeps a sound-off out-time). Not keyed
    -- on source: after the first merge the cell is source='dar' too.
    time_out           = CASE WHEN public.dar_owns_hours(EXCLUDED.detachment_id, EXCLUDED.work_date)
                              THEN NULL ELSE public.dtr_entries.time_out END,
    hours_worked       = CASE WHEN public.dar_owns_hours(EXCLUDED.detachment_id, EXCLUDED.work_date)
                              THEN NULL ELSE public.dtr_entries.hours_worked END,
    hours_rendered     = CASE WHEN public.dar_owns_hours(EXCLUDED.detachment_id, EXCLUDED.work_date)
                              THEN NULL ELSE public.dtr_entries.hours_rendered END,
    is_extension       = CASE WHEN public.dar_owns_hours(EXCLUDED.detachment_id, EXCLUDED.work_date)
                              THEN false ELSE public.dtr_entries.is_extension END,
    is_undertime       = CASE WHEN public.dar_owns_hours(EXCLUDED.detachment_id, EXCLUDED.work_date)
                              THEN false ELSE public.dtr_entries.is_undertime END,
    source             = 'dar',
    time_from_schedule = EXCLUDED.time_from_schedule,
    -- Unchanged = same start/shift/site AND nothing this write clears: at an
    -- owned date the out-time is cleared, so the old one must already be NULL;
    -- at a non-owned date the merged out/hours are kept, so they cannot change.
    confirmed_by       = CASE WHEN public.dtr_entries.source = 'dar'
                               AND public.dtr_entries.status = 'present'
                               AND public.dtr_entries.time_in IS NOT DISTINCT FROM EXCLUDED.time_in
                               AND (public.dtr_entries.time_out IS NULL
                                    OR NOT public.dar_owns_hours(EXCLUDED.detachment_id, EXCLUDED.work_date))
                               AND public.dtr_entries.shift IS NOT DISTINCT FROM EXCLUDED.shift
                               AND public.dtr_entries.detachment_id IS NOT DISTINCT FROM EXCLUDED.detachment_id
                          THEN public.dtr_entries.confirmed_by ELSE NULL END,
    confirmed_at       = CASE WHEN public.dtr_entries.source = 'dar'
                               AND public.dtr_entries.status = 'present'
                               AND public.dtr_entries.time_in IS NOT DISTINCT FROM EXCLUDED.time_in
                               AND (public.dtr_entries.time_out IS NULL
                                    OR NOT public.dar_owns_hours(EXCLUDED.detachment_id, EXCLUDED.work_date))
                               AND public.dtr_entries.shift IS NOT DISTINCT FROM EXCLUDED.shift
                               AND public.dtr_entries.detachment_id IS NOT DISTINCT FROM EXCLUDED.detachment_id
                          THEN public.dtr_entries.confirmed_at ELSE NULL END,
    updated_at         = now();
END;
$function$;
REVOKE EXECUTE ON FUNCTION public.dar_apply_entry_to_dtr(d dar_entries) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.dar_apply_entry_to_dtr(d dar_entries) TO service_role;

-- 4. dar_reconcile_orphan_dtr: 20260911200000 section 5 verbatim plus the exception before branch 2 (marked #2968 1b), then its service_role-only grant.
create or replace function public.dar_reconcile_orphan_dtr(
  p_guard_id         uuid,
  p_work_date        date,
  p_exclude_entry_id uuid
)
 returns void
 language plpgsql
 security definer
 set search_path to 'public'
as $function$
DECLARE
  v_other public.dar_entries%ROWTYPE;
  v_cnt   public.dtr_source_conflicts%ROWTYPE;
  v_n     integer;
  v_closed uuid[];
  v_sites uuid[];
  r       RECORD;
BEGIN
  IF p_guard_id IS NULL OR p_work_date IS NULL THEN
    RETURN;
  END IF;

  -- 1. Another signed DAR row still names this guard on this date AND claims a
  --    payroll row for them. The cell is still DAR-owned — re-derive it from
  --    that row rather than removing it. (Two posts / two shifts for one guard
  --    is the §5.3 collapse the application refuses; this branch is what keeps
  --    legacy rows honest.)
  SELECT * INTO v_other
    FROM public.dar_entries e
   WHERE e.guard_id = p_guard_id
     AND e.work_date = p_work_date
     AND e.draft_or_submitted <> 'draft'
     AND public.dar_code_propagates_to_dtr(e.status_code)
     AND (p_exclude_entry_id IS NULL OR e.id <> p_exclude_entry_id)
   ORDER BY e.updated_at DESC
   LIMIT 1;

  IF FOUND THEN
    PERFORM public.dar_apply_entry_to_dtr(v_other);
    RETURN;
  END IF;

  -- #2968 1b (P1-1 / R2): the line that is being released is the line an OPEN closed-pay hold names, and the cell is still A's own (another site's, unedited, not from the DAR): leave it. Keep at A
  --   (the line goes BORROWED), B deleting or drafting its line, and a guard swap on it all land here; without this the rebuild below would delete A's unedited sound-off cell and replay nothing.
  --   Not live-gated on purpose: the released line is no longer live by definition. Branch 1 stays first: when another line still names the guard, that apply re-holds.
  --   R1-B3: wherever the cell sits now. A Start / End sound-off at another site moves the unedited cell there, and the released line never wrote a cell that is not the DAR's, so it is left alone too.
  IF EXISTS (SELECT 1 FROM public.dtr_source_conflicts h
               JOIN public.dtr_entries c ON c.guard_id = h.guard_id AND c.work_date = h.work_date
              WHERE h.guard_id = p_guard_id AND h.work_date = p_work_date AND h.resolution = 'held_closed_period' AND h.resolved_at IS NULL
                AND h.dar_entry_id = p_exclude_entry_id
                AND c.source IS DISTINCT FROM 'dar' AND c.manually_edited_at IS NULL) THEN
    RETURN;
  END IF;

  -- #2968 1b R1-B2 / R2-B1 / R2-B2: the guard-day's newest decision of the office is a Count at B over a site that is closed NOW. The rebuild below would replay that site's sound-offs and put the hours back into the closed pay,
  --   undoing the office's decision from B's own open site. So this is decided on the Count and on the closed site, not on which line the Count named (B may have deleted and re-entered the line: a new id) and not on which
  --   sites were closed when it was counted (A may have been open then and closed since). The guard-day's unedited DAR cell goes wherever it sits (B's, or a third open site's that filed after B withdrew: branch 1 already ruled out any other live line claiming it), only the sound-offs of sites that are NOT closed now are replayed (R4-B1: a third site's own sound-off cell that its line had merged into, source 'dar', comes back; the closed site's never do, so its record is not rebuilt), and the office
  --   gets one bell only when a cell was removed and no payable hours came back (a replayed cell with hours is not counted hours withdrawn; a Start-only cell is). A reopened since (or open all along): the rebuild runs as before. L6 (the cell row) before L7 (the closed-site read), as everywhere.
  SELECT x.* INTO v_cnt FROM public.dtr_source_conflicts x
   WHERE x.guard_id = p_guard_id AND x.work_date = p_work_date AND x.resolution = 'held_closed_period' AND x.outcome IN ('kept_at_holder', 'counted_at_attempt')
   ORDER BY x.resolved_at DESC, x.id DESC
   LIMIT 1;
  IF FOUND AND v_cnt.outcome = 'counted_at_attempt' THEN
    PERFORM public.dar_claim_lock(p_guard_id, p_work_date);   -- L3 before the cell row, as rederive_dtr_cell does: the replay below inserts a cell
    PERFORM 1 FROM public.dtr_entries c WHERE c.guard_id = p_guard_id AND c.work_date = p_work_date FOR UPDATE;
    -- R5-B2: ONE dar__closed_sites call for the Count site and the guard-day's sound-off sites (it sorts the sites it locks within a call only: a second call after the Count site's lock could take a lower id
    --   after a higher one and deadlock a writer that locks sites in id order). That one result answers both questions below: is the Count site closed now, and which sound-off sites are open.
    v_sites := ARRAY(SELECT x.detachment_id FROM (SELECT v_cnt.detachment_id
                                                   UNION
                                                   SELECT g.detachment_id FROM public.guard_soundoffs g
                                                    WHERE g.guard_id = p_guard_id AND g.deleted_at IS NULL
                                                      AND public.soundoff_work_date(g.guard_id, g.type, g.submitted_at) = p_work_date) x
                      WHERE x.detachment_id IS NOT NULL);
    v_closed := public.dar__closed_sites(v_sites, p_work_date, true);
    IF v_cnt.detachment_id = ANY (v_closed) THEN
      DELETE FROM public.dtr_entries
       WHERE guard_id = p_guard_id AND work_date = p_work_date AND source = 'dar' AND manually_edited_at IS NULL;
      GET DIAGNOSTICS v_n = ROW_COUNT;
      IF v_n > 0 THEN
        FOR r IN
          SELECT g.guard_id, g.store_id, g.detachment_id, g.shift, g.type, g.submitted_at, g.hours_rendered
            FROM public.guard_soundoffs g
           WHERE g.guard_id = p_guard_id AND g.deleted_at IS NULL
             AND public.soundoff_work_date(g.guard_id, g.type, g.submitted_at) = p_work_date
             AND (g.detachment_id IS NULL OR g.detachment_id <> ALL (v_closed))
           ORDER BY g.submitted_at ASC
        LOOP
          PERFORM public.apply_soundoff_to_dtr(r.guard_id, r.store_id, r.detachment_id, r.shift, r.type, r.submitted_at, r.hours_rendered);
        END LOOP;
      END IF;
      -- R5-B1: the bell is about PAYABLE hours, not about a row: a replayed Start-only cell (time in, no hours) pays nothing. Same reading as the pay readers' dtrEntryHours: hours_rendered, else hours_worked; day-off / absent / leave count 0.
      IF v_n > 0 AND NOT EXISTS (SELECT 1 FROM public.dtr_entries c
                                  WHERE c.guard_id = p_guard_id AND c.work_date = p_work_date
                                    AND coalesce(c.status, 'present') NOT IN ('day_off', 'absent', 'leave') AND coalesce(c.hours_rendered, c.hours_worked, 0) > 0) THEN
        INSERT INTO public.admin_notifications (type, priority, title, body, resource_type, resource_id, payload)
        VALUES ('dar.claim_clash', 'high', 'Counted hours withdrawn',
                'A site withdrew a time record the office counted over another site''s closed payroll. The guard has no counted hours that day until the office adds or completes a time record; the closed site''s payroll was left as the office decided.',
                'dtr_source_conflicts', v_cnt.id, '{}'::jsonb);
      END IF;
      RETURN;
    END IF;
  END IF;

  -- 2. Nothing in the DAR claims this guard on this date any more. Remove the
  --    row the DAR wrote — but never one a human has hand-edited — and let the
  --    canonical re-derive rebuild it from sound-off evidence if any exists.
  DELETE FROM public.dtr_entries
   WHERE guard_id = p_guard_id
     AND work_date = p_work_date
     AND source = 'dar'
     AND manually_edited_at IS NULL;

  PERFORM public.rederive_dtr_cell(p_guard_id, p_work_date);
END;
$function$;
REVOKE EXECUTE ON FUNCTION public.dar_reconcile_orphan_dtr(uuid, date, uuid) FROM PUBLIC, anon, authenticated;
GRANT  EXECUTE ON FUNCTION public.dar_reconcile_orphan_dtr(uuid, date, uuid) TO service_role;

-- 5. rederive_dtr_cell: 1a's body (20270118130000 section 1) verbatim plus the P1-B tail after the replay loop (marked #2968 1b), then the same service_role-only grant.
CREATE OR REPLACE FUNCTION public.rederive_dtr_cell(p_guard_id uuid, p_work_date date)
 RETURNS void
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public', 'extensions', 'pg_temp'
AS $function$
DECLARE
  v_manual timestamptz;
  v_status text;
  r RECORD;
  v_h public.dtr_source_conflicts%ROWTYPE;
  v_line public.dar_entries%ROWTYPE;
  v_c uuid[];
BEGIN
  IF p_work_date IS NULL THEN RETURN; END IF;

  -- #2968 (lock order, L3 first): the guard-day lock BEFORE the cell is read or removed, the order every cell INSERT takes it (guard-day, then cell).
  -- Without it this function held the cell row and only then asked for the lock in its replay, against a DAR writer that held the lock and waited for the row: 40P01.
  PERFORM public.dar_claim_lock(p_guard_id, p_work_date);

  SELECT manually_edited_at, status INTO v_manual, v_status
    FROM public.dtr_entries
   WHERE guard_id = p_guard_id AND work_date = p_work_date;
  IF v_manual IS NOT NULL OR v_status IN ('leave', 'absent') THEN RETURN; END IF;

  DELETE FROM public.dtr_entries
   WHERE guard_id = p_guard_id AND work_date = p_work_date
     AND source = 'soundoff' AND manually_edited_at IS NULL
     AND NOT public.dar_owns_hours(detachment_id, work_date);

  FOR r IN
    SELECT g.guard_id, g.store_id, g.detachment_id, g.shift, g.type,
           g.submitted_at, g.hours_rendered
      FROM public.guard_soundoffs g
     WHERE g.guard_id = p_guard_id
       AND g.deleted_at IS NULL
       AND public.soundoff_work_date(g.guard_id, g.type, g.submitted_at) = p_work_date
     ORDER BY g.submitted_at ASC
  LOOP
    PERFORM public.apply_soundoff_to_dtr(
      r.guard_id, r.store_id, r.detachment_id, r.shift, r.type,
      r.submitted_at, r.hours_rendered);
  END LOOP;

  -- #2968 1b P1-B tail: the cell is gone (the sound-offs it came from were deleted, or the rebuild above found nothing to replay) while an open hold's line is still live: nobody pays the guard that day.
  -- Put the day back at B, which is today's end state, but only while B's pay is open: closed pay at B changes only with the office's confirm (OD1), so then the hold stays and the office sees "No time record".
  -- The line is read without a row lock: this transaction holds L3, so any edit of that line waits at L3 and re-applies after us (taking L2 here would invert the lock order).
  IF NOT EXISTS (SELECT 1 FROM public.dtr_entries WHERE guard_id = p_guard_id AND work_date = p_work_date) THEN
    SELECT h.* INTO v_h FROM public.dtr_source_conflicts h
     WHERE h.guard_id = p_guard_id AND h.work_date = p_work_date AND h.resolution = 'held_closed_period' AND h.resolved_at IS NULL
       AND public.dar__closed_hold_live(h);
    IF FOUND THEN
      SELECT * INTO v_line FROM public.dar_entries e WHERE e.id = v_h.dar_entry_id;
      IF FOUND THEN
        v_c := public.dar__closed_sites(ARRAY[v_line.detachment_id], p_work_date, true);
        IF cardinality(v_c) = 0 THEN
          PERFORM public.dar_apply_entry_to_dtr(v_line);
        END IF;
      END IF;
    END IF;
  END IF;
END;
$function$;
REVOKE EXECUTE ON FUNCTION public.rederive_dtr_cell(uuid, date) FROM PUBLIC, anon, authenticated;
GRANT  EXECUTE ON FUNCTION public.rederive_dtr_cell(uuid, date) TO service_role;

-- 6. The office RPCs (gated: admin tier AND the Manhour section; no table read, since 1a revoked SELECT on dtr_source_conflicts from authenticated).

-- The list: every OPEN hold with the LIVE values the office is judging (the stored prior_* / new_* are the values at the last hold, kept as a fallback), the token the resolver will compare, and what Count would write.
-- Order: holds the office can still act on first, newest day first.
CREATE OR REPLACE FUNCTION public.dar_closed_cell_holds()
RETURNS TABLE (
  id uuid, guard_id uuid, guard_name text, work_date date,
  a_detachment_id uuid, a_detachment_name text, b_detachment_id uuid, b_detachment_name text,
  state text, version integer, hold_count integer, first_held_at timestamptz, last_held_at timestamptz, held_by uuid, held_by_name text,
  cell_id uuid, cell_detachment_id uuid, cell_source text, cell_status text, cell_time_in timestamptz, cell_time_out timestamptz, cell_hours_worked numeric, cell_hours_rendered numeric,
  line_id uuid, b_time_in timestamptz, b_time_out timestamptz, b_status_code text, b_status_label text,
  prior_time_in timestamptz, prior_time_out timestamptz, prior_hours_worked numeric, new_time_in timestamptz, new_time_out timestamptz, new_hours_worked numeric,
  a_closed boolean, b_closed boolean, b_line_needs text, count_result jsonb, charts jsonb, token text, can_edit boolean)
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = ''
AS $fn$
BEGIN
  IF auth.uid() IS NULL OR NOT public.is_admin_tier() OR NOT public.doc201_admin_can_view_section(auth.uid(), 'manhour') THEN
    RAISE EXCEPTION 'not allowed' USING ERRCODE = '42501';
  END IF;
  RETURN QUERY
  SELECT h.id, h.guard_id, g.full_name::text, h.work_date,
         h.detachment_id, ad.name::text, h.attempt_detachment_id, bd.name::text,
         s.state, h.version, h.hold_count, h.created_at, h.last_held_at, h.held_by, hp.full_name::text,
         c.id, c.detachment_id, c.source, c.status, c.time_in, c.time_out, c.hours_worked, c.hours_rendered,
         l.id,
         CASE WHEN s.live THEN l.time_in ELSE h.new_time_in END, CASE WHEN s.live THEN l.time_out ELSE h.new_time_out END,
         CASE WHEN s.live THEN l.status_code ELSE h.new_status END, CASE WHEN s.live THEN sc.label::text ELSE NULL END,
         h.prior_time_in, h.prior_time_out, h.prior_hours_worked, h.new_time_in, h.new_time_out, h.new_hours_worked,
         (cardinality(public.dar__closed_sites(ARRAY[h.detachment_id], h.work_date, false)) > 0),
         (cardinality(public.dar__closed_sites(ARRAY[h.attempt_detachment_id], h.work_date, false)) > 0),
         CASE WHEN s.live THEN public.dar__line_needs(l.status_code, l.time_in, l.time_out, l.detachment_id, l.work_date) ELSE NULL END,
         CASE WHEN s.live THEN public.dar__apply_preview(l) ELSE NULL END,
         public.dar__closed_hold_charts(h.detachment_id, h.attempt_detachment_id, h.work_date),
         public.dar__closed_hold_token(h, c, l),
         public.dar__can_edit_manhour()
    FROM public.dtr_source_conflicts h
    LEFT JOIN public.employees g ON g.id = h.guard_id
    LEFT JOIN public.detachments ad ON ad.id = h.detachment_id
    LEFT JOIN public.detachments bd ON bd.id = h.attempt_detachment_id
    LEFT JOIN public.dtr_entries c ON c.guard_id = h.guard_id AND c.work_date = h.work_date
    LEFT JOIN public.dar_entries l ON l.id = h.dar_entry_id
    LEFT JOIN public.dar_status_codes sc ON sc.code = l.status_code
    LEFT JOIN public.profiles hp ON hp.id = h.held_by
    CROSS JOIN LATERAL (SELECT public.dar__closed_hold_live(h) AS live, public.dar__closed_hold_state(h) AS state) s
   WHERE h.resolution = 'held_closed_period' AND h.resolved_at IS NULL
   ORDER BY (s.state = 'sorted'), h.work_date DESC, h.id;
END
$fn$;

-- admin-tier-ok: dar_resolve_closed_cell_hold — the caller is gated by is_admin_tier() and dar__can_edit_manhour(); the 'admin' literal in the body is the audit_log.actor_role value it writes (mirror of auditActorRole in lib/audit-log.ts)
-- active-gate-ok: dar_resolve_closed_cell_hold — the caller gate is is_admin_tier() (an active admin-tier account) plus dar__can_edit_manhour() (profiles.status = 'active'); the role tests in the body only pick the audit_log.actor_role label
-- The decision. Lock order (Rev 6 row 6): read (no lock) -> L1 (A,d),(B,d) ascending -> L2 (the hold's line) -> L3 -> L6 -> L7 -> L8 (re-read; EWT01 if rebound) -> action.
--   keep_at_holder  (state held): the line goes BORROWED (bound to guard, day and site), A's cell is not written; outcome kept_at_holder; supervisor notice hold_kept.
--   count_at_attempt (state held or no_time_record): the line must be complete (EWT05); p_expected_closed_sites must equal the closed sites this changes (held: closed(A,B); no_time_record: closed(A,B) within {B}, A's pay
--                    no longer changes); then the apply moves the cell to B (exemption 2) and the cell is checked at B; outcome counted_at_attempt; supervisor notice hold_counted.
--   close           (state sorted only): outcome closed_stale, no notice.
-- Every action writes ONE audit_log row in this transaction (an insert failure rolls the decision back). Errors: 42501 not allowed, 22023 bad argument, P0002 missing, P0001 already resolved, EWT01 changed while looking,
-- EWT05 the line needs its times, XX000 a post-check failed.
CREATE OR REPLACE FUNCTION public.dar_resolve_closed_cell_hold(p_hold_id uuid, p_action text, p_expected_token text, p_expected_closed_sites uuid[])
RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path = ''
AS $fn$
DECLARE
  v_uid      uuid := auth.uid();
  h          public.dtr_source_conflicts%ROWTYPE;
  l          public.dar_entries%ROWTYPE;
  c          public.dtr_entries%ROWTYPE;
  c2         public.dtr_entries%ROWTYPE;
  v_line_id  uuid;
  v_s        uuid;
  v_live     uuid[];
  v_need     uuid[];
  v_state    text;
  v_needs    text;
  v_outcome  text;
  v_notified boolean := false;
  v_preview  jsonb;
  v_charts   jsonb;
  v_roles    text[];
  v_email    text;
  v_role     text;
BEGIN
  IF v_uid IS NULL OR NOT public.is_admin_tier() OR NOT public.dar__can_edit_manhour() THEN
    RAISE EXCEPTION 'not allowed' USING ERRCODE = '42501';
  END IF;
  IF p_hold_id IS NULL OR p_action IS NULL OR p_expected_token IS NULL OR p_action NOT IN ('keep_at_holder', 'count_at_attempt', 'close')
     OR (p_action = 'count_at_attempt' AND p_expected_closed_sites IS NULL)
     OR (p_action <> 'count_at_attempt' AND p_expected_closed_sites IS NOT NULL) THEN
    RAISE EXCEPTION 'dar_resolve_closed_cell_hold: invalid argument' USING ERRCODE = '22023';
  END IF;

  SELECT * INTO h FROM public.dtr_source_conflicts x WHERE x.id = p_hold_id AND x.resolution = 'held_closed_period';   -- no lock yet
  IF NOT FOUND THEN RAISE EXCEPTION 'hold not found' USING ERRCODE = 'P0002'; END IF;
  IF h.resolved_at IS NOT NULL THEN RAISE EXCEPTION 'hold already resolved' USING ERRCODE = 'P0001'; END IF;

  -- L1: the DMC resolver's site-date key for A and for B, ascending (the flag recompute touches every cell at a site-date).
  FOR v_s IN SELECT DISTINCT s FROM unnest(ARRAY[h.detachment_id, h.attempt_detachment_id]) AS s WHERE s IS NOT NULL ORDER BY s LOOP
    PERFORM pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended('dtr_resolve:' || v_s::text || ':' || h.work_date::text, 0));
  END LOOP;
  -- L2: B's line (the one the hold named when we read it).
  v_line_id := h.dar_entry_id;
  SELECT * INTO l FROM public.dar_entries x WHERE x.id = v_line_id FOR UPDATE;
  -- L3, L6, L7
  PERFORM public.dar_claim_lock(h.guard_id, h.work_date);
  SELECT * INTO c FROM public.dtr_entries x WHERE x.guard_id = h.guard_id AND x.work_date = h.work_date FOR UPDATE;
  v_live := public.dar__closed_sites(ARRAY[h.detachment_id, h.attempt_detachment_id], h.work_date, true);
  -- L8: the hold again, under the locks. A writer may have retired it, or rebound it to another line, while we waited; locking that line now would be out of order, so say "changed".
  SELECT * INTO h FROM public.dtr_source_conflicts x WHERE x.id = p_hold_id FOR UPDATE;
  IF NOT FOUND OR h.resolved_at IS NOT NULL THEN RAISE EXCEPTION 'hold already resolved' USING ERRCODE = 'P0001'; END IF;
  IF h.dar_entry_id IS DISTINCT FROM v_line_id THEN RAISE EXCEPTION 'This changed while you were looking.' USING ERRCODE = 'EWT01'; END IF;

  -- R1-B6: the line's status-code row (its mapping is in the token) cannot be re-mapped between the check below and the apply: a re-map waits for this transaction.
  PERFORM 1 FROM public.dar_status_codes sc WHERE sc.code = l.status_code FOR SHARE;
  IF public.dar__closed_hold_token(h, c, l) IS DISTINCT FROM p_expected_token THEN
    RAISE EXCEPTION 'This changed while you were looking.' USING ERRCODE = 'EWT01';
  END IF;
  v_state := public.dar__closed_hold_state(h);

  IF p_action = 'keep_at_holder' THEN
    IF v_state <> 'held' THEN RAISE EXCEPTION 'This changed while you were looking.' USING ERRCODE = 'EWT01'; END IF;
    v_outcome := 'kept_at_holder';
    -- Bound to the held guard, day and site (P1-C). The hold stays open for this statement so the reconcile exception keeps A's cell; the outcome is stamped after.
    UPDATE public.dar_entries x SET status_code = 'BORROWED', draft_or_submitted = 'amended', updated_by_user_id = v_uid
     WHERE x.id = h.dar_entry_id AND x.guard_id = h.guard_id AND x.work_date = h.work_date AND x.detachment_id = h.attempt_detachment_id;
    IF NOT FOUND THEN RAISE EXCEPTION 'This changed while you were looking.' USING ERRCODE = 'EWT01'; END IF;
    SELECT * INTO c2 FROM public.dtr_entries x WHERE x.guard_id = h.guard_id AND x.work_date = h.work_date;
    IF NOT FOUND OR c2.id IS DISTINCT FROM c.id OR c2.detachment_id IS DISTINCT FROM h.detachment_id THEN
      RAISE EXCEPTION 'dar_resolve_closed_cell_hold: Keep at A changed the time record' USING ERRCODE = 'XX000';
    END IF;
    v_need := '{}';
    UPDATE public.dtr_source_conflicts x SET outcome = v_outcome, resolved_at = clock_timestamp(), resolved_by = v_uid, version = x.version + 1 WHERE x.id = h.id;
    v_notified := public.dar__send_decided_notice(h.held_by, h.guard_id, h.work_date, h.attempt_detachment_id, 'hold_kept', h.detachment_id);

  ELSIF p_action = 'count_at_attempt' THEN
    IF v_state NOT IN ('held', 'no_time_record') THEN RAISE EXCEPTION 'This changed while you were looking.' USING ERRCODE = 'EWT01'; END IF;
    v_outcome := 'counted_at_attempt';
    v_needs := public.dar__line_needs(l.status_code, l.time_in, l.time_out, l.detachment_id, l.work_date);
    IF v_needs IS NOT NULL THEN
      RAISE EXCEPTION 'The line still needs its times.' USING ERRCODE = 'EWT05', DETAIL = jsonb_build_object('needs', v_needs)::text;
    END IF;
    -- the closed sites this Count changes: held = A's closed pay moves to B and B's own closed day is written; no_time_record = only B's (A has no cell to lose)
    v_need := CASE WHEN v_state = 'held' THEN v_live
                   ELSE coalesce((SELECT array_agg(x.s ORDER BY x.s) FROM unnest(v_live) AS x(s) WHERE x.s = h.attempt_detachment_id), '{}'::uuid[]) END;
    IF NOT (v_need <@ p_expected_closed_sites AND v_need @> p_expected_closed_sites) THEN
      RAISE EXCEPTION 'This changed while you were looking.' USING ERRCODE = 'EWT01';
    END IF;
    v_preview := public.dar__apply_preview(l);
    UPDATE public.dtr_source_conflicts x SET outcome = v_outcome, resolved_at = clock_timestamp(), resolved_by = v_uid, closed_override_sites = v_need,
           resolved_xid = pg_catalog.txid_current(), version = x.version + 1 WHERE x.id = h.id;
    PERFORM public.dar_apply_entry_to_dtr(l);   -- exemption 2 lets the overwrite through and records 'overwritten'
    SELECT * INTO c2 FROM public.dtr_entries x WHERE x.guard_id = h.guard_id AND x.work_date = h.work_date;
    IF NOT FOUND OR c2.detachment_id IS DISTINCT FROM h.attempt_detachment_id THEN
      RAISE EXCEPTION 'dar_resolve_closed_cell_hold: Count at B left the time record elsewhere' USING ERRCODE = 'XX000';
    END IF;
    v_notified := public.dar__send_decided_notice(h.held_by, h.guard_id, h.work_date, h.attempt_detachment_id, 'hold_counted', h.attempt_detachment_id);

  ELSE
    IF v_state <> 'sorted' THEN RAISE EXCEPTION 'This changed while you were looking.' USING ERRCODE = 'EWT01'; END IF;
    v_outcome := 'closed_stale';
    v_need := '{}';
    UPDATE public.dtr_source_conflicts x SET outcome = v_outcome, resolved_at = clock_timestamp(), resolved_by = v_uid, version = x.version + 1 WHERE x.id = h.id;
  END IF;

  -- P1-7: the audit row in THIS transaction (the actor is the caller; mirror of auditActorRole in lib/audit-log.ts). No handler: a failed insert rolls the decision back.
  v_charts := public.dar__closed_hold_charts(h.detachment_id, h.attempt_detachment_id, h.work_date);
  SELECT p.roles, lower(coalesce(p.email, u.email)) INTO v_roles, v_email FROM public.profiles p LEFT JOIN auth.users u ON u.id = p.id WHERE p.id = v_uid;
  v_role := CASE
    WHEN 'super_admin' = ANY (coalesce(v_roles, '{}'::text[])) THEN 'super_admin'
    WHEN coalesce(array_length(v_roles, 1), 0) = 0 THEN 'anonymous'
    WHEN 'department_manager' = ANY (v_roles) THEN 'department_manager'
    WHEN public.has_admin_tier_role(v_roles) THEN 'admin'
    WHEN 'supervisor' = ANY (v_roles) THEN 'supervisor'
    WHEN 'sa' = ANY (v_roles) THEN 'sa'
    WHEN 'guard' = ANY (v_roles) THEN 'guard'
    ELSE 'anonymous' END;
  INSERT INTO public.audit_log (created_at, actor_id, actor_email, actor_role, action, resource_type, resource_id, ip, user_agent, metadata)
  VALUES (clock_timestamp(), v_uid, v_email, v_role, 'dar.closed_cell_hold_resolved', 'dtr_source_conflicts', h.id::text, NULL, NULL,
          jsonb_build_object(
            'outcome', v_outcome, 'guard_id', h.guard_id, 'work_date', h.work_date, 'holder_detachment_id', h.detachment_id, 'attempt_detachment_id', h.attempt_detachment_id,
            'dar_entry_id', h.dar_entry_id, 'state', v_state, 'closed_override_sites', coalesce(v_need, '{}'::uuid[]),
            'cell_before', CASE WHEN c.id IS NULL THEN NULL ELSE jsonb_build_object('id', c.id, 'detachment_id', c.detachment_id, 'source', c.source, 'status', c.status,
                              'time_in', c.time_in, 'time_out', c.time_out, 'hours_worked', c.hours_worked, 'hours_rendered', c.hours_rendered) END,
            'b_status_code', l.status_code, 'count_result', v_preview, 'charts', v_charts));

  RETURN jsonb_build_object('outcome', v_outcome, 'notified', v_notified);
END
$fn$;

-- B's writers and loaders (service role only): the live holds whose filing is at p_detachment on p_date, for the toast and the badge. State held or no_time_record only (a sorted hold shows nothing);
-- p_entry_ids narrows to the lines just written (P2-1).
CREATE OR REPLACE FUNCTION public.dar_report_closed_holds(p_detachment uuid, p_date date, p_entry_ids uuid[] DEFAULT NULL)
RETURNS TABLE (hold_id uuid, guard_id uuid, guard_name text, work_date date, a_detachment_id uuid, a_detachment_name text, state text, dar_entry_id uuid)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = ''
AS $fn$
  SELECT h.id, h.guard_id, g.full_name::text, h.work_date, h.detachment_id, ad.name::text, s.state, h.dar_entry_id
    FROM public.dtr_source_conflicts h
    LEFT JOIN public.employees g ON g.id = h.guard_id
    LEFT JOIN public.detachments ad ON ad.id = h.detachment_id
    CROSS JOIN LATERAL (SELECT public.dar__closed_hold_state(h) AS state) s
   WHERE h.resolution = 'held_closed_period' AND h.resolved_at IS NULL
     AND h.attempt_detachment_id = p_detachment AND h.work_date = p_date
     AND s.state IN ('held', 'no_time_record')
     AND (p_entry_ids IS NULL OR h.dar_entry_id = ANY (p_entry_ids))
   ORDER BY g.full_name, h.id
$fn$;

-- Rev 3 + Rev 5 P2-2: the read-only history of every source flip (open holds live on the list, not here). Chip data: resolution, outcome, was_manually_edited, from / to source.
-- p_source matches from_source OR to_source exactly (unknown value: zero rows); p_detachment_id matches the cell's site OR the filing site; p_from > p_to is 22023; p_limit 1..200 (more is clamped to 200).
CREATE OR REPLACE FUNCTION public.dar_source_conflict_history(
  p_detachment_id uuid DEFAULT NULL, p_from date DEFAULT NULL, p_to date DEFAULT NULL, p_source text DEFAULT NULL, p_limit integer DEFAULT 50, p_offset integer DEFAULT 0)
RETURNS TABLE (
  id uuid, guard_id uuid, guard_name text, work_date date, detachment_id uuid, detachment_name text, attempt_detachment_id uuid, attempt_detachment_name text,
  from_source text, to_source text, resolution text, outcome text, was_manually_edited boolean,
  prior_time_in timestamptz, prior_time_out timestamptz, prior_hours_worked numeric, prior_status text,
  new_time_in timestamptz, new_time_out timestamptz, new_hours_worked numeric, new_status text,
  created_at timestamptz, resolved_at timestamptz, resolved_by_name text, closed_override_sites uuid[], total_count bigint)
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = ''
AS $fn$
BEGIN
  IF auth.uid() IS NULL OR NOT public.is_admin_tier() OR NOT public.doc201_admin_can_view_section(auth.uid(), 'manhour') THEN
    RAISE EXCEPTION 'not allowed' USING ERRCODE = '42501';
  END IF;
  IF (p_from IS NOT NULL AND p_to IS NOT NULL AND p_from > p_to) OR p_limit IS NULL OR p_limit < 1 OR p_offset IS NULL OR p_offset < 0 THEN
    RAISE EXCEPTION 'dar_source_conflict_history: invalid argument' USING ERRCODE = '22023';
  END IF;
  RETURN QUERY
  SELECT x.id, x.guard_id, g.full_name::text, x.work_date, x.detachment_id, ad.name::text, x.attempt_detachment_id, bd.name::text,
         x.from_source, x.to_source, x.resolution, x.outcome, x.was_manually_edited,
         x.prior_time_in, x.prior_time_out, x.prior_hours_worked, x.prior_status,
         x.new_time_in, x.new_time_out, x.new_hours_worked, x.new_status,
         x.created_at, x.resolved_at, rp.full_name::text, x.closed_override_sites, count(*) OVER ()
    FROM public.dtr_source_conflicts x
    LEFT JOIN public.employees g ON g.id = x.guard_id
    LEFT JOIN public.detachments ad ON ad.id = x.detachment_id
    LEFT JOIN public.detachments bd ON bd.id = x.attempt_detachment_id
    LEFT JOIN public.profiles rp ON rp.id = x.resolved_by
   WHERE NOT (x.resolution = 'held_closed_period' AND x.resolved_at IS NULL)
     AND (p_detachment_id IS NULL OR x.detachment_id = p_detachment_id OR x.attempt_detachment_id = p_detachment_id)
     AND (p_from IS NULL OR x.work_date >= p_from) AND (p_to IS NULL OR x.work_date <= p_to)
     AND (p_source IS NULL OR x.from_source = p_source OR x.to_source = p_source)
   ORDER BY x.created_at DESC, x.id DESC
   LIMIT least(p_limit, 200) OFFSET p_offset;
END
$fn$;

-- 7. Grants. definer-grant-ok: the six internal helpers above are REVOKEd from every role below; the restated functions keep their service_role-only grants (sections 3-5).
REVOKE ALL ON FUNCTION public.dar__closed_hold_live(public.dtr_source_conflicts) FROM PUBLIC, anon, authenticated, service_role;
REVOKE ALL ON FUNCTION public.dar__closed_hold_state(public.dtr_source_conflicts) FROM PUBLIC, anon, authenticated, service_role;
REVOKE ALL ON FUNCTION public.dar__closed_hold_token(public.dtr_source_conflicts, public.dtr_entries, public.dar_entries) FROM PUBLIC, anon, authenticated, service_role;
REVOKE ALL ON FUNCTION public.dar__apply_preview(public.dar_entries) FROM PUBLIC, anon, authenticated, service_role;
REVOKE ALL ON FUNCTION public.dar__closed_hold_charts(uuid, uuid, date) FROM PUBLIC, anon, authenticated, service_role;
REVOKE ALL ON FUNCTION public.dar__hold_closed_cell(public.dtr_entries, public.dar_entries, numeric, text, uuid) FROM PUBLIC, anon, authenticated, service_role;
REVOKE ALL ON FUNCTION public.dar_closed_cell_holds() FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.dar_closed_cell_holds() TO authenticated;
REVOKE ALL ON FUNCTION public.dar_resolve_closed_cell_hold(uuid, text, text, uuid[]) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.dar_resolve_closed_cell_hold(uuid, text, text, uuid[]) TO authenticated;
REVOKE ALL ON FUNCTION public.dar_source_conflict_history(uuid, date, date, text, integer, integer) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.dar_source_conflict_history(uuid, date, date, text, integer, integer) TO authenticated;
REVOKE ALL ON FUNCTION public.dar_report_closed_holds(uuid, date, uuid[]) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.dar_report_closed_holds(uuid, date, uuid[]) TO service_role;
-- R1-B5 / R2-B3 / R3-B2: the table now carries the office's decisions (outcome, resolved_xid, closed_override_sites) and the open holds the apply trusts, which only the resolver and the apply (definer code) may write or erase. service_role keeps SELECT only
--   (it was created GRANT ALL: TRUNCATE, TRIGGER and REFERENCES go too).
REVOKE ALL ON public.dtr_source_conflicts FROM service_role;
GRANT SELECT ON public.dtr_source_conflicts TO service_role;

-- 8. Postconditions: the catalog proves what this migration promises.
do $post$
declare
  v_problems text[] := '{}';
  v_src      text;
  v_t        text;
  v_owner    oid;
begin
  -- the table
  if (select count(*) from information_schema.columns where table_schema = 'public' and table_name = 'dtr_source_conflicts'
        and column_name in ('attempt_detachment_id', 'dar_entry_id', 'held_by', 'hold_count', 'last_held_at', 'version', 'resolved_at', 'resolved_by', 'outcome', 'closed_override_sites', 'resolved_xid', 'held_xid')) <> 12 then
    v_problems := array_append(v_problems, 'a hold column of dtr_source_conflicts is missing');
  end if;
  if (select count(*) from pg_constraint where conrelid = 'public.dtr_source_conflicts'::regclass and convalidated
        and conname in ('dtr_source_conflicts_resolution_check', 'dtr_source_conflicts_hold_shape_check', 'dtr_source_conflicts_outcome_pair_check', 'dtr_source_conflicts_outcome_check', 'dtr_source_conflicts_resolved_xid_check')) <> 5 then
    v_problems := array_append(v_problems, 'a dtr_source_conflicts CHECK is missing or not validated');
  end if;
  if not exists (select 1 from pg_constraint where conrelid = 'public.dtr_source_conflicts'::regclass and conname = 'dtr_source_conflicts_resolution_check' and pg_get_constraintdef(oid) like '%held_closed_period%') then
    v_problems := array_append(v_problems, 'the resolution CHECK does not allow held_closed_period');
  end if;
  if not exists (select 1 from pg_indexes where schemaname = 'public' and indexname = 'dtr_source_conflicts_open_hold_key' and indexdef like 'CREATE UNIQUE INDEX%' and indexdef like '%resolved_at IS NULL%') then
    v_problems := array_append(v_problems, 'the open-hold partial unique index is missing');
  end if;
  -- the restated bodies
  select p.prosrc into v_src from pg_proc p where p.oid = 'public.dar_apply_entry_to_dtr(public.dar_entries)'::regprocedure;
  if strpos(v_src, 'dar__hold_closed_cell') = 0 or strpos(v_src, 'resolved_xid') = 0 or strpos(v_src, 'moved_xid') = 0 or strpos(v_src, 'held_xid') = 0
     or strpos(v_src, 'dar_claim_lock') = 0 or strpos(v_src, 'dar_claim_lock') > strpos(v_src, 'SELECT * INTO v_prior')
     or strpos(substr(v_src, strpos(v_src, 'SELECT * INTO v_prior'), 160), 'FOR UPDATE') = 0 then
    v_problems := array_append(v_problems, 'dar_apply_entry_to_dtr does not take the guard-day lock, then the prior cell FOR UPDATE, then the hold branch');
  end if;
  select p.prosrc into v_src from pg_proc p where p.oid = 'public.dar_reconcile_orphan_dtr(uuid,date,uuid)'::regprocedure;
  if strpos(v_src, 'held_closed_period') = 0 or strpos(v_src, 'h.dar_entry_id = p_exclude_entry_id') = 0 or strpos(v_src, 'held_closed_period') > strpos(v_src, 'DELETE FROM public.dtr_entries') then
    v_problems := array_append(v_problems, 'dar_reconcile_orphan_dtr has no hold exception before its delete');
  end if;
  -- R5-B2: the Count site and the sound-off sites are locked in ONE dar__closed_sites call (it sorts within a call only: two calls could take a lower id after a higher one and deadlock a writer that locks sites in id order)
  if (length(v_src) - length(replace(v_src, 'dar__closed_sites(', ''))) / length('dar__closed_sites(') <> 1 then
    v_problems := array_append(v_problems, 'dar_reconcile_orphan_dtr does not read the closed sites in exactly one dar__closed_sites call');
  end if;
  select p.prosrc into v_src from pg_proc p where p.oid = 'public.rederive_dtr_cell(uuid,date)'::regprocedure;
  if strpos(v_src, 'dar_claim_lock') = 0 or strpos(v_src, 'dar_claim_lock') > strpos(v_src, 'DELETE FROM public.dtr_entries')
     or strpos(v_src, 'dar__closed_hold_live') < strpos(v_src, 'apply_soundoff_to_dtr') or strpos(v_src, 'dar_apply_entry_to_dtr') = 0 then
    v_problems := array_append(v_problems, 'rederive_dtr_cell lost the guard-day lock or has no tail');
  end if;
  -- the resolver: L1 before the first row lock, and its owner can write the audit row
  select p.prosrc, p.proowner into v_src, v_owner from pg_proc p where p.oid = 'public.dar_resolve_closed_cell_hold(uuid,text,text,uuid[])'::regprocedure;
  if strpos(v_src, 'dtr_resolve:') = 0 or strpos(v_src, 'dtr_resolve:') > strpos(v_src, 'FOR UPDATE') then
    v_problems := array_append(v_problems, 'the resolver does not take the dtr_resolve: site-date locks before its first FOR UPDATE');
  end if;
  if not has_table_privilege(v_owner, 'public.audit_log', 'INSERT') then
    v_problems := array_append(v_problems, 'the resolver''s owner cannot INSERT into audit_log');
  end if;
  -- definer + pinned search_path on every new function; who may execute what
  for v_t in select unnest(array[
      'public.dar__closed_hold_live(public.dtr_source_conflicts)', 'public.dar__closed_hold_state(public.dtr_source_conflicts)',
      'public.dar__closed_hold_token(public.dtr_source_conflicts,public.dtr_entries,public.dar_entries)', 'public.dar__apply_preview(public.dar_entries)',
      'public.dar__closed_hold_charts(uuid,uuid,date)', 'public.dar__hold_closed_cell(public.dtr_entries,public.dar_entries,numeric,text,uuid)',
      'public.dar_closed_cell_holds()', 'public.dar_resolve_closed_cell_hold(uuid,text,text,uuid[])', 'public.dar_report_closed_holds(uuid,date,uuid[])',
      'public.dar_source_conflict_history(uuid,date,date,text,integer,integer)']) loop
    if not exists (select 1 from pg_proc p where p.oid = v_t::regprocedure and p.prosecdef and 'search_path=""' = any (coalesce(p.proconfig, '{}'::text[]))) then
      v_problems := array_append(v_problems, format('%s is not SECURITY DEFINER with search_path pinned to empty', v_t));
    end if;
    if has_function_privilege('anon', v_t, 'EXECUTE') then v_problems := array_append(v_problems, format('%s is executable by anon', v_t)); end if;
  end loop;
  for v_t in select unnest(array[
      'public.dar__closed_hold_live(public.dtr_source_conflicts)', 'public.dar__closed_hold_state(public.dtr_source_conflicts)',
      'public.dar__closed_hold_token(public.dtr_source_conflicts,public.dtr_entries,public.dar_entries)', 'public.dar__apply_preview(public.dar_entries)',
      'public.dar__closed_hold_charts(uuid,uuid,date)', 'public.dar__hold_closed_cell(public.dtr_entries,public.dar_entries,numeric,text,uuid)',
      'public.dar_report_closed_holds(uuid,date,uuid[])', 'public.dar_apply_entry_to_dtr(public.dar_entries)', 'public.dar_reconcile_orphan_dtr(uuid,date,uuid)', 'public.rederive_dtr_cell(uuid,date)']) loop
    if has_function_privilege('authenticated', v_t, 'EXECUTE') then v_problems := array_append(v_problems, format('%s is executable by authenticated', v_t)); end if;
  end loop;
  for v_t in select unnest(array[
      'public.dar__closed_hold_live(public.dtr_source_conflicts)', 'public.dar__closed_hold_state(public.dtr_source_conflicts)',
      'public.dar__closed_hold_token(public.dtr_source_conflicts,public.dtr_entries,public.dar_entries)', 'public.dar__apply_preview(public.dar_entries)',
      'public.dar__closed_hold_charts(uuid,uuid,date)', 'public.dar__hold_closed_cell(public.dtr_entries,public.dar_entries,numeric,text,uuid)']) loop
    if has_function_privilege('service_role', v_t, 'EXECUTE') then v_problems := array_append(v_problems, format('%s is executable by service_role', v_t)); end if;
  end loop;
  for v_t in select unnest(array['public.dar_closed_cell_holds()', 'public.dar_resolve_closed_cell_hold(uuid,text,text,uuid[])', 'public.dar_source_conflict_history(uuid,date,date,text,integer,integer)']) loop
    if not has_function_privilege('authenticated', v_t, 'EXECUTE') then v_problems := array_append(v_problems, format('%s is not executable by authenticated', v_t)); end if;
  end loop;
  if not has_function_privilege('service_role', 'public.dar_report_closed_holds(uuid,date,uuid[])', 'EXECUTE')
     or not has_function_privilege('service_role', 'public.dar_apply_entry_to_dtr(public.dar_entries)', 'EXECUTE')
     or not has_function_privilege('service_role', 'public.dar_reconcile_orphan_dtr(uuid,date,uuid)', 'EXECUTE')
     or not has_function_privilege('service_role', 'public.rederive_dtr_cell(uuid,date)', 'EXECUTE') then
    v_problems := array_append(v_problems, 'a service_role grant is missing');
  end if;
  if has_table_privilege('authenticated', 'public.dtr_source_conflicts', 'SELECT') or has_table_privilege('anon', 'public.dtr_source_conflicts', 'SELECT') then
    v_problems := array_append(v_problems, 'a session role can SELECT dtr_source_conflicts');
  end if;
  if has_table_privilege('service_role', 'public.dtr_source_conflicts', 'INSERT') or has_table_privilege('service_role', 'public.dtr_source_conflicts', 'UPDATE')
     or has_table_privilege('service_role', 'public.dtr_source_conflicts', 'DELETE') or has_table_privilege('service_role', 'public.dtr_source_conflicts', 'TRUNCATE')
     or has_table_privilege('service_role', 'public.dtr_source_conflicts', 'TRIGGER') or has_table_privilege('service_role', 'public.dtr_source_conflicts', 'REFERENCES') or not has_table_privilege('service_role', 'public.dtr_source_conflicts', 'SELECT') then
    v_problems := array_append(v_problems, 'service_role can write or erase holds directly or lost SELECT on dtr_source_conflicts');
  end if;
  if (select count(*) from public.notification_registry where (source, key) = ('admin', 'dar.claim_clash') and enabled) <> 1 then
    v_problems := array_append(v_problems, 'the dar.claim_clash bell is not in the notification registry');
  end if;
  if cardinality(v_problems) > 0 then
    raise exception 'dar_closed_cell_hold postconditions failed: %', array_to_string(v_problems, '; ');
  end if;
end
$post$;

NOTIFY pgrst, 'reload schema';
