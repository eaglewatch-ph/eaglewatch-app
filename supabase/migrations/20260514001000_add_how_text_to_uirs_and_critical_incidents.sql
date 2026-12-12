-- Promote the 5 W's to 5W+H. The "How" line captures method / sequence
-- of events ("subject jumped the fence then walked toward the loading
-- dock") which previously got crammed into either What or Actions Taken.
-- Nullable to preserve existing rows; required is enforced at the form
-- level for new submissions.

alter table public.guard_uirs
  add column if not exists how_text text;

alter table public.sa_critical_incidents
  add column if not exists how_text text;

comment on column public.guard_uirs.how_text is 'How the incident unfolded — the H in 5W+H. Required at form-submission time only.';
comment on column public.sa_critical_incidents.how_text is 'How the incident unfolded — the H in 5W+H. Required at form-submission time only.';
