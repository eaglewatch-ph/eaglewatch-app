// lib/ui/tap-target.ts
//
// 44px touch targets — the shared constants for every surface a thumb reaches.
//
// The rule is one sentence: **a control must be 44px while its page is in the
// phone layout, and it may go compact again at the width THAT page's layout
// stops being the phone layout.** Everything below is that sentence expressed
// as constants, one per breakpoint, so the choice is made at the call site and
// stays greppable.
//
// Why per-breakpoint constants rather than one blessed `md`: a control that
// grows at a different width than the layout it sits in is exactly how a 30px
// close button ends up floating in a full-height drawer, or how a 44px pill
// blows out a table row that went compact 128px ago. The shell switches at
// `md` (drawer → static sidebar). The GADC exam summary switches at `lg` (card
// list → grid). `_shared/UnmatchedSoundoffsNotice` switches at `sm` (cards →
// table). None of those is more correct than the others — each matches its own
// layout, which is the whole point.
//
// And the most common case in the guard / SA portals turns out to be a FOURTH
// answer: the page never switches at all. A single-column phone-first form
// (file a sound-off, file a UIR, file an inspection, a critical-incident
// detail) is the same layout at 360px and at 1920px, so there is no compact
// desktop variant to revert to and `TAP_ALWAYS` is the honest constant — a
// 44px submit button is a perfectly normal desktop button anyway. Reaching for
// `TAP` on one of those pages would add an `md:min-h-0` that reverts to
// *nothing in particular*.
//
//   TAP_ALWAYS / TAP_ICON_ALWAYS  — page has NO layout switch (start here)
//   TAP_SM     / TAP_ICON_SM      — page switches at `sm`
//   TAP_MD     / TAP_ICON_MD      — page switches at `md`  (= TAP / TAP_ICON)
//   TAP_LG     / TAP_ICON_LG      — page switches at `lg`
//
// …plus a parallel `TAP_SELECT_*` family, because a native `<select>` does not
// obey the same CSS as everything else. See "Form fields" below — using
// `TAP_ALWAYS` on a `<select>` compiles, passes review, passes a Chromium
// screenshot, and still ships a 23px control to every iPhone.
//
// Pick by reading the page, not by copying the neighbour: find the class that
// actually swaps the layout (a `hidden md:table` paired with a `md:hidden`
// card list, a `sm:hidden` / `sm:block` pair, a `useTableView` hook) and use
// the matching constant. If you can't find one, the page doesn't have one —
// use `TAP_ALWAYS`.
//
// SHARED COMPONENTS are the one place that advice runs out, because there is no
// single page to read. `SearchableSelect` has 17 call sites; `DetachmentPicker`
// has 40. They render in a phone-first guard form AND in a dense admin filter
// bar, and those two want different answers. The rule for them is:
//
//   a shared picker/field component defaults to the `_MD` variant.
//
// `md` is the width at which every one of these components stops being reached
// by a thumb — it is the app shell's own switch (drawer → static sidebar), so
// below it the viewport is a phone in every surface that renders them. Below
// `md` the control is 44px; from `md` up it returns to exactly the compact size
// it has today, so no admin bar, dialog or filter row changes at all on the
// desktop widths those surfaces are actually used at. Reverting at `md` is
// slightly conservative for a no-switch portal form (`TAP_ALWAYS` would be the
// per-page answer there), but 40px on a desktop mouse pointer costs nothing,
// whereas a 4px-taller row in a 12-column admin grid is a visible regression.
// A call site that knows better can still override — see `SearchableSelect`'s
// `buttonClassName`.
//
// Two escape hatches these constants deliberately do NOT cover:
//   - A control in a dense row that must not grow the row. Use the negative-
//     margin hit-slop idiom instead (`components/doc201/GuardDocGrid.tsx`,
//     `components/quick-file/Doc201FilingCallout.tsx`) — and note it only
//     works when nothing follows the control in normal flow, or the pullback
//     drags the next sibling up over it. The non-displacing variant is the
//     `before:`-pseudo hit area in `GuardDocGrid.tsx`'s `Doc201Chip`.
//   - A control that is `md:hidden` anyway. The `md:` half is inert there;
//     the constants are still used so the 44px intent stays greppable.
//
// `touch-manipulation` rides along on all of them: it drops the 300ms
// double-tap-to-zoom delay, which is the other half of "feels like a button
// on a phone".
//
// Enforced by `npm run lint:tap` (`scripts/check-shell-tap-targets.mjs`) over
// an explicit file allowlist — the shell chrome plus the guard / SA portal
// files that have been swept. Adding a file to that allowlist is what makes it
// covered; a file not on it is simply unguarded.

