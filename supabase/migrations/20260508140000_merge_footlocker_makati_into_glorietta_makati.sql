-- Footlocker Makati was a duplicate detachment of Footlocker Glorietta Makati;
-- per user, merge the two and remove Footlocker Makati. Re-point referential
-- data; for tables with unique conflicts, drop the duplicate rows on the
-- losing side (Glorietta Makati already has the equivalent row).

-- 2 PS detachment inspections — re-point.
UPDATE public.sa_inspections_planet_sports_det
SET detachment_id = 'c9c74384-fa40-4472-9667-f87ed4d02790'
WHERE detachment_id = '8b656188-2cc3-4ce1-845f-5bada9ad4275';

-- 1 idof_entries row — re-point.
UPDATE public.idof_entries
SET detachment_id = 'c9c74384-fa40-4472-9667-f87ed4d02790'
WHERE detachment_id = '8b656188-2cc3-4ce1-845f-5bada9ad4275';

-- 2 demand_snapshots conflict with Glorietta Makati's existing rows on the
-- same snapshot_date (UNIQUE(detachment_id, snapshot_date)). Glorietta is the
-- surviving detachment — drop the Footlocker Makati duplicates.
DELETE FROM public.demand_snapshots
WHERE detachment_id = '8b656188-2cc3-4ce1-845f-5bada9ad4275';

-- Now safe to delete the duplicate detachment.
DELETE FROM public.detachments WHERE id = '8b656188-2cc3-4ce1-845f-5bada9ad4275';
