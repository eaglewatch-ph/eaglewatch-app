-- Travel Grades PR5: "can't fix" marker for the address-fix worklist.
-- Some home addresses (rural, no street exists) can never geocode to
-- rooftop/range no matter how HR rewrites them; an admin marks those
-- dismissed so HR stops re-chasing. Cleared explicitly by the Undo action;
-- cleared IMPLICITLY by the row becoming routable (the worklist classifier
-- checks routability before the dismissal flag).
-- ADD COLUMN inherits the employees table grants — no GRANT block needed.
ALTER TABLE public.employees
  ADD COLUMN IF NOT EXISTS address_fix_dismissed_at timestamptz,
  ADD COLUMN IF NOT EXISTS address_fix_dismissed_by uuid,
  ADD COLUMN IF NOT EXISTS address_fix_note text;

COMMENT ON COLUMN public.employees.address_fix_dismissed_at IS 'Travel-grades address-fix worklist: when an admin marked this home address unfixable. Null = on the worklist (if blocked).';
COMMENT ON COLUMN public.employees.address_fix_dismissed_by IS 'auth user id of the dismissing admin.';
COMMENT ON COLUMN public.employees.address_fix_note IS 'Optional admin note on why the address cannot be fixed.';
