-- Track WHO last reconciled a detachment's duty-window ↔ IDOF drift, alongside
-- the existing drift_reconciled_at timestamp (migration 20260621130000). Powers
-- the "by {name}" attribution on the "Last reconciled …" indicator (profile
-- line + Manpower row chip tooltip). Additive + nullable: NULL = never
-- reconciled via the drift tool, or reconciled before this column existed.
-- Stores the auth user id (auth.uid()); names are resolved at read time by
-- joining public.profiles. No GRANT needed — column privileges inherit the
-- existing table grants (matches the _at migration).
alter table public.detachments
  add column if not exists drift_reconciled_by uuid;

comment on column public.detachments.drift_reconciled_by is
  'Auth user id of whoever last deliberately reconciled duty-window↔IDOF drift. Paired with drift_reconciled_at. NULL = never reconciled via the drift tool. Resolve to a name via public.profiles at read time.';
