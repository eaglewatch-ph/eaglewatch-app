-- Seed the canonical "rehire clearance" non-conforming-tag label used by the
-- AWOL rehire flag (PR12). Fill-if-absent: re-runs are no-ops; an owner-renamed
-- label is NOT re-inserted under the old name twice thanks to the guard.
-- Code resolves this label BY EXACT NAME (lib/awol/rehire-flag.ts
-- REHIRE_CLEARANCE_LABEL) — keep the string identical.
INSERT INTO public.non_conforming_tag_labels (label, sort_order)
SELECT 'Rehire clearance — prior permanent AWOL', 900
WHERE NOT EXISTS (
  SELECT 1 FROM public.non_conforming_tag_labels
   WHERE label = 'Rehire clearance — prior permanent AWOL'
);
