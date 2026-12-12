-- The 71 stores already linked in Step 1.5 set mcdo_stores.detachment_id but
-- left detachments.store_code empty. Copy each linked store's code onto its
-- detachment. Idempotent; respects collisions by copying the LINKED store's code.
update public.detachments d
set store_code = s.store_code
from public.mcdo_stores s
where s.detachment_id = d.id
  and (d.store_code is null or d.store_code = '');
