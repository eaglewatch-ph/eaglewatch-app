-- Add non_conforming_tags to the supabase_realtime publication so the
-- admin Non-Conforming pill + sidebar badge can update via realtime instead
-- of polling (Sprint 10 PR8d). Admin-only surface; RLS already restricts
-- reads to admins, and realtime delivery uses the same JWT as server reads.
alter publication supabase_realtime add table public.non_conforming_tags;
