alter table public.training_curricula
  add column if not exists show_to_all boolean not null default false;
comment on column public.training_curricula.show_to_all is
  'When true, this (non-default) curriculum is RENDERED in every guard''s portal as an optional track, without being auto-enrolled (so it does not appear as a completion obligation on the HR dashboard). The default curriculum is always shown regardless.';
