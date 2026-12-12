## Working with this user

The collaboration rules (complete features, generous out-of-scope
suggestions, brainstorm across sections, close reviewer-flagged gaps by
matching existing patterns) are **global** — see `~/.claude/CLAUDE.md`.
Eaglewatch note: the app is highly interconnected (deployment ↔ profile ↔
detachment ↔ DTR ↔ manhour ↔ payroll) — designs that ignore those edges
leave value on the table. Pattern examples for gap-closing: `PhotoLightbox`,
`CoguardsModal`.

## Conventions

- **TypeScript strict**; `any` allowed only at the Supabase client boundary
  (generated `Database` type is stale — hence `(supabase as any)`).
- **Server Components by default**; `'use client'` only when interactivity
  demands it. **Server Actions for writes**, returning `{ ok, data } | { error }`.
- **Naming**: routes kebab-case; DB columns snake_case; TS camelCase; types
  and components PascalCase.
- **Don't add tests "for completeness"** — but pure helpers in `lib/` are
  good candidates when you're touching them.
- **No backwards-compat shims.** Just change the code.
- **Hooks lint** (`npm run lint:hooks`, `checks.yml`) is the only ESLint
  in the repo — the build never runs it. Pre-existing exhaustive-deps
  violations sit in `eslint-suppressions.json`: never hand-edit it, never
  add to it (fix the deps, or opt out in place with an
  `// eslint-disable-next-line react-hooks/exhaustive-deps -- <why>`), and when you fix one, prune it with
  `npx eslint app components hooks lib --prune-suppressions` (the lint fails
  until you do).
- **New or changed UI uses the EWDS pieces and tokens** → `docs/agent-guide/design-system.md`; `lint:ewds` blocks growth.
- **Worktrees are named by WHAT the work is** — `.worktrees/<slug>`, short
  kebab-case (`arrival-soundoff`), never `pr4-…`; one slug per feature across
  its PRs, confirmed with the user at the end of every brainstorm and
  registered for the Command Centre. → skill `eaglewatch-pr-ci`.

## HTML deliverables

Eaglewatch HTML outputs (brainstorms `-brainstorm.html` / `-design-review.html`,
ship reports `-ship-report.html` / `-deliverable.html` / `-mockup.html` /
`-audit-review.html`) are NOT committed to this tree: it is published, and
`docs/` is an allowlist enforced by `npm run lint:pii`. They live in the
private archive or `~/claude-notes`. Filename `YYYY-MM-DD-<slug>-<kind>.html`;
always self-contained (inline CSS, no CDN/external JS); never scattered at the
project root. Other projects (DrMed etc.) keep theirs in their own repos.

## Things that are intentionally not standard

- `experimental.serverActions.bodySizeLimit: '10mb'` — phone photos exceed
  Vercel's 1MB default; `lib/compress-image.ts` iterates until under 3.5MB
  (margin below Vercel's 4.5MB hard cap).
- exceljs's helpers (unzipper, uuid, archiver, glob) are pinned by `package.json` overrides for security advisories and `serverExternalPackages: ['exceljs']`; its streaming `WorkbookWriter` is broken under them (archiver 7) and the streaming `WorkbookReader` is untested — use only `xlsx.writeBuffer` / `xlsx.load`, or replace/patch exceljs before adopting streaming.

## Domain skills

Deep per-area knowledge lives in the `eaglewatch-*` skills (auto-surfaced
each session — that list is the source of truth; no hand-written index
here). Consult the relevant skill before non-trivial work in its area. The
three "manhour" surfaces are distinct: deviation math = `manhour-audit`; the
admin section + Crosscheck + supervisor Audits = `manhour-crosscheck`;
ingestion (scans → violations → IAS) = `biometrics-ias`. All three now live
under `/dashboard/admin/manhour/*` (308 redirects from `/deployment`).

Three skills are **process**, not domain, and carry the traps this file only
names: `eaglewatch-db-changes` (migrations, RPCs, RLS, grants, prod repairs),
`eaglewatch-pr-ci` (PRs, CI results, worktrees, merging) and
`eaglewatch-static-guards` (`scripts/check-*.mjs`, the `lint:*` scripts,
trusting a green run).

