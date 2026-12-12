-- ================================================================
-- Detachment city + area cleanup (per user assignments 2026-05-06)
--
-- 1. Reassign detachments with compound city values ("Antipolo / Libis"
--    and "Libis / Pasig") to single cities — user assigned each row's
--    actual city + area.
-- 2. Resolve "Unknown" city detachments to actual cities + areas.
-- 3. Unify "Pampanga", "Pampanga North", "Pampanga South" into one
--    city: "Pampanga".
-- 4. Hard-delete "Footlocker Province" (no SAs, soundoffs, DTR, or
--    movements; CASCADE removes its 1 idof_entry + 2 demand_snapshots).
--
-- Area values still use the legacy 'Metro Manila' / 'Province' tier in
-- this migration — the 4-tier (NCR/Luzon/Visayas/Mindanao) migration
-- ships in a follow-up file. So Antipolo, Pililia, etc. remain
-- 'Province' here and get reclassified to 'Luzon' there.
-- ================================================================

-- A1. Antipolo / Libis (1 row) -> Libis / Metro Manila
UPDATE public.detachments SET city = 'Libis'
 WHERE id = 'b385d80d-69d5-4a2c-9e93-cbe15ee74391';   -- ANZ Libis

-- B. Libis / Pasig (9 rows) -> per-row assignment
UPDATE public.detachments SET city = 'Eastwood'
 WHERE id = '7d8ecf94-3a6d-46df-be8e-efebdd02d2f1';   -- Foot Locker Eastwood
UPDATE public.detachments SET city = 'Pasig'
 WHERE id = '43b5c4ef-21d3-4db3-8f8a-4644224c0418';   -- Foot Locker Estancia Mall
UPDATE public.detachments SET city = 'San Juan'
 WHERE id = '192fc413-a233-418a-9d89-d191fcc52dbc';   -- Foot Locker Greenhills
UPDATE public.detachments SET city = 'Pasig'
 WHERE id = '10725638-2e84-43f7-b91b-d06b4c89a7b0';   -- Foot Locker Opus Mall
UPDATE public.detachments SET city = 'Quezon City'
 WHERE id = '7b014ca1-065e-44ff-818b-86df93c193f6';   -- Foot Locker Uptown Katipunan
-- Planet Sports Antipolo: city + area both change (Antipolo is Rizal)
UPDATE public.detachments SET city = 'Antipolo', area = 'Province'
 WHERE id = 'fee7b008-9bb1-4ae2-9fce-b8e9807c6b1d';   -- Planet Sports Antipolo
UPDATE public.detachments SET city = 'Marikina'
 WHERE id = 'aadc287d-2701-43a0-b7ab-d5ca48fb47f0';   -- Planet Sports Ayala Feliz Marikina
UPDATE public.detachments SET city = 'San Juan'
 WHERE id = '7d75657e-3edb-4c00-9af3-0df301f1981b';   -- Planet Sports Greenhills Asia
UPDATE public.detachments SET city = 'Pasig'
 WHERE id = 'd68e5874-0db6-44b5-ba97-fe34b7d21b1f';   -- Sports Warehouse Metro East

-- C. Unknown (22 rows -> 21 after the delete; one is removed)
UPDATE public.detachments SET city = 'San Juan', area = 'Metro Manila'
 WHERE id = 'ced9ca1a-fb2b-4950-af3f-6d8444581229';   -- Crisanta Tower 1
UPDATE public.detachments SET city = 'Quezon City', area = 'Metro Manila'
 WHERE id = '3a1a26bc-25ee-4128-97b6-b1adc088061c';   -- Eaglewatch Security Services
-- Footlocker Province (id 1097f40a...) is deleted at the bottom.
UPDATE public.detachments SET city = 'Pililia'
 WHERE id = '5d509717-5c61-4b16-8f09-9f2ebbe0557c';   -- Ingrid Operation
