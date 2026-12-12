-- Re-point sa_inspections_sp.store_id FK from the legacy `stores` table to
-- the masterlist-backed `detachments` table. Column name is retained
-- (`store_id`) to avoid rippling rename through existing client code.
-- Safe to apply while the table is empty.

ALTER TABLE public.sa_inspections_sp
  DROP CONSTRAINT IF EXISTS sa_inspections_sp_store_id_fkey;

ALTER TABLE public.sa_inspections_sp
  ADD CONSTRAINT sa_inspections_sp_store_id_fkey
  FOREIGN KEY (store_id) REFERENCES public.detachments(id) ON DELETE SET NULL;
