# Design system (EWDS)

Read this for any page or UI change. EWDS is the app's shared look: tokens from `app/globals.css` (light mode only; dark mode is
out of scope) plus a few shared pieces in `components/ui/`. New or changed UI uses them; `npm run lint:ewds` stops the old drift
from growing. Existing pages move onto the pieces one area at a time, so an old page that does not use them yet is not a model.

## Rules that never change

- Main action = Button `default` (navy). Blue is for links (`text-link`) and info, never a main-action fill (`bg-blue-600`).
- One focus ring everywhere (the navy 3-px ring in `globals.css`); do not add `ring-blue-500` focus styles.
- Text is never below 12 px (`text-xs`). No `text-[10px]`.
- Colours are tokens: `border`, `bg-card`, `bg-muted`, `text-foreground`, `text-muted-foreground`, `bg-success-bg` / `text-success-fg`
  and the `warning`, `danger`, `info` pairs. Never `gray-*`, `slate-*`, `zinc-*`, `neutral-*`, `stone-*`.
- Plain English, sentence case, no emoji. Icons are Lucide, `aria-hidden="true"`.
- Touch targets are 44 px on phones through `TAP_*` / `TAP_ICON_*` / `TAP_SELECT_*` (`lib/ui/tap-target.ts`), 8 px (`gap-2`) between
  neighbouring targets; Input is `text-base md:text-sm`.
- No truncation (`truncate`, `line-clamp-*`): long names wrap (`break-words`, `min-w-0`). Nothing hides a column on a phone.

## The pieces (all in `components/ui/`)

