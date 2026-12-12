-- One detachment ↔ one store. Partial unique index (NULLs are unconstrained).
create unique index if not exists mcdo_stores_detachment_id_uq
  on public.mcdo_stores (detachment_id)
  where detachment_id is not null;
