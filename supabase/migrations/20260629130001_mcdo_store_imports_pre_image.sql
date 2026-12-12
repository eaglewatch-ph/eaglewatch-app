-- PR C (undo last import): capture a pre-image at commit so a committed import
-- can be reverted to the prior DB state. Additive columns on the existing
-- mcdo_store_imports table (admin-only RLS already covers pre_image's contact
-- snapshot). status gains a 'reverted' value — the column is bare text with no
-- CHECK, so no constraint edit is needed.
alter table public.mcdo_store_imports
  add column if not exists pre_image   jsonb,
  add column if not exists reverted_at timestamptz,
  add column if not exists reverted_by uuid references public.profiles(id);
