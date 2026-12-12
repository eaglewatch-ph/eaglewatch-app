-- UIR -> McDo auto-send: type mapping seed (plan Task 3, spec §11 "Mapping seed (our -> McDo)", owner decisions D7 / D10).
--
-- One row per (our_colour, our_type) in INCIDENT_TYPES_BY_CATEGORY (types/reports.ts), 87 rows.
--   * mcdo_type = McDo's TYPE choice, byte-for-byte as the live form lists it (trailing spaces, "Ellaborate"-style typos and
--     double spaces are McDo's; scripts/mcdo-form/verify-seed.mjs checks every string against the real definition). The McDo colour is
--     not stored: it is whichever TYPE question holds the string.
--   * mcdo_type null = HELD (D10): no clear McDo match; the AI suggests and an SA / admin confirms in the held list.
--     Held: the types spec §11 lists as held. The nine blue types §11 does not list are MAPPED (owner 2026-11-12): seven to the
--     same-name McDo choice, Car Napping -> Carnapping, Possession of Deadly Weapon -> Illegal Possession of Deadly Weapons.
--   * ongoing = ongoing-equipment types, where the 7-day repeat chains apply (D8). Equipment stays Red / Orange as McDo's lists have it
--     (D7: Defective Equipment / Security Hardware -> Breakdown of Major Equipment; Lock and Keys -> Lost/damaged Lock and Keys *).
--
-- The six Orange choices McDo ends with a NON-BREAKING space (U+00A0), not a plain one: written as E'...\u00a0' below so the
-- byte is visible and survives editors. verify-seed.mjs catches a plain-space version as a whitespace-only mismatch.
--
-- Idempotent: re-running leaves existing rows (and any admin edits to them) alone. Nothing here sends anything and no McDo form
-- id or URL appears in this file.
--
-- After seeding, unlocked send rows are swept once so existing UIRs get their chain groups (the trigger only sets chain_group
-- when an active ongoing mapping row exists).

