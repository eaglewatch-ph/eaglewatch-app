-- Follow-up to 20260526120000_rbtd_overhaul.sql per code-review.
--
-- 1. Explicit deny-all DELETE policy on ias_records.
--    IAS records are evidentiary / append-only. Corrections happen via
--    UPDATE (which is guarded by the acknowledgment-freeze in
--    saveIasRecord server action). Without an explicit policy, RLS
--    silently no-ops DELETE — correct by accident but confusing.
--
-- 2. Document the SELECT policy's reliance on parent movement RLS.
--    (Postgres RLS subqueries DO apply parent table RLS by default —
--    no code change needed, but adding the comment in the source so
--    future readers don't second-guess it.)

begin;

comment on policy ias_records_select on public.ias_records is
  'Inherits guard_movement_reports RLS via the EXISTS subquery — Postgres applies RLS to subqueries by default. Tightening here would be redundant.';

create policy ias_records_no_delete on public.ias_records
  for delete using (false);

comment on policy ias_records_no_delete on public.ias_records is
  'IAS records are append-only. Corrections happen via UPDATE.';

commit;
