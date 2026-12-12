# Staff-guide figures and PDFs

The in-app guides (Supervisors Portal → Guide, Post Inspections → Guide, Post
Proposals → Guide) are illustrated with screenshots in `public/guides/` and
have dated paper copies in `docs/guides/`. Everything here is produced from an
**invented "guide world" on a local Supabase stack**. Never capture a guide
figure, sample report or PDF from production: the first versions were, and put
real guards' and staff members' names into the repository (#1444).

## What makes what

| Output | Script | Data |
|---|---|---|
| `public/guides/supervisors-portal/*.png` (30) and `public/guides/post-inspections/*.png` (13) | `capture-guide-figures.mjs` (one module per section in `capture/`) | `seed-guide-world.mjs` (one module per section in `world/`) |
| `public/guides/supervisors-portal/post-setup-*.png` (4) | `capture-post-setup-figures.mjs` | `seed-post-setup-capture.mjs` (Northgate Plaza) |
| `public/guides/post-inspections/sample-*.pdf` (2) | `capture/inspections-admin.mjs` (the app's own export) | `world/inspections.mjs` |
| `docs/guides/<date>-*.pdf` (4) | `render-guide-pdfs.mjs` (prints the in-app guide) | the figures above |

`guide-world.mjs` holds every invented person, client, site and post, with
fixed ids. Names were screened against the real roster and contact lists
before they were added; phones use the unallocated `0900` range and e-mail
addresses end in `+synthetic` (the `lint:pii` conventions). Add people from
`SPARE_NAMES`, or screen a new name the same way first.

## Recapturing

On a local stack you may reset (a private copy, or the dedicated pipeline
stack — never the shared `e2e-ci` one while others use it):

```sh
set -a; . e2e/fixtures/test-env.sh; set +a     # point the URL/keys at your stack
node e2e/fixtures/seed-db.mjs                   # base e2e fixtures
node scripts/guides/seed-guide-world.mjs        # the guide world, dated to today (PHT)
node scripts/guides/seed-post-setup-capture.mjs
npm run build && npx next start -p 4000         # GUIDES_BASE_URL overrides the port
node scripts/guides/capture-guide-figures.mjs   # or: … capture-guide-figures.mjs dar roster
node scripts/guides/capture-post-setup-figures.mjs
GUIDES_DATE=2026-10-19 node scripts/guides/render-guide-pdfs.mjs post-inspections
GUIDES_DATE=2026-10-19 node scripts/guides/render-guide-pdfs.mjs post-proposals
GUIDES_DATE=2026-11-17 node scripts/guides/render-guide-pdfs.mjs portal-en portal-tl
```

`GUIDES_DATE` keeps each PDF's file name in step with the "Last updated" line
its guide renders; change both together when a guide's content changes.

The world is dated relative to the capture day, so re-seed on the day you
capture. `node scripts/guides/seed-guide-world.mjs --revert [section…]`
removes it again (a section revert leaves the base rows alone).

Some figures read the clock:

- Capture on the 12th–15th or the 27th–end of a month. The story's example
  days (the red 42% cell, the bunched round, the Manhour cells …) sit up to 11
  days before the capture day, and the app's pages show only the current
  payroll cut-off (1–15 or 16–end), so earlier in a cut-off they would be off
  the page. `seed-guide-world.mjs` and `capture-guide-figures.mjs` refuse any
  other day and say which days work (`--revert` runs on any day). The 11 is
  `STORY_LOOKBACK` in `guide-world.mjs`, computed from the offsets the world
  modules use. Only runs that include a **story** section are refused: seeding
  `dar`, `inspections` or `dmc`, or capturing `dar`, `dmc` or `inspections-admin`
  (`STORY_SEED_SECTIONS` / `STORY_CAPTURE_SECTIONS`; a unit test fails when a
  module reads the story offsets but is not listed). A run of only other
  sections (e.g. `capture-guide-figures.mjs nav`) works on any day, and a run
  with no section named includes the story.
- Capture between 06:00 and 18:00 Manila time. The portal's inspection
  figures show the guide supervisor's day-shift round ("Round N of 4 · closes
  in …"), and the inspections seed stops today's filings a few minutes before
  the time it runs.
- Start the app with `ARRIVAL_SOUNDOFF_ENABLED=true`, or `roster-onduty.png`
  is skipped (no "Arrivals due" pill).
- The audits SLA badge counts from the real time: capture audits soon after
  seeding them.

## Before committing

Look at every figure, then check every image and PDF for real people: OCR
them and compare the text with the real-data lists (the personal-data
clean-up's local tools; they stay outside the repository because they read
the real lists). `npm run lint:pii` must pass — the guide PDFs are entries in
its `DATA_FILE_ALLOWLIST`, whose reasons say what each file contains.
`npm run lint:guide-sites` must pass too: guide text, these scripts and the e2e
fixtures that restate guide examples may name only the invented sites above,
never a real client's (the denylist is in `scripts/lib/guide-sites-matchers.mjs`;
add a name there when one leaks, and use `real-site-ok: <why>` in a comment for
a genuine exception).