| Piece | Use it for | Notes |
|---|---|---|
| `StatusChip` | any status word ("Approved", "Overdue 3") | `tone` = `success`, `warning`, `danger`, `info`, `neutral`. Danger and warning always carry an icon, so a status never rests on colour alone. `icon="attention"` on warning for "Needs review" / "Due soon". A chip is a span, not a button. |
| `Panel` | every bordered block container | White card, 1 px border, no shadow, no coloured edge. Optional `title` (an `h2`) and `actions`. |
| `PageHeading` | the top of a page | The page's one `h1`, optional caption, ONE main `action` plus optional `secondary` ones. On phones the actions stack full width, main first; from `md` the main action is last, on the right. Not `components/dashboard/PageHeader.tsx`. |
| `EmptyState` | an empty list | `kind="nothing-yet"` (the page's own sentence, optional action) or `kind="no-match"` (always offers "Clear filters"). A failed load is NOT an empty state: use `LoadFailedAlert`. |
| `LoadFailedAlert` | a list or panel whose read failed | `what="the document list"` gives "Couldn't load the document list. Check your connection and try again." with a Retry button (re-reads the page; `onRetry` overrides). A destructive `Alert` with `role="alert"`. Never show "0 results" for a failed read. |
| `ListCard` | one row of a list on a phone | Face: name, optional code, at most two chips, one fact line, one main action, the "Action ···" menu. A visible "Details" button opens every other column. The card itself is not clickable. |
| `SegmentedToggle` | two to four ways of showing one list, or one setting with few values | `role="group"` with a `label`, `aria-pressed`, the chosen one navy. Not for different content (tabs) or for narrowing rows. |
| `LayoutSwitch` | "Phone layout" / "Laptop layout" on a page whose lists follow the person's choice | Value from `usePageLayout(initialLayout)`; the server page passes `getRequestLayout()` (`lib/ui/request-layout.ts`). |

Status words (tone, wording): success "Approved", "Active", "Done"; warning "Pending", "Due soon", "Needs review"; danger
"Rejected", "Overdue", "Failed"; info "New", "In progress"; neutral "Archived", "Draft". Put the number after the word ("Overdue 3").

### ResponsiveTable list view

`ResponsiveTable` keeps its table on desktop and, by default, today's `MobileCard` on phones. Pass `cardVariant="list"` to render
`ListCard` instead, and tag the columns with `card`. The face is built from the columns tagged `name`, `code`, `fact`,
`mainAction`, `menu` (`actions` is the same slot) and `chip`. The first column per slot wins; for `chip` the first two win.
Every other column is sorted by these rules:

- **Details** (with its `cardLabel`, else its string `label`, else its column `id`; an empty value shows an em dash): every
  table column with no face slot (the default `field`, `hidden`, and the legacy `footer`, `secondary`, `avatar`, `primary`), and
  any column that loses its face slot to an earlier one (a second `name`, a third `chip`, a second `menu`). A JSX header
  (a sort button) with no `cardLabel` stays here, labelled by its `id`: set `cardLabel` for a readable label.
- **Left out of Details**: a column with `cardLabel: ''`, or with no `cardLabel` and a blank string `label` (a row checkbox,
  select-all, an action column with a blank header). This also applies to such a column that lost its face slot. A column that
  wins a face slot still shows on the face, so give a control column a face slot if it must work on phones, and tag a
  blank-header action column `menu` / `mainAction` (or give it a `cardLabel`).
- **Card-only** (`tableHidden`) columns show in list mode only when tagged with a face slot. A card-only column with any other
  tag (`field`, `hidden`, a legacy slot), labelled or not, is left out.

The Details button is hidden when nothing is left for it. `onRowClick` is not wired to the card: put navigation on the name
link. Links you put inside Details need a `TAP_*` hit area.

### ConfirmActionDialog

`confirmVariant="destructive"` makes the confirm button red (delete, archive, revoke). Omitted = the navy default.

## Layout rules

- Below the page's breakpoint (usually `md`) a list is `ListCard`s; from there up it is a table that keeps every column and wraps.
  A view the person picked (cards or table) is kept (`useTableView`). Exception, a page with `LayoutSwitch`: its lists follow the
  person's choice, never the breakpoint, and only ONE layout is rendered; everything above the lists still follows the screen width.
- A page has one `h1` and at most one navy action, both in `PageHeading`.
- Phone gutter 16 px, sections 24 px apart on phones and 32 px on desktop, no fixed heights on text.
- List pages: keep every column and wrap; one main action plus "Action ···"; phone = compact card + "Details".
- When a table must scroll sideways, the row's action columns (main action + "Action ···") stay pinned right: `pinEnd` on the column (owner 2026-12-05).
- A viewer with no allowed actions sees no main action and no menu, only "Details".
- A panel for one item opens from the bottom on a phone and beside the item on a laptop, always with a Close button and 44 px targets (owner 2026-12-30).
- Filter tiles (first use: Sound-off): number tiles that filter are buttons with `aria-pressed`, tinted by meaning only when the number
  is not zero, the chosen one with a dark outline; a line says "Showing 9 of 17 stores" with "Show all". The number and the list come
  from one function (owner 2026-12-30).
- "Needs action" is orange (`bg-todo-bg text-todo-fg`), apart from amber "partial" (owner 2026-12-30).
- A page listing many places may give each one that needs something its own navy button ("Call"). Its group bars are grey with dark
  text, and counts are in words ("1 of 1 on duty") (owner 2026-12-30).

## Not in EWDS yet (ask the owner before restyling)

The phone app shell, menus and comboboxes, sheets other than that one-item panel, charts, print letterhead. `FilterChip` is planned; the
old `StatusPill`, `EmployeeStatusPill`, `MobileCard` and `EmptyStateHero` stay until a page batch replaces them.

## `lint:ewds`: no growth

`npm run lint:ewds` counts, per file, text below 12 px (E1), raw grey palette classes (E2, including `border-l-gray-300` and `ring-offset-slate-200`), `bg-blue-600` (E3) and hand-made status
pills, meaning one class string with `rounded-full` plus a tinted `bg-<hue>-50|100` and `text-<same hue>-700|800` (E4). It fails when
a file's count goes up or a new file has any; a file whose count went down also fails until you lower the baseline. The baseline is
`scripts/ewds-drift-baseline.json`.

- Replace the drift with the piece or token (E1 `text-xs`; E2 `border` / `bg-muted` / `text-muted-foreground` / `text-foreground`;
  E3 Button `default`; E4 `StatusChip`).
- A real exception (a print sheet, a third-party colour): `// ewds-ok: <reason>` on the line or alone on the line above. A marker
  without a reason does nothing.
- You removed drift: `node scripts/check-ewds-drift.mjs --write-baseline` in the same PR (it refuses to raise a count). A moved or
  renamed file counts as new, and `--write-baseline` refuses it (a new path is growth from 0): in the PR that moves it, rename its
  entry in `scripts/ewds-drift-baseline.json` to the new path by hand, keeping the same count, then run `npm run lint:ewds`.