UPDATE public.detachments SET city = 'Antipolo'
 WHERE id = '233655f5-fb3d-4da7-8b2e-4c09b4dfb8ce';   -- Lenjul Building Antipolo
UPDATE public.detachments SET city = 'Rodriguez'
 WHERE id = '86f5cf26-66c9-48c2-a3a0-d6eabd13e972';   -- Lenjul Montalban Poultry
UPDATE public.detachments SET city = 'Pampanga'
 WHERE id = '9a4a63db-3e22-4a44-bf06-15e3f0f90cc2';   -- Lionheart Farm
UPDATE public.detachments SET city = 'Quezon City', area = 'Metro Manila'
 WHERE id = '4e0635e4-b472-4e2e-b50b-b1126bed4cb0';   -- LM Power
UPDATE public.detachments SET city = 'Taguig', area = 'Metro Manila'
 WHERE id = '5a4d7384-eea4-42ef-acb3-a26b329cbe9c';   -- Megaworld Taguig
UPDATE public.detachments SET city = 'Makati', area = 'Metro Manila'
 WHERE id = 'bb801db1-1922-48f3-9854-b307570d3f78';   -- Palm Oil Head Office
UPDATE public.detachments SET city = 'Taguig', area = 'Metro Manila'
 WHERE id = '7628d85a-a4e6-4dc8-b456-6ac6e714d94a';   -- Philips Philippines Inc.
UPDATE public.detachments SET city = 'Cebu'
 WHERE id = '727dbad0-e77c-47a7-9177-db0ed50d47ef';   -- Planet Sports Ayala Cebu
UPDATE public.detachments SET city = 'Makati', area = 'Metro Manila'
 WHERE id = '10eda978-eded-435a-bc82-a5f188d34627';   -- Planet Sports Ayala Mall Circuit
UPDATE public.detachments SET city = 'Subic'
 WHERE id = '78833a21-b0f8-41db-9756-91c790d0d17b';   -- Planet Sports Harbor Point Subic
UPDATE public.detachments SET city = 'Tacloban'
 WHERE id = '0bc4d3da-b085-4b26-a95f-93d9b3a70ace';   -- Planet Sports Metro Tacloban
UPDATE public.detachments SET city = 'Mandaluyong', area = 'Metro Manila'
 WHERE id = '6418b9dd-8c20-487c-a508-63c679603475';   -- Planet Sports Shangri-la
UPDATE public.detachments SET city = 'Pililia'
 WHERE id = '215b476c-aabc-406c-b70e-0fe544a2f24d';   -- Shell Pililia
UPDATE public.detachments SET city = 'Taguig', area = 'Metro Manila'
 WHERE id = 'e5b182ac-f921-4537-b501-1f3b453ee6b8';   -- Skechers Market Market Taguig
UPDATE public.detachments SET city = 'Makati', area = 'Metro Manila'
 WHERE id = 'bb0e085e-efb5-4c91-81b7-c3d80f3fb567';   -- Skechers One Ayala
UPDATE public.detachments SET city = 'Tacloban'
 WHERE id = 'f9d5ce90-a41e-40ec-a1d9-745457bd01ec';   -- Skechers Robinsons Place Abucay Tacloban
UPDATE public.detachments SET city = 'Muntinlupa', area = 'Metro Manila'
 WHERE id = 'e0f673df-ab22-465f-ae76-69cc05606ce1';   -- SLT - TRT
UPDATE public.detachments SET city = 'Quezon City', area = 'Metro Manila'
 WHERE id = 'abee25cd-339a-41fc-ae4f-f875b31befa5';   -- a private residence

-- D. Pampanga unification: collapse North/South into single city.
UPDATE public.detachments
   SET city = 'Pampanga'
 WHERE city IN ('Pampanga North', 'Pampanga South');

-- E. Hard delete Footlocker Province (FKs CASCADE on idof_entries +
--    demand_snapshots; 1 + 2 child rows go with it).
DELETE FROM public.detachments
 WHERE id = '1097f40a-a66a-4d09-b7b9-366dd025817d';
