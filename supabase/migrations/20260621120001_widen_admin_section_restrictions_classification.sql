-- Widen the admin_section_restrictions classification CHECK to cover all 8
-- ADMIN_CLASSIFICATIONS (adds 'sa' + 'supervisor'), matching the assignment UI
-- (UserEditSheet / actions.ts validate against the full ADMIN_CLASSIFICATIONS).
--
-- Before this, only the 6 "department" classifications could carry a restriction
-- row, so an admin given the `sa` or `supervisor` classification could never be
-- denied ANY section (incl. `discipline`) — an effectively un-restrictable
-- "see-everything" classification. Widening the CHECK lets the permissions
-- matrix restrict them like any other classification.
alter table public.admin_section_restrictions
  drop constraint if exists admin_section_restrictions_classification_check;

alter table public.admin_section_restrictions
  add constraint admin_section_restrictions_classification_check
  check (classification = any (array[
    'deployment', 'discipline', 'manhour', 'accounting',
    'materials', 'operations', 'sa', 'supervisor'
  ]::text[]));
