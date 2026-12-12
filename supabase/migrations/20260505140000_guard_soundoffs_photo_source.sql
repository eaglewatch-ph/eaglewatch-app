-- Track how the guard provided their on-duty photo. The form opens the
-- camera by default (capture="environment"), but some Android Chrome builds
-- silently no-op that click when camera permission is denied. The form now
-- offers a fallback "choose photo" button that uses the standard system
-- file picker. Photos selected via the fallback could be gallery photos
-- rather than live captures, so reviewers should be able to tell which
-- path produced a given photo.

ALTER TABLE public.guard_soundoffs
  ADD COLUMN IF NOT EXISTS photo_source text
  CHECK (photo_source IS NULL OR photo_source IN ('camera', 'picker'));

COMMENT ON COLUMN public.guard_soundoffs.photo_source IS
  'How the guard provided the photo: ''camera'' (real-time camera capture via input capture attribute) or ''picker'' (selected via fallback file chooser, which may be a gallery photo rather than a live capture). Null for legacy rows submitted before the column existed.';
