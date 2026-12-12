-- Track when a detachment's duty-window ↔ IDOF-hours drift was last deliberately
-- reconciled (either direction: "set duty window" or "set IDOF", single-cell or
-- bulk). Powers the "Last reconciled …" indicator on the detachment profile.
-- Additive + nullable: NULL means the store has never been reconciled via the
-- drift tool. No GRANT needed — column privileges inherit the existing table grants.
alter table public.detachments
  add column if not exists drift_reconciled_at timestamptz;

comment on column public.detachments.drift_reconciled_at is
  'Last time duty-window↔IDOF drift was deliberately resolved (bulk or single-cell, either direction). NULL = never reconciled via the drift tool.';
