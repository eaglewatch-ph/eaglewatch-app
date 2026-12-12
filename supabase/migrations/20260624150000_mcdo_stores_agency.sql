-- McDo Stores: editable Agency column. NULL renders as "Unknown" in the UI.
-- Most of the 510 org-chart stores are guarded by other agencies; "Eaglewatch"
-- (one word) is ours. Indexed for the faceted Agency filter.
alter table public.mcdo_stores add column if not exists agency text;
create index if not exists mcdo_stores_agency_idx on public.mcdo_stores (agency);
