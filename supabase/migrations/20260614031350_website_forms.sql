-- Marketing-site form submissions (eaglewatch.ph → site API routes, service-role inserts only).
-- RLS enabled with NO anon/authenticated policies: PostgREST denies everything except
-- service_role. Explicit GRANTs future-proof the app-side admin inbox (PR 6) per the
-- 2026-10-30 Supabase default change.

create table public.website_inquiries (
  id uuid primary key default gen_random_uuid(),
  created_at timestamptz not null default now(),
  company text not null,
  contact_person text not null,
  email text,
  phone text,
  num_guards int,
  site_details text,
  lang text not null default 'en' check (lang in ('en', 'fil')),
  status text not null default 'new',
  meta jsonb not null default '{}'::jsonb
);

create table public.website_applications (
  id uuid primary key default gen_random_uuid(),
  created_at timestamptz not null default now(),
  full_name text not null,
  mobile text not null,
  position text not null,
  license_no text,
  experience text,
  lang text not null default 'en' check (lang in ('en', 'fil')),
  status text not null default 'new',
  meta jsonb not null default '{}'::jsonb
);

alter table public.website_inquiries enable row level security;
alter table public.website_applications enable row level security;

-- duplicate-guard lookups (recent same-contact submissions)
create index website_inquiries_created_at_idx on public.website_inquiries (created_at desc);
create index website_applications_created_at_idx on public.website_applications (created_at desc);

grant select, update on public.website_inquiries to authenticated;
grant select, update on public.website_applications to authenticated;
grant all on public.website_inquiries to service_role;
grant all on public.website_applications to service_role;
-- deliberately NO anon grants