/**
 * Finger-sized at EVERY width.
 *
 * For a page that has no layout switch — a single-column phone-first form or
 * detail view that looks the same at 360px and 1920px. There is no compact
 * desktop layout to revert to, so nothing reverts. This is the default choice
 * in the guard and SA portals.
 *
 * Pair with `inline-flex items-center` on anything that isn't already a
 * flex/block box, or `min-h` has no visible effect on a bare inline element.
 */
export const TAP_ALWAYS = 'min-h-[44px] touch-manipulation'

/** `TAP_ALWAYS` in both axes — square icon-only buttons on a no-switch page. */
export const TAP_ICON_ALWAYS = 'min-h-[44px] min-w-[44px] touch-manipulation'

/**
 * Finger-sized below `sm`, compact from `sm` up.
 *
 * For a page whose layout switches at `sm` — e.g. the stacked-cards / table
 * pair in `app/dashboard/reports/securityassistant/_shared/UnmatchedSoundoffsNotice.tsx`.
 */
export const TAP_SM = 'min-h-[44px] sm:min-h-0 touch-manipulation'

/** `TAP_SM` in both axes. */
export const TAP_ICON_SM =
  'min-h-[44px] min-w-[44px] sm:min-h-0 sm:min-w-0 touch-manipulation'

/**
 * Finger-sized below `md`, compact from `md` up.
 *
 * For a page whose layout switches at `md` — the app shell (drawer → static
 * sidebar), the guard sound-off list (`md:hidden` card list paired with a
 * `hidden md:block` table), and the UIR queues (`useTableView` defaults to
 * cards under 768px).
 */
export const TAP_MD = 'min-h-[44px] md:min-h-0 touch-manipulation'

/** `TAP_MD` in both axes. */
export const TAP_ICON_MD =
  'min-h-[44px] min-w-[44px] md:min-h-0 md:min-w-0 touch-manipulation'

/**
 * The app shell's pair — the mobile top bar, the sidebar drawer (nav rows,
 * Settings, Sign out) and the notification bell.
 *
 * The shell switches at `md`, so these ARE `TAP_MD` / `TAP_ICON_MD`; the
 * shell-named aliases stay because that is what the chrome imports and
 * because the shell is the one surface where the breakpoint is not a
 * per-page decision.
 */
export const TAP = TAP_MD
export const TAP_ICON = TAP_ICON_MD

/**
 * Finger-sized below `lg`, compact from `lg` up.
 *
 * For a page whose layout switches at `lg` — the GADC exam summary swaps its
 * card list for a grid there.
 */
export const TAP_LG = 'min-h-[44px] lg:min-h-0 touch-manipulation'

/** `TAP_LG` in both axes. */
export const TAP_ICON_LG =
  'min-h-[44px] min-w-[44px] lg:min-h-0 lg:min-w-0 touch-manipulation'

