-- supabase/migrations/20260520120000_employees_group_a_memos.sql
--
-- Group A of the 11-item Memorandums expansion (carried from 2026-05-14).
-- Three single-value text columns on `employees`:
--
--   language  — spoken languages (free-form, often comma-separated)
--   skills    — notable skills / certifications (free-form)
--   health    — health notes / conditions HR should be aware of
--
-- All nullable; legacy rows continue to work. Groups B/C (Work Experience,
-- Discipline Info, Uniform Releases, Background Investigation, Appraisals,
-- AWOL Notices, User Settings) remain a separate workstream.

ALTER TABLE employees
  ADD COLUMN IF NOT EXISTS language text,
  ADD COLUMN IF NOT EXISTS skills   text,
  ADD COLUMN IF NOT EXISTS health   text;
