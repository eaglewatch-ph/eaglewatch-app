-- Soft-close flag for the quarterly importer: a store absent from a new org
-- chart is flagged closed (closed_at set), never deleted. NULL = active.
alter table public.mcdo_stores add column if not exists closed_at timestamptz;
create index if not exists mcdo_stores_closed_at_idx
  on public.mcdo_stores (closed_at) where closed_at is not null;
