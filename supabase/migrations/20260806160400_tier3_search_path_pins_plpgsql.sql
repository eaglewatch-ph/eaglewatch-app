-- Tier 3 item 15d: pin search_path on the 4 plpgsql functions flagged by
-- function_search_path_mutable. The other 9 flagged functions are LANGUAGE
-- sql and deliberately left unpinned: setting proconfig on a SQL function
-- disables planner inlining (a perf regression on hot paths like
-- dtr_row_is_extension / f_unaccent) and none of the 13 are SECURITY DEFINER,
-- so the security exposure is minimal.

ALTER FUNCTION public._employees_sync_full_name() SET search_path = 'public';
ALTER FUNCTION public.augmentation_default_end_date() SET search_path = 'public';
ALTER FUNCTION public.bulk_apply_guard_movement(uuid[], text, date, text, uuid, date) SET search_path = 'public';
ALTER FUNCTION public.bulk_undo_guard_movement(uuid[], uuid[]) SET search_path = 'public';
