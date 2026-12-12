-- Three new first-class tag labels for the Demand Chart "Tags" group.
-- The "Expired 201 Files" tags already exist (NBI / Police / Brgy / combined)
-- and are aggregated client-side; these three are net-new buckets.
INSERT INTO public.non_conforming_tag_labels (label, sort_order, active) VALUES
  ('Pending Resignation', 5,  true),
  ('Transfer Request',    7,  true),
  ('Incomplete',          9,  true)
ON CONFLICT (label) DO NOTHING;