// ---------------------------------------------------------------------------
// Form fields — and the one place a native control breaks the rule above
// ---------------------------------------------------------------------------
//
// `<input>` and `<textarea>` need nothing new. `min-height` behaves normally on
// both, in both engines, and it beats a competing `height` (min-height always
// wins over height in CSS) — so an `<Input>` pinned to the shared primitive's
// `h-9` still reaches 44px once a `TAP_*` constant is applied at the call site.
// `<Textarea>` is already `min-h-16` (64px). Use the plain `TAP_*` family.
//
// A native `<select>` is the exception, and it fails in the worst possible
// direction: silently, only on iOS. With `appearance: auto`, WebKit **ignores
// `min-height` entirely and discards `padding`** (computed padding-top /
// padding-left come back as `0px`). Only `height` is honoured. Measured on
// Playwright WebKit 26.4 / iPhone 13 against Chromium / Pixel 7:
//
//   classes on the element   <input>   <select> WebKit   <select> Chromium
//   h-9                        36            36                36
//   h-9 min-h-[44px]           44          **36**              44
//   min-h-[44px]               44          **23**              44
//   h-11                       44            44                44
//
// Two things to take from that table. First, `min-h-[44px]` on a `<select>` is
// not "a bit short on iOS" — at 23px it is *smaller than the 36px it started
// at*, because the page's own `px-3 py-2` is thrown away with it. Second, the
// Chromium column is all 44s: a desktop screenshot, a Playwright Chromium
// assertion and `getBoundingClientRect()` in devtools all agree the control is
// fixed. Only WebKit disagrees, and only WebKit is what a guard on a post is
// holding. Verify select heights in WebKit.
//
// So selects size with `height` (`h-11` = 2.75rem = 44px), and revert to a
// **pinned** compact height rather than `h-auto` — `h-auto` is the 23px row.
// That also makes these the one family whose desktop half is a real value
// instead of `min-h-0`, which is the same choice the GADC exam summary made by
// hand (`lg:min-h-[32px]`) before this existed.
//
// `appearance-none` plus a custom arrow background is the other way to reach
// 44px, and it restores padding in WebKit too — but it replaces the native iOS
// stepper glyph on every platform, so it is a visual change to every select in
// the app to fix a sizing bug. `h-11` is the smaller, more native fix.

/**
 * A native `<select>`, finger-sized at EVERY width — the `TAP_ALWAYS` of the
 * select family, and the default in the guard / SA portals.
 *
 * `h-11`, not `min-h-[44px]`: WebKit ignores `min-height` on a select. See the
 * comment block above before changing this to look like its `TAP_*` sibling.
 */
export const TAP_SELECT_ALWAYS = 'h-11 touch-manipulation'

/** A native `<select>` — 44px below `sm`, a pinned 36px from `sm` up. */
export const TAP_SELECT_SM = 'h-11 sm:h-9 touch-manipulation'

/** A native `<select>` — 44px below `md`, a pinned 36px from `md` up. */
export const TAP_SELECT_MD = 'h-11 md:h-9 touch-manipulation'

/** A native `<select>` — 44px below `lg`, a pinned 36px from `lg` up. */
export const TAP_SELECT_LG = 'h-11 lg:h-9 touch-manipulation'

// ---------------------------------------------------------------------------
// Table rows — the target that has no box of its own
// ---------------------------------------------------------------------------
//
// A `<tr onClick>` is a control (a whole-row click is how most of the admin
// lists open a detail panel), and it is the one control the families above
// cannot size: `min-height` on a table-row is advisory, and loses to whatever
// the cells' own content and padding come to. The row's height is the CELLS'
// height, so that is where the floor has to go — `height` on a `<td>` is
// treated as a MINIMUM by the table layout algorithm, which is why this family
// spells it `h-11` rather than the `min-h-[44px]` everything else uses.
//
// This did not exist for #1004 because `StatusSection`'s rows were already
// 78–86px on an iPhone — the reason written into its `tap-ok:` marker, and
// still true. It exists now because `ResponsiveTable`'s are not: its default
// `py-2` over a one-line `text-sm` cell is a **36px** row, and its table half
// is genuinely reachable on a phone (see the note on `CARD_FILES` in
// `scripts/check-shell-tap-targets.mjs` — `useTableView` starts every render
// in `'table'`, so a phone shows the table until the mount effect runs, and
// keeps showing it if that is what the user saved).
//
// Apply it only where the row actually takes the tap. A row with no
// `onRowClick` is not a control and must not grow — the desktop reader of a
// dense reconciliation table gains nothing from 44px rows.

