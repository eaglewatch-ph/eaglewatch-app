-- Unified leave-screening criteria on guard_movement_reports.
--
-- The four "policy screening" criteria (Texted Supervisor / Called Supervisor /
-- 3rd-Day Updates / Proof Presented) that previously lived ONLY on the Request
-- Back to Duty (RBTD) form are now captured at LEAVE-FILING time too
-- (Sick / Emergency / Paternity / Maternity), so the data carries over to the
-- RBTD form and the screening is consistent across the lifecycle.
--
-- Design notes:
--  * These `scr_*` columns are shared by the four leave types. RBTD keeps its
--    own `rbtd_*` columns (it pre-fills its criteria by READING the leave's
--    `scr_*`, then persists to `rbtd_*` as before) — no churn on the RBTD flow.
--  * 3rd-day updates continue to live in `leave_3rd_day_status`
--    (keyed by parent_movement_id = the leave movement); the count is derived,
--    so there is no `scr_third_day_*` column.
--  * Paternity/Maternity legally skip the 3rd-day check-in, so the UI shows a
--    3-criterion variant for them — no schema difference needed.

alter table public.guard_movement_reports
  -- Criterion 1 — Texted Supervisor
  add column if not exists scr_texted_supv          boolean,
  add column if not exists scr_texted_at            timestamptz,
  add column if not exists scr_texted_person        text,
  add column if not exists scr_texted_attachment_url text,
  -- Criterion 2 — Called Supervisor
  add column if not exists scr_called_supv          boolean,
  add column if not exists scr_called_at            timestamptz,
  add column if not exists scr_called_person        text,
  add column if not exists scr_called_attachment_url text,
  -- Criterion 4 — Proof Presented
  add column if not exists scr_proof_presented      boolean,
  add column if not exists scr_proof_attachment_url text,
  -- RBTD revision 1: "person who received" becomes free text (the old
  -- *_person_id uuid pickers did not work reliably). Keep the uuid columns for
  -- historical reference; new writes go to these text columns.
  add column if not exists rbtd_texted_person_name  text,
  add column if not exists rbtd_called_person_name  text;

-- ── Backfill: RBTD person names from the old uuid FK → employee full_name ─────
update public.guard_movement_reports g
   set rbtd_texted_person_name = e.full_name
  from public.employees e
 where g.rbtd_texted_person_id = e.id
   and g.rbtd_texted_person_name is null;

update public.guard_movement_reports g
   set rbtd_called_person_name = e.full_name
  from public.employees e
 where g.rbtd_called_person_id = e.id
   and g.rbtd_called_person_name is null;

-- ── Backfill: existing Sick/Emergency leaves → scr_* (best-effort) ───────────
-- So in-flight leaves carry over to RBTD and the detail view can show criteria.
-- Conservative: derive texted/called + their times + the person who answered.
-- Proof is intentionally left NULL for historical rows (the legacy "evidence"
-- attachment is not the same thing as compliance proof, and the legacy fields
-- remain visible in the detail view).
update public.guard_movement_reports
   set scr_texted_supv = (sl_time_texted_supv is not null),
       scr_texted_at   = sl_time_texted_supv,
       scr_texted_person = sl_answered_by,
       scr_called_supv = (sl_time_called_supv is not null or sl_called_at is not null),
       scr_called_at   = coalesce(sl_called_at, sl_time_called_supv),
       scr_called_person = sl_answered_by
 where movement_type = 'on_sick_leave'
   and scr_texted_supv is null
   and scr_called_supv is null;

update public.guard_movement_reports
   set scr_texted_supv = (el_time_texted_supv is not null),
       scr_texted_at   = el_time_texted_supv,
       scr_texted_person = el_answered_by,
       scr_called_supv = (el_time_called_supv is not null or el_called_at is not null),
       scr_called_at   = coalesce(el_called_at, el_time_called_supv),
       scr_called_person = el_answered_by
 where movement_type = 'on_emergency_leave'
   and scr_texted_supv is null
   and scr_called_supv is null;

-- GRANTs (no-op on current default; future-proofs per the new-column template).
grant select, insert, update, delete on public.guard_movement_reports to authenticated;
grant all on public.guard_movement_reports to service_role;
