-- 20260608130001_awol_notice_proof.sql
-- (Renamed from 20260608130000 — that 14-digit version collided with #234's
--  20260608130000_queue_name_sort_views.sql on `main`, breaking the e2e CI
--  `supabase db reset` replay on schema_migrations_pkey. Bumped +1s; no SQL
--  change. Both were already applied live via MCP under distinct versions, so
--  this rename only affects the from-zero CI replay.)
-- PR4b #6: attach post-office proof (stamped registry receipt / return slip)
-- onto a notice. Image stored in the existing private awol-letters bucket under
-- proof/<caseId>/<noticeId>/...; only the path + uploader audit live here.
ALTER TABLE public.awol_notices
  ADD COLUMN IF NOT EXISTS proof_path        text,
  ADD COLUMN IF NOT EXISTS proof_uploaded_by uuid REFERENCES public.profiles(id),
  ADD COLUMN IF NOT EXISTS proof_uploaded_at timestamptz;

COMMENT ON COLUMN public.awol_notices.proof_path IS
  'Storage path in awol-letters bucket for the uploaded post-office proof image (PR4b #6).';