insert into public.mcdo_type_mappings (our_colour, our_type, mcdo_type, ongoing) values
  ('blue', 'Robbery', 'Robbery', false),
  ('blue', 'Bomb Threat', 'Bomb Threat', false),
  ('blue', 'Car Napping', 'Carnapping', false),
  ('blue', 'Possession of Deadly Weapon', 'Illegal Possession of Deadly Weapons', false),
  ('blue', 'Threat', 'Threat / Threatening Behavior', false),
  ('blue', 'Shooting Incident', 'Shooting Incident', false),
  ('blue', 'Abduction', 'Abduction', false),
  ('blue', 'Stampede', 'Stampede', false),
  ('blue', 'Military Takeover', 'Military Takeover', false),
  ('blue', 'Bomb Explosion', 'Bomb Explosion', false),
  ('blue', 'Fire (Major)', 'Fire', false),
  ('blue', 'Earthquake', 'Earthquake', false),
  ('blue', 'Major Rallies / Demonstration / Strikes', 'Major Rallies /Demonstrations or Strikes', false),
  ('blue', 'Typhoon Signal No. 2-4', 'Typhoon Signal no. 2 -4 or Heavy rain causing floods Major Leaks/Flooding, etc.', false),
  ('blue', 'Heavy Rain Causing Flood', 'Typhoon Signal no. 2 -4 or Heavy rain causing floods Major Leaks/Flooding, etc.', false),
  ('blue', 'Major Leaks / Flooding', 'Typhoon Signal no. 2 -4 or Heavy rain causing floods Major Leaks/Flooding, etc.', false),
  ('blue', 'Deliberate Lost / Damaged Lock & Keys', 'Deliberate lost/damaged lock & keys*', false),
  ('red', 'Alarm / Electronic System', 'Defective Alarm Equipment', true),
  ('red', 'CCTV', 'Defective CCTV System', true),
  ('red', 'Lock and Keys', 'Lost/damaged Lock and Keys *', true),
  ('red', 'Defective Equipment / Security Hardware', 'Breakdown of Major Equipment', true),
  ('red', 'Fire Extinguisher', null, true),
  ('red', 'Fake Bill Detector', 'Defective Fake Bills Detector', true),
  ('red', 'Traffic / Drive Thru Parking', null, false),
  ('red', 'Slip and Falls', null, false),
  ('red', 'Burns', null, false),
  ('red', 'Fire', null, false),
  ('red', 'Other Accident', null, false),
  ('red', 'Rider Accident', null, false),
  ('red', 'Vehicular Accident', 'Vehicular Accidents', false),
  ('red', 'Managers Theft', null, false),
  ('red', 'Employees Theft', 'Employees Theft', false),
  ('red', 'Salisi Complain', 'Salisi Complain', false),
  ('red', 'Bukas Kotse', 'Bukas Kotse', false),
  ('red', 'Drugs & Alcohol', 'Drugs and Alcohol', false),
  ('red', 'Harassment', 'Difficult or Harassing Behavior / Challenging to Fight', false),
  ('red', 'Challenging to Fight', 'Difficult or Harassing Behavior / Challenging to Fight', false),
  ('red', 'Physical Injuries', null, false),
  ('red', 'Pilferage', 'Pilferage', false),
  ('red', 'Salisi Incident', 'Salisi Incident', false),
  ('red', 'Sexual Harassment Cases', 'Sexual Harassment cases / complaints', false),
  ('red', 'Breakdown of Major Equipment', 'Breakdown of Major Equipment', true),
  ('red', 'Brownout with Genset Power', null, false),
  ('red', 'Small Rallies / Demonstrations / Strikes', 'Small Rallies / Demonstrations / Strikes', false),
  ('red', 'Tropical Depression & Typhoon Signal No. 1', 'Tropical Depression and Typhoon Signal no. 1', false),
  ('red', 'Lost / Damaged Lock & Keys', 'Lost/damaged Lock and Keys *', true),
  ('orange', 'Cash Short', 'Cash Short (above php 100)', false),
  ('orange', 'Cash Over', 'Cash Over', false),
  ('orange', 'Cash Control Violation', 'Cash control violation (describe the violation)', false),
  ('orange', 'Loitering / Overstaying', E'Loitering / Overstaying\u00a0', false),
  ('orange', 'Uniform Violation', E'Uniform Violation\u00a0', false),
  ('orange', 'Bag Inspection Violation', E'Bag Inspection Violation\u00a0', false),
  ('orange', 'Fake Bill Procedure Violation', E'Fake Bill Detector\u00a0', false),
  ('orange', 'No Issuance of Transfer Ticket', E'No Issuance of Transfer Ticket\u00a0', false),
  ('orange', 'Backdoor Policy Violation', E'Backdoor Policy Violation\u00a0', false),
  ('orange', 'Violation MC Keys', 'Violation MIC Keys (keys are given to crew/guard)', false),
  ('orange', 'Violation Midnight Sales', 'Violation Midnight Sales', false),
  ('orange', 'Lost and Found', 'Lost and Found', false),
  ('orange', 'Cooler Freezer Violation', 'Cooler Freezer Violation (unlocked freezer)', false),
  ('orange', 'Stockroom Violation', 'Stockroom Violation (unlocked storage)', false),
  ('orange', 'None Issuance of Receipt', 'None Issuance of Receipt (confirm report prior sending)', false),
  ('orange', 'Unlocked Storage Areas', 'Unlocked Storage Areas (unlocked storage)', false),
  ('orange', 'Lightings', 'Lighting (defective)', true),
  ('orange', 'Budol-Budol', '*Budol Budol (confirmed or not)', false),
  ('orange', 'Entrapment Operations', '*Entrapment Operations (Law enforcement ops) (confirmed or not)', false),
  ('orange', 'Security Policy Violations', null, false),
  ('orange', 'Breakdown of Minor Equipment', 'Break Down of Minor Equipment', true),
  ('green', 'Eating on Duty', 'Eating on Duty (Confirm report, Why?)', false),
  ('green', 'Past UTD', 'Past UTD (Large Quantities)', false),
  ('green', '8McDo Waste', '8McDo Waste (Large Quantities)', false),
  ('green', 'Temporary Store Close', 'Temporary Store Close (why?)', false),
  ('green', 'Unlogged / Unrecorded Waste', 'Unlogged / Unrecorded Waste (Ellaborate why)', false),
  ('green', 'Waste', 'Waste (Large Quantities)', false),
  ('green', 'Bank Pickup Incident', 'Bank Pickup Incident (firearms inside, missing coins)', false),
  ('green', 'Employee Meal Violation', 'Employee Meal Violation (No Meal Ticket)', false),
  ('green', 'Late Store Opening', 'Late Store Opening (why?)', false),
  ('green', 'Food Service Customer Complaint', 'Store Service Complaints (Speed of Service, Cleanliness, Attitude of Crew)', false),
  ('green', 'Tardiness', 'Tardiness (Why? Number of offense)', false),
  ('green', 'Using Cellphone while on Duty', 'Using Cell phone while on Duty (Time)', false),
  ('green', 'Havi Delivery', 'Havi Delivery (Report should be after)', false),
  ('green', 'LFO / Party Food', 'LFO/ Party Food (Ellaborate why)', false),
  ('green', 'Dial 8 Case', 'McDo Delivery /3PO Case (Ellaborate why)', false),
  ('green', 'Drive Thru Procedures', 'Drive Thru Procedures (Ellaborate why)', false),
  ('green', 'Garbage Collection Disposal', 'Garbage Collection Disposal (Ellaborate why)', false),
  ('green', 'Customer Complaints', 'Store Service Complaints (Speed of Service, Cleanliness, Attitude of Crew)', false),
  ('green', 'Operational Policy Violation', null, false),
  ('green', 'Other Information', '*Other Information (Security & Safety Concern only)', false)
on conflict (our_colour, our_type) do nothing;

select public.invalidate_mcdo_sends(null, null, null, 'mapping seed');