/**
 * A clickable table ROW — 44px below `md`, untouched from `md` up.
 *
 * Goes on the `<tr>` (that is the element that takes the tap, and the element
 * the guard names) and reaches its cells with `[&>td]`. There is deliberately
 * no `_SM` / `_LG` / `_ALWAYS` sibling: an unused constant here would satisfy
 * `npm run lint:tap` while emitting no CSS at all, which is the one failure
 * mode this guard's whole design is built against. Add the variant and its
 * matcher together, or not at all.
 */
export const TAP_ROW_MD = 'touch-manipulation [&>td]:h-11 md:[&>td]:h-auto'

/**
 * A clickable table CELL — a sortable `<th>`, or a `<td>` that takes the tap
 * itself rather than through a control inside it. 44px below `md`, untouched
 * from `md` up.
 *
 * The sibling of `TAP_ROW_MD`, and it exists for the same reason spelled the
 * same way: **a `min-height` does not reach a table-cell at all.** Measured in
 * WebKit at 390 against a real `<table>`, on the shape
 * `demand/DemandTable.tsx`'s sortable headers actually ship:
 *
 *   classes on the `<th>`      height at 390   height at 1024
 *   px-2 py-1.5 text-[11px]         29px            29px
 *   …+ TAP_MD (min-h-[44px])      **29px**          29px
 *   …+ h-11 md:h-auto             **45px**          29px
 *
 * So `TAP_MD` on a `<th>` compiles, satisfies `npm run lint:tap`, survives
 * review, and moves the control by zero pixels — the third member of the family
 * `<select>` and `<a>` already belong to, and the one that had actually shipped:
 * #1025 sized three sortable headers in `non-conforming-tags/` this way.
 * `npm run lint:tap` now fails on it.
 *
 * Use `TAP_ROW_MD` when the whole ROW takes the tap (`<tr onRowClick>`) — it
 * puts the same `h-11` on every cell via `[&>td]`, which is what actually
 * decides a row's height. Use this one when a single cell is the control.
 *
 * 🚨 As with `TAP_ROW_MD` there is deliberately no `_SM` / `_LG` / `_ALWAYS`
 * sibling, and the guard's matcher is literally `\bTAP_CELL_MD\b`: a variant
 * that does not exist interpolates to `undefined`, emits no CSS, and would sail
 * past a `TAP_CELL_(SM|MD|LG)` regex. Add the variant and its matcher together,
 * or not at all.
 */
export const TAP_CELL_MD = 'touch-manipulation h-11 md:h-auto'

