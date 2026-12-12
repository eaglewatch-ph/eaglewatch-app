-- Proof for the UIR -> McDo type mapping seed (plan Task 3, spec §11): the held list (mcdo_type null), the ongoing list, the row
-- count (one per type in INCIDENT_TYPES_BY_CATEGORY), uniqueness and idempotence. The McDo strings themselves are checked byte-exact
-- against the real form definition by scripts/mcdo-form/verify-seed.mjs (local; the definition is not in the repo).
-- Runs as the privileged connection against the migrated database; everything rolls back. Run by `supabase test db`.
begin;
create extension if not exists pgtap with schema extensions;
select plan(16);

select is((select count(*) from public.mcdo_type_mappings), 87::bigint, 'one seed row per type we have (17 blue + 29 red + 21 orange + 20 green)');
select is((select string_agg(our_colour || ':' || n, ',' order by our_colour) from (select our_colour, count(*) n from public.mcdo_type_mappings group by 1) c),
          'blue:17,green:20,orange:21,red:29', 'row counts per colour');
select is((select count(distinct (our_colour, our_type)) from public.mcdo_type_mappings), 87::bigint, 'each (our_colour, our_type) appears once');
select is((select count(*) from public.mcdo_type_mappings where active), 87::bigint, 'every seed row is active');

select is(
  (select array_agg(our_colour || '/' || our_type order by our_colour, our_type) from public.mcdo_type_mappings where mcdo_type is null),
  array[
    'green/Operational Policy Violation',
    'orange/Security Policy Violations',
    'red/Brownout with Genset Power', 'red/Burns', 'red/Fire', 'red/Fire Extinguisher', 'red/Managers Theft', 'red/Other Accident',
    'red/Physical Injuries', 'red/Rider Accident', 'red/Slip and Falls', 'red/Traffic / Drive Thru Parking'
  ],
  'held types (mcdo_type null): exactly the spec list');
select is((select count(*) from public.mcdo_type_mappings where mcdo_type is not null), 75::bigint, '75 types are mapped (incl. the nine blue types the owner mapped 2026-11-12)');
select is((select count(*) from public.mcdo_type_mappings where mcdo_type is not null and btrim(mcdo_type, ' ' || chr(160)) = ''), 0::bigint, 'no blank McDo type');

select is(
  (select array_agg(our_colour || '/' || our_type order by our_colour, our_type) from public.mcdo_type_mappings where ongoing),
  array[
    'orange/Breakdown of Minor Equipment', 'orange/Lightings', 'red/Alarm / Electronic System', 'red/Breakdown of Major Equipment', 'red/CCTV',
    'red/Defective Equipment / Security Hardware', 'red/Fake Bill Detector', 'red/Fire Extinguisher', 'red/Lock and Keys',
    'red/Lost / Damaged Lock & Keys'
  ],
  'ongoing types: the ten equipment types');

select is(
  (select array_agg(our_type || ' -> ' || mcdo_type order by our_type) from public.mcdo_type_mappings
    where our_colour = 'red' and our_type in ('Defective Equipment / Security Hardware', 'Lock and Keys', 'Lost / Damaged Lock & Keys')),
  array['Defective Equipment / Security Hardware -> Breakdown of Major Equipment', 'Lock and Keys -> Lost/damaged Lock and Keys *', 'Lost / Damaged Lock & Keys -> Lost/damaged Lock and Keys *'],
  'D7: equipment and lock-and-keys types map to McDo''s Red choices');
select is((select mcdo_type from public.mcdo_type_mappings where our_colour = 'blue' and our_type = 'Car Napping'), 'Carnapping', 'blue Car Napping maps to Carnapping (owner 2026-11-12)');
select is((select mcdo_type from public.mcdo_type_mappings where our_colour = 'blue' and our_type = 'Possession of Deadly Weapon'), 'Illegal Possession of Deadly Weapons', 'blue Possession of Deadly Weapon maps to Illegal Possession of Deadly Weapons');
select is((select mcdo_type from public.mcdo_type_mappings where our_colour = 'blue' and our_type = 'Deliberate Lost / Damaged Lock & Keys'),
          'Deliberate lost/damaged lock & keys*', 'blue deliberate lost/damaged lock & keys maps to the blue choice');
select is((select count(*) from public.mcdo_type_mappings where mcdo_type like '%' || chr(160)), 6::bigint,
          'the six Orange choices McDo ends with a non-breaking space keep it');
select is((select count(*) from public.mcdo_type_mappings where mcdo_type ~* 'https?:|forms\.|office\.com|microsoft'), 0::bigint, 'no McDo form URL or id in the seed');

-- Re-running the seed insert keeps existing rows and any admin edit.
update public.mcdo_type_mappings set mcdo_type = 'Robbery (edited)', active = false where our_colour = 'blue' and our_type = 'Robbery';
insert into public.mcdo_type_mappings (our_colour, our_type, mcdo_type, ongoing) values ('blue', 'Robbery', 'Robbery', false) on conflict (our_colour, our_type) do nothing;
select is((select mcdo_type || '/' || active from public.mcdo_type_mappings where our_colour = 'blue' and our_type = 'Robbery'), 'Robbery (edited)/false', 're-seeding does not overwrite an edited row');
select is((select count(*) from public.mcdo_type_mappings), 87::bigint, 're-seeding adds no rows');

select * from finish();
rollback;
