-- 20260521000400_seed_allowance_tiers_v1.sql
-- Seeds v1 from Excel "PROPOSED ADJUSTMENT" sheet. effective_from picks
-- a date well before any in-app data so historical reads resolve to v1.

INSERT INTO public.allowance_tiers (version, effective_from, effective_to, threshold, amount, per_guard_addl) VALUES
  (1, '2024-01-01', NULL, 4,   600,    100),
  (1, '2024-01-01', NULL, 7,   1000,   100),
  (1, '2024-01-01', NULL, 11,  2000,   100),
  (1, '2024-01-01', NULL, 21,  3000,   100),
  (1, '2024-01-01', NULL, 31,  4000,   100),
  (1, '2024-01-01', NULL, 41,  5000,   100),
  (1, '2024-01-01', NULL, 51,  6000,   100),
  (1, '2024-01-01', NULL, 61,  7000,   100),
  (1, '2024-01-01', NULL, 71,  8000,   100),
  (1, '2024-01-01', NULL, 81,  9000,   100),
  (1, '2024-01-01', NULL, 91,  10000,  100),
  (1, '2024-01-01', NULL, 101, 11000,  100),
  (1, '2024-01-01', NULL, 111, 12000,  100),
  (1, '2024-01-01', NULL, 121, 13000,  100),
  (1, '2024-01-01', NULL, 131, 14000,  100),
  (1, '2024-01-01', NULL, 141, 15000,  100),
  (1, '2024-01-01', NULL, 151, 16000,  100);