// ---------------------------------------------------------------------------
// Hit slop — 44px WITHOUT growing the box
// ---------------------------------------------------------------------------
//
// For the one case the families above genuinely cannot serve: a control in a
// dense row that must stay its current size. The canonical example is the
// bulk-select checkbox in the UIR queues, which lives in a fixed-width
// `w-[36px]` column shared by four status sections — growing the control
// misaligns every header against every row beneath it. Those sites carried
// `tap-ok:` opt-outs for exactly that reason.
//
// The idiom is a transparent `::before` box painted over the control, centred
// on it, exactly 44×44 — the element's own layout box is untouched, so nothing
// reflows, but a thumb landing anywhere in the 44px square still hits it. The
// negative-inset variant of the same trick already exists in the app
// (`components/doc201/GuardDocGrid.tsx`'s `Doc201Chip`,
// `supervisors-portal/roster/TableCells.tsx`); these constants are the
// fixed-44px form, which is worth having as a constant precisely because the
// negative-inset spelling silently depends on the control's intrinsic size.
//
// 🚨 Two things that make this fail, both silent:
//
// 1. **Never put it on the `<input>` itself.** An `<input>` is a replaced
//    element and browsers do not generate `::before` / `::after` boxes for it —
//    the class compiles, the CSS is emitted, and no hit area exists. Put it on
//    a wrapping `<label>`: a label is not replaced, so the pseudo renders, and
//    a click anywhere on a label is forwarded to the control it labels. That is
//    what makes the slop actually toggle the checkbox rather than just sit
//    there. Verify with `document.elementFromPoint(x, y)` at the corners of the
//    44px square, not with `getBoundingClientRect()` — geometry alone cannot
//    tell you whether a sibling is painting over the slop.
//
// 2. **There is deliberately no `TAP_SLOP_ALWAYS`.** An always-on 44px overlay
//    in a dense DESKTOP table extends past the row and swallows taps meant for
//    the rows above and below it — a real regression that a phone-only check
//    never sees. Every variant here reverts with `<bp>:before:hidden`, so the
//    slop exists only at the widths where the layout is the phone layout. Pick
//    the breakpoint the same way as everywhere else: THIS table's own switch.
//
// 3. **The wrapper must shrink-wrap, and it must own its own `position`.** The
//    slop is centred with `left-1/2 -translate-x-1/2`, so it centres on the
//    LABEL's box, not on the control inside it. Drop one of these into a
//    `flex flex-col` and the label stretches to the full column width — the
//    44px square then paints in the middle of the card, ~150px from the
//    checkbox, and `elementFromPoint` at the checkbox's own edge comes back
//    with whatever is underneath. Measured exactly that on the approved-UIR
//    card. Hence the `w-fit` below.
//    The same site showed the other half of the trap: `relative` is baked into
//    these constants, so a call site that appends `absolute` gets whichever of
//    the two Tailwind emits last — `relative` won, `left-3 top-3` silently
//    became a relative nudge, and the label stayed in flow. A call site that
//    needs `absolute` must merge through `cn(TAP_SLOP_MD, 'absolute …')` so
//    tailwind-merge resolves the position conflict in the call site's favour.
//
// 4. **A label-forwarded click loses its MODIFIER KEYS.** Measured in WebKit:
//    a click in the slop area reaches the checkbox exactly once (so no
//    double-toggle — keep the handler on the `<input>`, never on the label, or
//    it fires twice), but arrives with `shiftKey === false`. The UIR queues use
//    shift-click for range-select, so on paper that is a behaviour change.
//    It isn't one in practice, and only because of rule 2: the pseudo is
//    `<bp>:before:hidden`, so it exists only below the breakpoint — on a phone,
//    where there is no shift key — and a desktop shift-click lands on the
//    16px box directly and keeps its modifiers. Anything that reaches for a
//    slop on a control that stays slopped at desktop widths inherits this, and
//    would need the handler moved (and then de-duplicated) to keep it.
//
// 5. 🚨 **Two slopped controls closer than 28px apart FIGHT, and the loser can
//    become unhittable on its own pixels.** This is the reason there is no
//    slop baked into `components/ui/checkbox.tsx` or `switch.tsx`, and it is
//    worth stating as arithmetic: a 44px square centred on a 16px checkbox
//    reaches 14px past it on every side, so two checkboxes need 28px of clear
//    space between their boxes — 44px centre-to-centre — before both squares
//    fit. Below that they overlap and the one painted later wins.
//
//    Measured in WebKit at 390px, two stacked checkboxes, gap = the CSS gap
//    between their rows:
//
//      gap   centre-to-centre   effect
//       2px        26px         the UPPER checkbox no longer owns its own
//                               visible 16px box — a tap on it toggles the
//                               lower one. (`space-y-0.5`, which is what
//                               guard-movement's TypesFilterPopover ships.)
//       8px        32px         both own their boxes, but the lower one's slop
//                               starts winning 4px below the upper's centre —
//                               the upper's "44px" target is ~18px tall.
//      16px        40px         same, winning ~10px below centre.
//      24px        48px         a real dead zone appears between them.
//      28px        56px         both squares fit; the full 44px is reachable.
//
//    So a slop is a CALL-SITE decision even though the control it goes on is a
//    shared primitive: whether 44px is available at all is a fact about the
//    layout around it, which the primitive cannot see. Put it on a control the
//    page keeps 28px clear of its neighbours — and measure, because the
//    spacings that fail (8-16px) are the ordinary ones.

