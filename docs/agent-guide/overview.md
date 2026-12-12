# CLAUDE.md

Guidance for Claude Code and other agents working in this repo. **Read this
before making non-trivial changes** — many things you'd do "by default" are
wrong here. This file holds the cross-cutting rules and the map; the *why*,
the schema and the worked examples live in the `eaglewatch-*` skills — a
`→ skill` after a rule names the one to load before touching that area.

## What this is

`eaglewatch` is a Next.js 16 (App Router, Turbopack) + Supabase app for
Eagle Watch security operations. Three primary user surfaces:

1. **Guard portal** (`/dashboard/reports/guard/...`) — guards file sound-offs,
   UIRs, accessibility reports from a phone.
2. **SA portal** (`/dashboard/reports/securityassistant/...`) — Security
   Assistants review guard submissions for their assigned stores/detachments.
3. **Admin / Supervisor portal** (`/dashboard/admin/...`,
   `/dashboard/supervisors-portal/...`) — masterlists, deployment, payroll,
   manage users.

Locale: en-PH, Asia/Manila, PHP currency.

