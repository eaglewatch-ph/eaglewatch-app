-- Optional photo attachment URL for 3rd-day call-in updates (per user feedback
-- 2026-05-26: supervisors want to attach a photo of the chat thread / call log
-- when filing a 3rd-day update from the RBTD review modal).
alter table public.leave_3rd_day_status
  add column if not exists attachment_url text;

comment on column public.leave_3rd_day_status.attachment_url is
  'Optional URL to a photo/document attached to the 3rd-day update (chat thread, call log screenshot, etc). Set by ThirdDayUpdateModal''s inline-add form via uploadPhotoDirect to the guard-movements bucket.';