/** 44×44 hit slop below `sm`, gone from `sm` up. */
export const TAP_SLOP_SM =
  "relative w-fit touch-manipulation before:absolute before:content-[''] before:left-1/2 before:top-1/2 before:h-11 before:w-11 before:-translate-x-1/2 before:-translate-y-1/2 sm:before:hidden"

/** 44×44 hit slop below `md`, gone from `md` up. */
export const TAP_SLOP_MD =
  "relative w-fit touch-manipulation before:absolute before:content-[''] before:left-1/2 before:top-1/2 before:h-11 before:w-11 before:-translate-x-1/2 before:-translate-y-1/2 md:before:hidden"

/** 44×44 hit slop below `lg`, gone from `lg` up. */
export const TAP_SLOP_LG =
  "relative w-fit touch-manipulation before:absolute before:content-[''] before:left-1/2 before:top-1/2 before:h-11 before:w-11 before:-translate-x-1/2 before:-translate-y-1/2 lg:before:hidden"

/**
 * The slop for a control that ALREADY HAS AN INTRINSIC FIXED SIZE — the shadcn
 * `Checkbox` (`size-4`) and `Switch` (`h-[1.15rem] w-8`).
 *
 * Identical to `TAP_SLOP_MD` with `w-fit` removed, and the removal is the whole
 * reason it exists. `w-fit` is in the three constants above because those go on
 * a `<label>` that would otherwise stretch to its column and carry the 44px
 * square off into the middle of the card (trap 3 above). A Radix
 * `Checkbox.Root` has the opposite problem: it is already shrink-wrapped, and
 * `w-fit` is not merely redundant there but actively destructive —
 * `cn('… size-4 …', TAP_SLOP_MD)` hands tailwind-merge a `size-4` (which sets
 * width AND height) and a later `w-fit`, so the later one wins the width axis
 * and the checkbox renders `width: fit-content` over an empty button: **zero
 * pixels wide**. The class compiles, `npm run lint:tap` is happy, and the
 * control disappears. Same shape for `Switch`, whose width comes from a
 * `data-[size=default]:w-8`.
 *
 * So: use this one on a control whose own CSS already fixes its width, and the
 * `w-fit` family on a wrapping `<label>` that does not.
 *
 * 🚨 It inherits every other trap in the block above — in particular, the
 * square still centres on the CONTROL's box, so it is only safe where that
 * control is vertically centred in its row. Baking it into a primitive means
 * every call site inherits that, which is why the ones behind #1009's successor
 * were audited one by one rather than assumed.
 *
 * 🚨 It also inherits trap 1 in the reverse direction, and that is what makes
 * it legal here at all: the rule is "never on the `<input>`", because a
 * replaced element generates no `::before`. Radix does not render an `<input>`
 * — `Checkbox.Root` and `Switch.Root` are `<button role="checkbox">` /
 * `<button role="switch">`, which are not replaced, so the pseudo really does
 * paint and really does take the tap. A hand-rolled `<input type="checkbox">`
 * elsewhere in the tree still cannot use this.
 */
export const TAP_SLOP_FIXED_MD =
  "relative touch-manipulation before:absolute before:content-[''] before:left-1/2 before:top-1/2 before:h-11 before:w-11 before:-translate-x-1/2 before:-translate-y-1/2 md:before:hidden"
