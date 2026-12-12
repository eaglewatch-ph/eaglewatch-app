// Matchers and pure text helpers for the tap-target guard
// (`scripts/check-shell-tap-targets.mjs` / `npm run lint:tap`).
//
// They live in their own module for one reason: **this guard's bugs are always
// silent.** Every one it has shipped was a matcher that matched NOTHING or a
// stripper that ate live code — and a guard that inspects nothing prints the
// same cheerful ✔ as a guard that inspects everything. Four so far:
//
//   * an in-tag `tap-ok:` tested against comment-STRIPPED source, so the marker
//     was blanked before it was ever read;
//   * `<(button|a|Link|Button)` could not match a `<select>`/`<input>` at all,
//     leaving 226 form fields unchecked across 38 files;
//   * a trailing `\b` after the `]` of `min-h-[44px]` can never match, so that
//     whole escape hatch was dead code while the docblock advertised it;
//   * `accept="image/*"` opened a block comment that never closed, blanking
//     every line below it (`assertStripSane` is the backstop for that one).
//
// None announced itself. So the unit test in `scripts/__tests__/` asserts the
// NEGATIVES — what must *not* satisfy each matcher — because a happy-path test
// would have passed against all four.
//
// The file allowlist, the scan loop and the reporting stay in the guard script.
//
// MEASURED AND STILL OPEN, 2026-09-07 — recorded so nobody re-derives them:
//   * 🚨 The `tap-ok:` 4-line lookback reads RAW LINES, so a marker written for
//     the element ABOVE — or a comment that merely MENTIONS the marker while
//     explaining the convention — also suppresses the next control. Silent.
//     Left open on evidence: of the 390 elements currently passing on a
//     lookback marker, only 3 have another control between marker and element,
//     and all 3 were read by hand and are legitimate (two identical inline
//     prose links, two identical breadcrumbs). Requiring attachment would churn
//     390 call sites to close a hole nothing is standing in.
//   * A class constant reached through an object MEMBER (`const S = { btn:
//     cn(…, TAP_ALWAYS) }`, `className={S.btn}`) is not resolved — a false red.
//     3 files use that idiom; closing it means teaching `expandTag` to escape a
//     dotted name, which is a sharper edge than the bug.
//   * 🚨 The LARGEST gap is not a spelling at all: sizing delivered by a PARENT
//     or SIBLING — a native checkbox inside a 44px `<label>`, a `<Link>` inside
//     `<DropdownMenuItem asChild>` where Radix Slot merges the parent's classes
//     at render. 159 of the 423 `tap-ok:` markers in this tree are that one
//     idiom. It needs composition-tree analysis, not a better regex, and no
//     amount of matcher work will reach it.

const INTERACTIVE = /<(button|a|Link|MenuLink|Button)\b/g

// --- The two blind spots #1004 proved this guard could not see ---------------
//
// `INTERACTIVE` and `FIELD` both key on the TAG NAME, and that is the whole
// hole. A control is not a tag name; a control is something a thumb can land on
// and make something happen. Two shapes of control have no tag name to match:
//
//   1. **A handler on a non-interactive tag.** `CalendarGrid`'s coloured day
//      cells are `<td onClick={…}>` at 18x18px — no `button`, no `a`, nothing
//      for `INTERACTIVE` to see, and the smallest live tap target in the
//      queue-page shell. Same shape: `<tr onClick>` row-click, `<div onClick>`
//      backdrops, `<span onClick>` chips.
//   2. **A control that is a COMPONENT, not a tag.** `GuardSoundoffFilters` sat
//      on the allowlist importing `TAP_MD` for months while all three of its
//      controls were 40px, because they are `<SearchableSelect>` tags.
//
// The two need DIFFERENT matchers, and picking one matcher for both is how you
// get a guard that is either blind or unusable:
//
// * For a **DOM tag**, the tag IS the element the browser hands the tap to, so
//   `onClick` on it is proof it is a target. Precise, zero ambiguity — hence
//   `DOM_TAG` + `POINTER_HANDLER` below, which fire on ANY lowercase tag.
// * For a **component tag**, `onClick` is just a prop. The component decides
//   what element receives it and how big that element is, so `<Foo onClick>`
//   tells you nothing about size — `<PageButton onClick>` in ExamSummaryClient
//   renders a `<button>` that this guard already checks two lines away. Firing
//   on component tags by handler would report that as a violation while still
//   missing every component control that takes no `onClick` at all.
//
// So component controls are matched by NAME, from an explicit list, exactly the
// way the file allowlist is explicit — see `INTERACTIVE_COMPONENT`. And the
// general answer for a shared component whose size is fixed in its own file is
// not to match its call sites at all: **guard the component's own file, where
// the control finally is a tag.** That is how `SearchableSelect` was fixed
// (added to `SHARED_PICKER_FILES`), and it is why `PRIMITIVE_FILES` exists.

/** Every lowercase JSX tag. Meaningless alone — pair with a handler/role test. */
const DOM_TAG = /<([a-z][a-z0-9-]*)\b/g

/**
 * Tags `INTERACTIVE` / `FIELD` already own, so the handler pass does not
 * double-report them. `<button onClick>` is a control because it is a button;
 * reporting it twice would just make one fix look like two.
 */
const ALREADY_TAG_MATCHED = new Set([
  'button', 'a', 'input', 'select', 'textarea',
])

/**
 * A POINTER handler — the thing that makes an element a tap target.
 *
 * Deliberately not `onKeyDown` / `onFocus`: a keyboard handler is not a tap
 * target, and a `<div onKeyDown>` shortcut layer has nothing to size. Where an
 * element is keyboard-driven AND tappable it will carry a pointer handler too.
 *
 * The `(?:Capture)?` is not decoration. React's capture-phase spelling is a
 * different attribute name, so without it `onClickCapture` is a click handler
 * this matcher cannot see — `SwipeActionsRow`'s foreground card uses exactly
 * that, and was only caught here because it happens to carry `onTouchStart`
 * too. A control that used the capture phase alone would have been invisible.
 */
const POINTER_HANDLER =
  /\bon(?:Click|PointerDown|PointerUp|MouseDown|MouseUp|TouchStart|TouchEnd)(?:Capture)?\s*=/

/**
 * An ARIA role that declares the element a control even if the handler arrives
 * by prop spread. `components/cards/MobileCard.tsx` is exactly this — a
 * `<div role="button" tabIndex={0}>` with no `min-h` at all.
 *
 * 🚨 The leading `(?<![[\w-])` is load-bearing. `StatusSection`'s row-click
 * guard contains the SELECTOR string `closest('a, button, [role="button"]…')`,
 * which sits inside the `<tr>`'s own opening tag — so a bare `role\s*=` would
 * read a CSS selector as an attribute and invent a control out of a string
 * literal. Only `role=` at an attribute position counts.
 */
const INTERACTIVE_ROLE =
  /(?<![[\w-])role\s*=\s*["'](?:button|link|menuitem|menuitemcheckbox|menuitemradio|tab|option|switch|checkbox|radio)["']/

/**
 * Component tags that ARE controls, listed by name because nothing about the
 * name is derivable.
 *
 * The bar for entry is deliberately high, and it is not "this component is
 * interactive" — it is **"the call site is where the size is chosen."** A
 * component whose height is fixed inside its own file does NOT belong here;
 * that one gets fixed once in the primitive and watched via `PRIMITIVE_FILES`,
 * because listing it here would demand a `TAP_*` prop at all 103 call sites to
 * re-state a decision the primitive already made correctly.
 *
 *   * `AlertDialogAction` / `AlertDialogCancel` qualify: both forward a
 *     `size` prop straight through to `Button`, so the call site really does
 *     choose (and every option — `xs` 24px, `sm` 32px, default 36px, `lg` 40px
 *     — is under 44, so the default is never right on a phone).
 *   * `DropdownMenuItem` does NOT qualify, and that asymmetry is the point:
 *     its `variant` prop is default/destructive, a COLOUR, and there is no
 *     size axis at all. Every one of its 103 call sites gets the same
 *     `px-2 py-1.5 text-sm` ≈ 32px. Fixed in the primitive instead.
 *   * `Toggle` (6 sites) and `ToggleGroupItem` (17) qualify on the same test
 *     `AlertDialogAction` passes and `DropdownMenuItem` fails: both take a real
 *     `size` off `toggleVariants` (`sm` 32px / `default` 36px / `lg` 40px), so
 *     the call site genuinely picks the height — it just cannot pick 44, which
 *     is exactly why the call site has to say `TAP_*` out loud. The live proof
 *     is `components/post-inspections/InspectionFormRenderer.tsx`: it passes
 *     `size="sm"` on the group and then overrides each item back up, because
 *     that control is filed outdoors on a phone.
 *
 *   * `Checkbox` (16px, 28 sites) and `Switch` (18.4px, 17) are here for a
 *     THIRD reason, and it is one this list had no case for before. Neither has
 *     a size axis, so the #1007 test says "fix the primitive" — and that was
 *     implemented, measured, and reverted. The only fix that suits a 16px glyph
 *     is a hit slop, and whether a 44px slop is SAFE depends on how much room
 *     the PAGE leaves around the control: below 28px of clearance two slops
 *     overlap, and at the 2px `space-y-0.5` that guard-movement's
 *     TypesFilterPopover ships, the upper checkbox stops owning its own visible
 *     box — a tap on it toggles its neighbour, which is worse than the short
 *     target it was meant to fix. A primitive cannot see the layout around it,
 *     so the size is a call-site choice after all: not because a prop offers
 *     one, but because the surrounding layout does. Measured table:
 *     `lib/ui/tap-target.ts`, trap 5.
 *
 * 🚨 `Toggle` before `ToggleGroupItem` in the alternation is safe but not free:
 * `<ToggleGroup` must NOT match (it is a wrapper, not a control), and it does
 * not, because `Toggle` is followed by `\b` and the next character is `G`. The
 * unit test pins that, because the failure would be a demand for `TAP_*` on a
 * container that has nothing to size.
 */
const INTERACTIVE_COMPONENT =
  /<(AlertDialogAction|AlertDialogCancel|Toggle|ToggleGroupItem|Checkbox|Switch)\b/g

/**
 * The Radix trigger family — the components whose `asChild` prop decides
 * WHETHER THERE IS A CALL-SITE ELEMENT AT ALL.
 *
 * This is the third answer to #1007's "who chooses the size" question, and it
 * is the only one where the same tag gives both answers depending on a prop:
 *
 *   * `<DropdownMenuTrigger asChild><button className={TAP_ICON_MD}>⋯</button>`
 *     — Radix renders the CHILD and merges its props onto it. The size is
 *     chosen on that `<button>`, which `INTERACTIVE` already checks one line
 *     away. Nothing to report; reporting it would double-count the fix.
 *   * `<DropdownMenuTrigger className="px-1.5 py-0.5">⋯</DropdownMenuTrigger>`
 *     — with no child element to adopt, Radix renders **its own bare
 *     `<button>`**, styled by nothing but that className. There is no tag here
 *     for `INTERACTIVE` to see and no primitive file to fix it in: the size is
 *     chosen right here, so this is the tag that has to carry `TAP_*`.
 *
 * Measured across the tree (`app/`, `components/`, `lib/`, minus tests): 61
 * call sites of these six components pass `asChild`, and exactly ONE does not
 * — `components/dashboard/CardMenu.tsx`, whose `⋯` was a ~20px target on the
 * dashboard cards. The other five components are 100% `asChild` today, so this
 * matcher is inert for them; it is here because the failure is a missing prop
 * on an otherwise ordinary-looking tag, which is not a thing a reviewer spots.
 *
 * 🚨 Explicit names, not `/<[A-Z]\w*Trigger\b/`. Three app components share the
 * suffix and none of them is Radix (`MobileNavTrigger`, `CmdKMobileTrigger`,
 * `WorkforceSitePanelTrigger`) — a shape-based matcher would demand `asChild`
 * from components that do not have the prop. `SelectTrigger` and `TabsTrigger`
 * are deliberately absent for the mirror-image reason: they never take
 * `asChild` (all 32 call sites are bare), because they ARE the control rather
 * than a wrapper for one. `SelectTrigger` is already checked by `FIELD`.
 */
const RADIX_TRIGGER =
  /<(DropdownMenuTrigger|PopoverTrigger|AlertDialogTrigger|DialogTrigger|SheetTrigger|TooltipTrigger)\b/g

/** Does this trigger hand its rendering to a child element? */
const HAS_AS_CHILD = /\basChild\b/

/**
 * The Radix DISMISS pair — `DialogClose` and `SheetClose`. They answer the
 * `asChild` question exactly the way RADIX_TRIGGER's six do, and they are a
 * separate list only because the odds run the other way.
 *
 * A trigger is nearly always written `asChild` (61 of 62 call sites), because
 * the thing that opens a dialog is usually a `<Button>` somebody has already
 * styled. A close usually is NOT: a ✕ in a panel corner is the shortest thing
 * in the file to write inline. Three of the nine `<DialogClose>` /
 * `<SheetClose>` call sites in the tree render Radix's own bare `<button>`,
 * and all three were under 44px — `p-2` around a `✕` glyph is ~32px,
 * `p-1` around an `h-4 w-4` icon is ~24px. So the shape that is vanishingly
 * rare for triggers is the COMMON one here, and this matcher is not merely
 * inert coverage the way five-sixths of RADIX_TRIGGER is.
 *
 * 🚨 Explicit names, for RADIX_TRIGGER's reason and one more. By behaviour the
 * dismiss family has a third member, `AlertDialogCancel` — and it belongs in
 * INTERACTIVE_COMPONENT instead, because it forwards a real `size` prop to
 * `Button`. The call site chooses its height there through a PROP, not through
 * the absence of `asChild`, so it fails a different test and reads a different
 * fix. Listing it here as well would report one control twice. There is no
 * `PopoverClose` in `components/ui/popover.tsx` to add.
 */
const RADIX_DISMISS = /<(DialogClose|SheetClose)\b/g

/**
 * The control tags inside the shadcn/Radix primitives themselves — the files
 * where a component control is finally a tag and its size is finally chosen.
 *
 * Dotted names, and matched explicitly rather than by a `<[A-Z]\w*\.` pattern,
 * because those files are mostly NON-controls spelled the same way
 * (`DropdownMenuPrimitive.Portal` / `.Content` / `.Group` / `.Label` /
 * `.Separator`, `SelectPrimitive.Viewport` / `.Icon`). A shape-based matcher
 * would report a dozen wrappers per file and the real items would drown.
 *
 * 🚨 No `.Root` is listed, and that is a decision rather than an oversight.
 * `TabsPrimitive.Root`, `ToggleGroupPrimitive.Root` and `DropdownMenuPrimitive.
 * Root` are containers with nothing to size, and `SelectPrimitive.Root` renders
 * no element at all — so a shape-based `\w+Primitive\.Root` would demand a
 * height from four wrappers. `CheckboxPrimitive.Root` and `SwitchPrimitive.
 * Root` genuinely ARE controls (Radix renders each as a bare
 * `<button role="checkbox|switch">`) and were listed here for one revision of
 * this file — then removed, because the fix for them cannot live in the
 * primitive at all: see the Checkbox/Switch note on `INTERACTIVE_COMPONENT`,
 * which is where they are matched now. Listing them here as well would demand a
 * `TAP_*` inside `checkbox.tsx` and contradict that.
 *
 * `CommandPrimitive.Item` is named for the mirror reason: `command.tsx` also
 * holds `CommandPrimitive.Input` / `.List` / `.Empty` / `.Group` /
 * `.Separator`, none of them a target.
 *
 * `TogglePrimitive.Root` is absent even though it IS a control: `Toggle` has a
 * real `size` axis, so it is matched at its CALL SITES by
 * `INTERACTIVE_COMPONENT` instead. That is the #1007 "who chooses the size"
 * test, and these two lists are the answers to it.
 *
 * `DialogPrimitive.Close` / `SheetPrimitive.Close` arrived with `dialog.tsx`
 * and `sheet.tsx` joining PRIMITIVE_FILES. Each of those files spells the name
 * three ways and only ONE of the three is a size decision:
 *   * `<DialogPrimitive.Close className="absolute top-4 right-4 …"><XIcon/>`
 *     inside `DialogContent` — the ✕ that every dialog and every sheet in the
 *     app renders, sized by nothing but that className, which set opacity and
 *     a focus ring and no box at all. A 16px icon in a shrink-wrapped button.
 *     THIS is the one worth matching, and it is why the two files are listed.
 *   * `function DialogClose(props) { return <DialogPrimitive.Close {...props}/> }`
 *     — a pass-through re-export with no className and no children, the same
 *     shape as the `.Trigger` beside it. Nothing to size; it carries a
 *     `tap-ok:` in place that says exactly that.
 *   * `<DialogPrimitive.Close asChild><Button variant="outline">Close` in
 *     `DialogFooter` — the child is the control. The `asChild` skip in the
 *     guard's `component` branch drops it, on the same structural rule the
 *     `trigger` branch has always applied (see RADIX_TRIGGER).
 * No other dotted name in either file is a target: `.Root` and `.Portal`
 * render no element, `.Overlay` is the backdrop, `.Content` is the panel, and
 * `.Trigger` is a pass-through whose call sites RADIX_TRIGGER already owns.
 */
const PRIMITIVE_CONTROL =
  /<((?:DropdownMenuPrimitive|SelectPrimitive)\.(?:Item|CheckboxItem|RadioItem)|TabsPrimitive\.Trigger|CommandPrimitive\.Item|(?:DialogPrimitive|SheetPrimitive)\.Close)\b/g

/**
 * Is this handler expression a no-op that exists only to stop an ancestor's
 * handler firing? Then the element is not a control and has nothing to size.
 *
 * This is auto-skipped rather than left to a `tap-ok:` marker on purpose. There
 * are eight of them in the covered files today — the dialog-panel half of every
 * backdrop/panel pair (`FlagWithReasonDialog`, `BulkActionBar`, `FilterBar`,
 * `KeyboardShortcutLayer`) plus `StatusSection`'s select-column `<td>` — all
 * identical, none a target. Forcing a marker onto each would bury the genuine
 * exceptions in a list of non-exceptions, and `tap-ok` is precisely what a
 * reviewer greps to audit what was skipped. Same argument the docblock on
 * `HAS_LITERAL_44` already makes for not laundering correct code through a
 * comment.
 *
 * Narrow by construction: the body must be nothing BUT propagation calls, so
 * `(e) => { e.stopPropagation(); doThing() }` is still a control.
 */
const PROPAGATION_ONLY_ARM =
  /^\(?\w*\)?=>\{?(?:\w+\.(?:stopPropagation|preventDefault)\(\);?)+\}?$/

/**
 * Split `s` (already whitespace-free) into the arms of a top-level conditional,
 * or null if it is not one. Nested conditionals are flattened.
 *
 * `?.` and `??` are excluded explicitly — the same two exclusions
 * `topLevelQuestion` needs, and for the same reason.
 */
function conditionalArms(s) {
  let depth = 0
  let quote = null
  for (let i = 0; i < s.length; i++) {
    const c = s[i]
    if (quote) {
      if (c === '\\') { i++; continue }
      if (c === quote) quote = null
      continue
    }
    if (c === '"' || c === "'" || c === '`') { quote = c; continue }
    if ('([{'.includes(c)) { depth++; continue }
    if (')]}'.includes(c)) { depth--; continue }
    if (c !== '?' || depth !== 0) continue
    if (s[i + 1] === '.' || s[i + 1] === '?' || s[i - 1] === '?') continue
    // Walk to this `?`'s own `:`, skipping any nested conditional's.
    let nest = 0
    for (let j = i + 1; j < s.length; j++) {
      const d = s[j]
      if ('([{'.includes(d)) { nest++; continue }
      if (')]}'.includes(d)) { nest--; continue }
      if (nest !== 0) continue
      if (d === '?' && s[j + 1] !== '.' && s[j + 1] !== '?') { nest--; continue }
      if (d === ':') {
        return [s.slice(i + 1, j), s.slice(j + 1)].flatMap((a) => conditionalArms(a) ?? [a])
      }
    }
    return null
  }
  return null
}

/**
 * Is this handler expression pure propagation-stopping — i.e. not a control?
 *
 * 🚨 The polarity here is the OPPOSITE of the class matchers, and it decides
 * the shape of the conditional rule. A hit means "skip this element", so
 * over-accepting is a SILENT fail-open, not a false red. Hence: a conditional
 * qualifies only when EVERY arm is `undefined` or itself propagation-only —
 * where `localClassConsts` takes the UNION of a ternary's branches, this takes
 * the intersection.
 *
 * The conditional arm exists because the anchored `^…$` read the WHOLE
 * attribute expression, so `inline ? undefined : (e) => e.stopPropagation()`
 * never matched and the documented auto-skip silently did not fire. Live at
 * guard-movement/forms/shared/FormShell.tsx, whose `tap-ok:` comment names this
 * exact mechanism as the reason it needed a marker.
 */
function isPropagationOnly(expr) {
  if (expr == null) return false
  const s = expr.replace(/\s+/g, '')
  if (PROPAGATION_ONLY_ARM.test(s)) return true
  const arms = conditionalArms(s)
  if (!arms || arms.length < 2) return false
  return arms.every((a) => a === 'undefined' || PROPAGATION_ONLY_ARM.test(a))
}

/**
 * The `{…}` expression given to `attr` on this opening tag, or null.
 * Brace-depth aware so a nested arrow body or object literal does not end it.
 */
function readAttrExpr(tag, attr) {
  const at = new RegExp(`\\b${attr}\\s*=\\s*\\{`).exec(tag)
  if (!at) return null
  const open = at.index + at[0].length - 1
  let depth = 0
  let quote = null
  for (let i = open; i < tag.length; i++) {
    const c = tag[i]
    if (quote) {
      if (c === '\\') { i++; continue }
      if (c === quote) quote = null
      continue
    }
    if (c === '"' || c === "'" || c === '`') { quote = c; continue }
    if (c === '{') depth++
    else if (c === '}' && --depth === 0) return tag.slice(open + 1, i)
  }
  return null
}

/**
 * Does this opening tag receive a tap? True for a pointer handler that is not
 * pure propagation-stopping, or for a declared interactive ARIA role.
 */
function isTapTarget(tag) {
  if (INTERACTIVE_ROLE.test(tag)) return true
  const m = POINTER_HANDLER.exec(tag)
  if (!m) return false
  const attr = m[0].replace(/\s*=$/, '')
  return !isPropagationOnly(readAttrExpr(tag, attr))
}

/** Any member of the `lib/ui/tap-target.ts` family. */
const TAP_CONSTANT = /\bTAP(_ICON)?(_(SM|MD|LG|ALWAYS))?\b/
/**
 * A hand-rolled 44px min-height — `min-h-11` (Tailwind's 11 = 2.75rem = 44px)
 * or the explicit arbitrary value.
 *
 * Accepted, because the rule this guard exists to enforce is "the target is
 * 44px", and both of these are. Making already-correct code launder itself
 * through a `tap-ok:` comment would be worse than useless: it would bury the
 * genuine exceptions in a list of non-exceptions, and `tap-ok` is the thing a
 * reviewer greps when they want to audit what was skipped.
 *
 * The constants are still the preferred spelling and what the failure message
 * recommends — they carry `touch-manipulation` and they make the chosen
 * breakpoint explicit rather than implied. This is a floor, not a blessing.
 */
// The bounds are lookarounds, not `\b`. A trailing `\b` after the `]` of
// `min-h-[44px]` never matches — `]` and the space after it are both non-word
// characters, so there is no boundary between them, and this regex silently
// rejected the arbitrary-value form it names for as long as it existed. The
// leading bound has to exclude `-` as well as word characters, or `h-11` would
// match inside `min-h-11` and let a min-height satisfy the select rule below.
//
// 🚨 NUMERIC, not a list of two spellings. This accepted `min-h-11` and
// `min-h-[44px]` and nothing else, so every OTHER way of writing a size that is
// already ≥44px read as unsized: `h-11` (44 live uses in this tree, and the
// spelling this very guard PRESCRIBES for a <select> and a <td>), `min-h-12`
// (48px), `min-h-[2.75rem]` (44px, live), `min-h-[56px]`, `h-14 w-14` (56px,
// live), `size-11`. Each one was a false red on a correct control, and the tree
// carries `tap-ok:` markers written only to silence them — one of which says so
// verbatim: "already ≥44px … the guard's literal-44 regex just doesn't
// recognize a larger arbitrary value" (GuardSlotCell.tsx). A guard whose
// exceptions list is padded with non-exceptions is a guard nobody reads.
//
// Tailwind's numeric scale is 0.25rem per unit, so 11 = 44px and any unit ≥11
// qualifies. Arbitrary values are read in px and rem. `size-*` sets width AND
// height, so it floors the target in both axes.
/** A Tailwind numeric scale value ≥ 11 (= 44px). */
const N44 = '(?:1[1-9]|[2-9]\\d|\\d{3,})'
/** An arbitrary value that is ≥44px: `[44px]`…, or `[2.75rem]`…. */
const ARB44 = '\\[(?:(?:4[4-9]|[5-9]\\d|\\d{3,})px|(?:2\\.(?:7[5-9]|[89]\\d)|[3-9](?:\\.\\d+)?|\\d{2,}(?:\\.\\d+)?)rem)\\]'
const sized = (prefix) => `(?<![\\w-])${prefix}-(?:${N44}|${ARB44})(?![\\w-])`
/** min-height ≥ 44px, in any spelling. */
const MIN_H_44 = new RegExp(sized('min-h'))
/** height ≥ 44px, in any spelling — the only thing that reaches a <select> or a table cell. */
const H_44 = new RegExp(sized('h'))
/** `size-*` ≥ 44px — width and height together. */
const SIZE_44 = new RegExp(sized('size'))
const HAS_LITERAL_44 = new RegExp(`${MIN_H_44.source}|${H_44.source}|${SIZE_44.source}`)
/**
 * The hit-slop family — 44px WITHOUT growing the box.
 *
 * `TAP_CONSTANT` does not match these: it ends in `\b` after an optional
 * `_SM|_MD|_LG|_ALWAYS`, and `TAP_SLOP_MD` has a word character where that
 * boundary needs to be. Harmless while nothing checked a slopped element —
 * `StatusSection`'s slopped `<label>` is not a tag this guard matched. The
 * handler pass changes that: a `<td>`/`<label>`/`<span>` in a dense row is the
 * single most likely thing to be sized this way (it is what the idiom is FOR),
 * so without this a correctly-slopped cell would report unfixed and the fix
 * would be to make the row taller — the exact regression the slop exists to
 * avoid.
 *
 * 🚨 Accepting the spelling is not a blessing of the technique. A slop centres
 * on the LABEL's own box, so it is only safe when the control is centred in its
 * row — PR #1004 shipped a card-list checkbox whose `mt-3` made the 44px square
 * overhang 22px into the card ABOVE, and a tap 4px inside the previous card
 * selected the wrong row. See the trap list in `lib/ui/tap-target.ts`.
 *
 * `_FIXED_MD` is the fourth member and needs its own branch rather than a
 * widened one: `TAP_SLOP_(SM|MD|LG)\b` cannot match inside `TAP_SLOP_FIXED_MD`
 * (there is no word boundary between `MD` and the `_` that precedes nothing),
 * so without naming it a correctly-slopped Checkbox would report unfixed. It is
 * spelled out for the `TAP_ROW_MD` reason — only `_FIXED_MD` exists, and a
 * `TAP_SLOP_FIXED_(SM|MD|LG)` pattern would happily accept a
 * `TAP_SLOP_FIXED_LG` that interpolates to `undefined` and emits no CSS.
 */
const TAP_SLOP_CONSTANT = /\bTAP_SLOP_(SM|MD|LG)\b|\bTAP_SLOP_FIXED_MD\b/
/**
 * The row family — 44px on a `<tr>`, which `min-height` cannot do.
 *
 * Spelled out rather than `TAP_ROW_(SM|MD|LG|ALWAYS)?` on purpose: only
 * `TAP_ROW_MD` exists in `lib/ui/tap-target.ts`, and a matcher that accepts
 * three names that don't would let `${TAP_ROW_LG}` — which interpolates to
 * `undefined` and emits no CSS — satisfy the guard. Widen this only when the
 * constant it names is written.
 */
const TAP_ROW_CONSTANT = /\bTAP_ROW_MD\b/
/**
 * The table-CELL family — 44px on a `<th>` / `<td>` that takes the tap itself,
 * which `min-height` cannot do either (measured 29px before AND after; see
 * `TAP_CELL_MD` in `lib/ui/tap-target.ts`).
 *
 * Needs its own branch for the same mechanical reason `TAP_SLOP_FIXED_MD` does:
 * `TAP_CONSTANT`'s trailing `\b` cannot hold between `TAP` and the `_` of
 * `_CELL`, so a correctly-sized header would otherwise report unfixed and the
 * "fix" would be to put a `TAP_MD` on it — the exact wrong constant the pass at
 * the bottom of this file rejects. Spelled literally for the `TAP_ROW_MD`
 * reason: only `_MD` exists.
 */
const TAP_CELL_CONSTANT = /\bTAP_CELL_MD\b/
const HAS_TAP = new RegExp(
  `${TAP_CONSTANT.source}|${TAP_SLOP_CONSTANT.source}|${TAP_ROW_CONSTANT.source}` +
    `|${TAP_CELL_CONSTANT.source}|${HAS_LITERAL_44.source}`,
)
// Two spellings, one meaning. `tap-ok: <why>` is a comment and is what most
// exceptions use. `data-tap-ok="<why>"` is an ATTRIBUTE, so it survives into
// the rendered DOM — which is what lets the WebKit smoke
// (e2e/tap-targets/phone-fields.spec.ts) honour the same exception this guard
// does, instead of re-reporting every deliberate exception at runtime. Both
// require a non-empty reason and both answer to `grep tap-ok`.
//
// 🚨 The comment half used to be `tap-ok:\s*\S`, which a bare `{/* tap-ok: *␘/}`
// SATISFIED: `\s*` ate the space and `\S` matched the `*` of the comment
// terminator. So the one property that makes opt-outs auditable — a reviewer
// greps `tap-ok` and reads the reasons — could be skipped by giving no reason
// at all. All 85 markers in the tree carry a real reason, so nothing had
// exploited it, but the rule was documented rather than enforced.
//
// `[^\S\n]*` is "spaces and tabs, not a newline", so the reason has to sit on
// the marker's own line instead of being satisfied by whatever code follows a
// dangling `tap-ok:`. The lookahead rules out the terminator itself. A reason
// may legitimately start with punctuation — one in the tree opens with a
// backtick — so this deliberately does not require `\w`.
//
// 🚨 This regex defines a marker's SHAPE — "the token, then a non-empty reason
// on its own line". It no longer decides PLACEMENT, and must not be used for
// it: run against a raw source line it also matches marker-shaped text inside a
// multi-line template literal, where JS never parsed a comment at all, and
// matching there suppresses a real finding. `reasonedMarkerLines` is the
// placement test; it asks the stripper what is a comment and applies this same
// non-empty-reason rule to what comes back.
const OPT_OUT =
  /tap-ok:[^\S\n]*(?!\*\/)\S|data-tap-ok\s*=\s*["'{]\s*[^"'}\s]/

// --- Form fields -----------------------------------------------------------
//
// Buttons and links are sized with `min-height`. Form fields mostly are too —
// but a native `<select>` is not, and that is why they get their own pass here
// rather than joining the `INTERACTIVE` regex above.
//
// In WebKit (iOS Safari) a `<select>` with `appearance: auto` ignores
// `min-height` outright and throws away its `padding`, leaving a ~23px control.
// Only `height` lands. So `min-h-[44px]` — the exact thing this guard accepts
// everywhere else — is a silent no-op on the one platform the portals are used
// from. A select must therefore reach 44px by `h-11` / `TAP_SELECT_*`, and
// `HAS_TAP` deliberately does NOT satisfy it. See `lib/ui/tap-target.ts`.
const FIELD = /<(input|select|textarea|Input|Textarea|SelectTrigger)\b/g
/**
 * Height-based 44px — the only thing that sizes a native `<select>`.
 *
 * The leading `(?<![\w-])` is load-bearing: with a plain `\b` this would match
 * the `h-11` inside `min-h-11`, and a select "fixed" with min-height would sail
 * through the one check that exists to catch it.
 */
const HAS_HEIGHT_44 = new RegExp(`${H_44.source}|${SIZE_44.source}`)
const TAP_SELECT_CONSTANT = /\bTAP_SELECT(_(SM|MD|LG|ALWAYS))?\b/
const HAS_SELECT_TAP = new RegExp(
  `${TAP_SELECT_CONSTANT.source}|${HAS_HEIGHT_44.source}`,
)
/**
 * `<Textarea>`'s own default is `min-h-16` (64px); anything ≥44px is fine.
 *
 * 🚨 Bounds are lookarounds, not `\b` — this had the SAME dead-branch bug that
 * `HAS_LITERAL_44` and `HAS_HEIGHT_44` were fixed for, and kept it after they
 * were: a trailing `\b` after the `]` of `min-h-[120px]` can never match, so
 * the entire arbitrary-value branch was unreachable. `min-h-[64px]` and
 * `min-h-[120px]` — both comfortably over 44px — were reported as offenders.
 * Only the bare-number forms ever worked. Caught by the unit test, not by a
 * failing run, because a matcher that under-matches here produces a false
 * POSITIVE and someone just "fixes" the file.
 *
 * `\d{3,}` is in the numeric branch too, so `min-h-240` passes the way
 * `min-h-[240px]` does. The 16-unit floor is deliberate and unchanged.
 */
const HAS_TEXTAREA_TAP =
  /(?<![\w-])min-h-(?:1[6-9]|[2-9]\d|\d{3,}|\[(?:4[4-9]|[5-9]\d|\d{3,})px\])(?![\w-])|(?<![\w-])field-sizing-content(?![\w-])/
/** A hidden input has no target to size. */
const IS_HIDDEN = /type\s*=\s*["']hidden["']/
/**
 * A visually-hidden checkbox/radio whose wrapping `<label>` is the real target
 * — the `CheckRow` idiom in `mcdonalds/inspection/new/SAInspectionSPForm.tsx`,
 * where the label is `px-4 py-3` (= exactly 44px) and the input is `sr-only`.
 * Sizing the input itself there would be meaningless.
 */
const IS_VISUALLY_HIDDEN = /\bsr-only\b/
/**
 * `display: none` via Tailwind's `hidden` class — the hidden file input every
 * "Attach a document" button triggers. `IS_HIDDEN` reads the HTML `type`
 * ATTRIBUTE and `IS_VISUALLY_HIDDEN` reads `sr-only`; neither matches a
 * `<input type="file" className="hidden">`, which renders no box at all.
 *
 * 🚨 The unhide guard is load-bearing and is the whole difficulty. `hidden`
 * paired with a responsive `md:block` is the DESKTOP-ONLY idiom — 45 markers in
 * this tree — and those elements DO render. Exempting them would convert the
 * largest legitimate opt-out cluster in the guard into a silent pass, which is
 * the "fix carries the same defect one level down" shape exactly. So the
 * exemption applies only when nothing ever unhides it. The lookbehind rejects
 * the `hidden` inside `md:hidden` for the same reason.
 */
const UNHIDES_AT_BREAKPOINT =
  /\b(?:sm|md|lg|xl|2xl):(?:block|flex|grid|inline|inline-block|inline-flex|inline-grid|table|table-cell|contents|flow-root)(?![\w-])/
const IS_DISPLAY_NONE = (cls) =>
  /(?<![\w:-])hidden(?![\w-])/.test(cls) && !UNHIDES_AT_BREAKPOINT.test(cls)

/**
 * File-local class constants (`const inputCls = 'w-full … px-3 py-2'`), so a
 * `className={inputCls}` tag is judged by what `inputCls` actually contains.
 *
 * This is the dominant idiom in the portal forms — a dozen files declare one
 * `inputCls` and spread it across every field — so a guard that only read the
 * literal text of each tag would report every one of them as unfixed, and then
 * report them as fixed only once someone had copied the classes inline.
 *
 * Three RHS shapes are read: a string literal (plus its `+` continuations), a
 * `cn()`-family call, and — since a ternary of two `cn()` calls left a file
 * PERMANENTLY red — a conditional choosing between either of those. See
 * `readTernaryClassExpr` for why that last one is about positive-control
 * integrity rather than about false reds.
 */
function localClassConsts(src, notes) {
  const map = new Map()
  const re = /\bconst\s+([A-Za-z_$][\w$]*)\s*=\s*/g
  let m
  while ((m = re.exec(src)) !== null) {
    const at = m.index + m[0].length
    // A literal or a merge-helper call is the RHS itself…
    const direct = readClassExpr(src, at, 0)
    if (direct) {
      map.set(m[1], direct.text)
      // …which can still BE a conditional, parenthesised: `const x = (a ? … : …)`.
      // Recording its branches here as well is not tidiness — the union rule
      // applies to it either way, so a warning that skipped this path would be
      // silent on exactly the shape someone writes when they wrap a long one.
      if (notes && direct.branches) {
        notes.ternary ??= new Map()
        notes.ternary.set(m[1], direct.branches)
      }
      continue
    }
    // …otherwise the RHS may be a ternary CHOOSING between them. Record the
    // branches separately: the union is what the matchers read, and `notes`
    // is what lets the guard say so out loud when the branches DISAGREE.
    const tern = readTernaryClassExpr(src, at, 0)
    if (tern) {
      map.set(m[1], tern.text)
      if (notes && tern.branches) {
        notes.ternary ??= new Map()
        notes.ternary.set(m[1], tern.branches)
      }
    }
  }

  // A branch that is a bare IDENTIFIER resolves to that identifier NAME (see
  // readClassExpr), which is the right answer when the name is a TAP_* constant
  // and the WRONG one when it is another file-local class const. Measured:
  //
  //   const COMPACT   = `… ${TAP_ALWAYS}`
  //   const PROMINENT = `… ${TAP_ALWAYS}`
  //   const base = variant === 'prominent' ? PROMINENT : COMPACT
  //   <a className={base}>
  //
  // bound `base` to the text "PROMINENT COMPACT", which carries no TAP_* for
  // HAS_TAP to match, so a correctly-sized <a> reported UNFIXED. That is a
  // FALSE RED, and it is the same "unfalsifiable red" family as the
  // ternary-of-cn() shape — a file red whether or not the constant is there,
  // which makes the delete-and-restore positive control on it prove nothing.
  // It cost a real restructure of components/training/CertificateLink.tsx
  // before it was diagnosed.
  //
  // So resolve a recorded const NAME to its own recorded text, to a fixed
  // point. Bounded and self-skipping: a cycle (`const a = x ? b : b`,
  // `const b = x ? a : a`) must not spin, and the cap is what guarantees it.
  // `const TAP = TAP_LG` is unaffected — a bare identifier is refused at
  // depth 0, so an alias never enters this map to begin with.
  for (let pass = 0; pass < 4; pass++) {
    let changed = false
    for (const [name, text] of map) {
      const next = text.replace(/[A-Za-z_$][\w$]*/g, (id) =>
        id !== name && map.has(id) ? map.get(id) : id,
      )
      if (next !== text) {
        map.set(name, next)
        changed = true
      }
    }
    if (notes?.ternary) {
      for (const [name, branches] of notes.ternary) {
        notes.ternary.set(
          name,
          branches.map((b) =>
            b.replace(/[A-Za-z_$][\w$]*/g, (id) => (id !== name && map.has(id) ? map.get(id) : id)),
          ),
        )
      }
    }
    if (!changed) break
  }
  return map
}

/** Continuation characters that can legally START a wrapped expression line. */
const CONTINUES_EXPR = '?:.+&|)]}'

/**
 * Index of the top-level `?` of a conditional whose RHS begins at `at`, or -1.
 *
 * Bounded on purpose. An unbounded forward scan would happily find the `?` of
 * an unrelated statement forty lines down and then bind THIS constant to THAT
 * statement's branches — a fail-OPEN, which is the direction that hides real
 * defects. So the scan stops at the first thing that cannot be inside a
 * conditional's test: a depth-0 `;`, a closer that unbalances the enclosing
 * expression, or a newline whose next line does not begin with a continuation
 * character (a wrapped ternary always continues with `?` or `:`).
 */
function topLevelQuestion(src, at) {
  const LIMIT = 1200
  let depth = 0
  let quote = null
  for (let i = at; i < src.length && i - at < LIMIT; i++) {
    const c = src[i]
    if (quote) {
      if (c === '\\') { i++; continue }
      if (c === quote) quote = null
      continue
    }
    if (c === '"' || c === "'" || c === '`') { quote = c; continue }
    if (c === '(' || c === '[' || c === '{') { depth++; continue }
    if (c === ')' || c === ']' || c === '}') {
      if (--depth < 0) return -1
      continue
    }
    if (depth > 0) continue
    if (c === ';' || c === ',') return -1
    if (c === '\n') {
      let k = i + 1
      while (k < src.length && /\s/.test(src[k])) k++
      if (k >= src.length) return -1
      // `a\n  ? x : y` continues; `a\n  const b = …` is a new statement.
      if (!CONTINUES_EXPR.includes(src[k])) return -1
      continue
    }
    if (c === '?') {
      // `?.` is optional chaining and `??` is nullish coalescing — neither
      // opens a conditional, and both appear constantly in a className test.
      if (src[i + 1] === '.' || src[i + 1] === '?') { i++; continue }
      if (src[i - 1] === '?') continue
      return i
    }
  }
  return -1
}

/**
 * `cond ? cn('…', TAP_ALWAYS) : cn('…', TAP_ALWAYS)` — the RHS that CHOOSES
 * between two class expressions, at `at`. Returns the UNION of both branches.
 *
 * The union is the right answer for the question these matchers actually ask,
 * which is "is a tap constant present in this file's class expression", not
 * "which branch renders". The cost of that choice is that a one-sided ternary
 * (`cond ? cn('…', TAP_MD) : cn('…')`) reads as fixed — a deliberate trade,
 * because the alternative is what this replaced: capturing NOTHING, so the tag
 * read as bare and the file reported red **whether or not the constant was
 * there**. That is worse than a wrong answer — it is an unfalsifiable one, and
 * it makes the delete-and-restore positive control on such a file meaningless
 * (identical output in both directions).
 *
 * Both branches must parse as a class expression or nothing is recorded, which
 * keeps the old fail-CLOSED behaviour for every shape this still cannot read.
 */
function readTernaryClassExpr(src, at, depth) {
  if (depth > 4) return null
  const q = topLevelQuestion(src, at)
  if (q === -1) return null

  const cons = readClassExpr(src, skipSpace(src, q + 1), depth + 1)
  if (!cons) return null

  const colon = skipSpace(src, cons.end)
  if (src[colon] !== ':') return null

  const altAt = skipSpace(src, colon + 1)
  // A nested `a ? x : b ? y : z` — the alternate is itself a conditional.
  const alt = readTernaryClassExpr(src, altAt, depth + 1) || readClassExpr(src, altAt, depth + 1)
  if (!alt) return null

  // Flattened, so a nested `a ? x : b ? y : z` reports three branches rather
  // than "x" and "the union of y and z" — the caller asks whether EVERY branch
  // carries a constant, and a nested one that does not must be visible.
  const branches = [...(cons.branches ?? [cons.text]), ...(alt.branches ?? [alt.text])]
  return { text: branches.join(' '), end: alt.end, branches }
}

/** First index at or after `i` that is not whitespace. */
function skipSpace(src, i) {
  let k = i
  while (k < src.length && /\s/.test(src[k])) k++
  return k
}

/**
 * One class expression at `at`: a string literal, a `cn()`-family call, a bare
 * identifier (only inside a conditional — see below), or a parenthesised one of
 * those; plus any `+`-concatenated continuations. Returns `{ text, end }`, or
 * null when the shape is not readable.
 *
 * `depth === 0` is the RHS of the `const` itself, where a bare identifier is
 * NOT accepted: `const TAP = TAP_LG` is a documented file-local alias and
 * binding it here would change what the wrong-constant pass sees. Inside a
 * conditional (`depth > 0`) an identifier IS accepted, for the same reason the
 * `+ TAP_MD` continuation below records the identifier's own name — `HAS_TAP`
 * matches on the constant's NAME, so the name is the useful text.
 */
function readClassExpr(src, at, depth) {
  const q = src[at]
  let text = null
  let end = at
  let branches = null

  if (q === "'" || q === '"' || q === '`') {
    // `const inputCls = '…'` — the original, and still the common case.
    const lit = /^(['"`])((?:\\.|(?!\1)[\s\S])*)\1/.exec(src.slice(at))
    if (!lit) return null
    text = lit[2]
    end = at + lit[0].length
  } else {
    // `const buttonCls = cn('…', TAP_MD, cond ? '…' : '…', override)` — the
    // merge-helper form. Without this the guard reads the tag as bare, which is
    // how `SearchableSelect`'s trigger reported unfixed the moment it started
    // composing its classes through `cn` instead of a template literal. Capture
    // the whole balanced call and test its text: a `TAP_*` constant passed as an
    // argument is exactly as real as one interpolated into a string.
    const call = /^(cn|clsx|twMerge|classNames)\s*\(/.exec(src.slice(at))
    if (call) {
      const open = at + call[0].length - 1
      const close = matchingParen(src, open)
      if (close === -1) return null
      text = src.slice(open + 1, close)
      end = close + 1
    } else if (q === '(') {
      // `(cond ? cn(…) : cn(…))` — a parenthesised branch.
      const close = matchingParen(src, at)
      if (close === -1) return null
      const inner = skipSpace(src, at + 1)
      const got = readTernaryClassExpr(src, inner, depth + 1) || readClassExpr(src, inner, depth)
      if (!got) return null
      text = got.text
      branches = got.branches ?? null
      end = close + 1
    } else if (depth > 0) {
      const ident = /^[A-Za-z_$][\w$]*/.exec(src.slice(at))
      // Not a call — `cond ? cn(…) : other(x)` must stay unreadable.
      if (!ident || src[skipSpace(src, at + ident[0].length)] === '(') return null
      text = ident[0]
      end = at + ident[0].length
    } else {
      return null
    }
  }

  // …and its `+`-concatenated continuations: `const base = '…' + TAP_MD`.
  // Appending the IDENTIFIER's own text is the point — `HAS_TAP` matches on
  // the constant's name, so `+ TAP_MD` reads exactly like an interpolated
  // `${TAP_MD}`. Without this, splitting a class string across a `+` (which
  // is what happens the moment one gets long enough to wrap) drops the
  // whole tail and the tag reports unfixed.
  for (;;) {
    const cont = /^\s*\+\s*(?:(['"`])((?:\\.|(?!\1)[\s\S])*)\1|([A-Za-z_$][\w$]*))/.exec(
      src.slice(end),
    )
    if (!cont) break
    text += ' ' + (cont[2] ?? cont[3])
    end += cont[0].length
    // The continuation belongs to the whole expression, not to one branch, so
    // the recorded branch texts are no longer complete. Drop them rather than
    // report a per-branch verdict on a partial string.
    branches = null
  }

  return branches ? { text, end, branches } : { text, end }
}

/** Index of the `)` that closes the `(` at `open`, or -1. Quote-aware. */
function matchingParen(src, open) {
  let depth = 0
  let quote = null
  for (let i = open; i < src.length; i++) {
    const c = src[i]
    if (quote) {
      if (c === '\\') { i++; continue }
      if (c === quote) quote = null
      continue
    }
    if (c === '"' || c === "'" || c === '`') { quote = c; continue }
    if (c === '(') depth++
    else if (c === ')' && --depth === 0) return i
  }
  return -1
}

/** Append the contents of any file-local class constant the tag references. */
function expandTag(tag, consts, used) {
  let out = tag
  // 🚨 Look for the constant's NAME outside quoted attribute values only. A
  // bare `\b${name}\b` over the raw tag matched the name anywhere, including
  // inside a string: a file-local `const active = cn('…', TAP_ALWAYS)` was
  // pulled in by an unrelated `<button className="p-1" data-state="active">`,
  // whose 36px target then read as sized. Measured as a fail-open.
  //
  // Backticks are deliberately NOT blanked — a template literal className is
  // exactly where a constant reference legitimately lives (`${base} p-2`).
  const scan = tag.replace(/(["'])(?:\\.|(?!\1)[^\\])*\1/g, (m) => ' '.repeat(m.length))
  for (const [name, value] of consts) {
    if (new RegExp(`\\b${name}\\b`).test(scan)) {
      out += ' ' + value
      // The optional `used` set is how a caller asks "which constant carried
      // this tag" — needed to attribute a one-sided ternary to the right tag.
      if (used) used.add(name)
    }
  }
  return out
}

/**
 * A class constant whose ternary branches DISAGREE about carrying a tap
 * constant — `cond ? cn('…', TAP_MD) : cn('…')`. `localClassConsts` answers the
 * union, so the tag passes; on the branch that has no constant the control is
 * still 36px. It is a small, deliberate fail-open (see `readTernaryClassExpr`),
 * and this is what stops it being a SILENT one.
 *
 * Deliberately not an error: a branch may legitimately carry no size — the
 * `sr-only` half of a checkbox whose label is the real target, or a branch that
 * renders no box at all. Naming it is the whole point; judging it is not.
 */
function lopsidedTernary(branches) {
  if (!branches || branches.length < 2) return false
  return branches.some((b) => HAS_TAP.test(b)) && !branches.every((b) => HAS_TAP.test(b))
}
/** How far above a tag an opt-out comment may sit (a tag is often preceded by
 *  a multi-line explanatory comment, and the marker belongs at its end). */
const OPT_OUT_LOOKBACK = 4

/**
 * Does the quote at `i` open a JS string, or is it an apostrophe in JSX text?
 *
 * A string literal only ever begins where an expression may begin, so look at
 * the previous non-space character: `=`, `(`, `,`, `[`, `{`, `:`, `?`, `+`,
 * `&`, `|`, `;`, `>`, `!`, `=`, or start-of-file. In JSX text an apostrophe is
 * preceded by a letter — `couldn't`, `McDonald's` — which none of those match,
 * so prose is left alone. Getting this wrong in the other direction (treating
 * JSX prose as a string) would hide markup, which is why `assertStripSane`
 * below exists as a backstop.
 */
function opensString(src, i) {
  let k = i - 1
  while (k >= 0 && /\s/.test(src[k])) k--
  if (k < 0) return true
  return '=(,[{:?+&|;>!*'.includes(src[k])
}

/**
 * Blank out comments while preserving every byte offset and newline, so a
 * `<button>` mentioned in prose (AdminNotificationBell explains why its row
 * "can't nest interactive children") is not read as markup.
 *
 * 🚨 String-aware, and it has to be. The naive version scanned for `/*` in the
 * raw bytes — which meant `accept='image/*'` opened a block comment that never
 * closed, blanking every line below it. `PhotoInput.tsx` lost all four of its
 * fields that way, and `accept="image/*"` / `accept="application/*"` appear in
 * a dozen portal forms. `//` inside a URL is the same failure. The bug is
 * invisible from the outside: the guard prints its cheerful ✔ having read half
 * the file as whitespace.
 */
function stripComments(src, report) {
  const out = src.split('')
  let i = 0
  while (i < src.length) {
    const c = src[i]
    if ((c === '"' || c === "'" || c === '`') && opensString(src, i)) {
      // Skip the literal wholesale — a `/*` or `//` inside it is not a comment.
      i++
      while (i < src.length) {
        if (src[i] === '\\') { i += 2; continue }
        if (src[i] === c) { i++; break }
        i++
      }
      continue
    }
    const two = src.slice(i, i + 2)
    if (two === '/*') {
      const end = src.indexOf('*/', i + 2)
      // 🚨 A `/*` with no `*/` after it blanks the rest of the file, and valid
      // TypeScript never contains one — so if this branch is reached, something
      // that is NOT a comment was read as one. That is the `accept="image/*"`
      // bug exactly, and unlike the tag-count heuristic below it is a signal
      // with no false positives: measured over all 1,861 `.tsx` + `.ts` files,
      // the string-aware scan finds ZERO and a string-blind one finds 17.
      // (The heuristic could not see those 17 — today's runaways happen to find
      // a later `*/` and eat only one or two tags each, well under its
      // half-the-file threshold. It stays as the backstop for a mis-strip that
      // is bounded; this catches the unbounded one.)
      if (end === -1 && report) report.unterminated = (report.unterminated ?? 0) + 1
      const stop = end === -1 ? src.length : end + 2
      for (let k = i; k < stop; k++) if (out[k] !== '\n') out[k] = ' '
      if (report) (report.spans ??= []).push([i, stop])
      i = stop
    } else if (two === '//') {
      let k = i
      while (k < src.length && src[k] !== '\n') { out[k] = ' '; k++ }
      if (report) (report.spans ??= []).push([i, k])
      i = k
    } else {
      i++
    }
  }
  return out.join('')
}

/** Tags the guard is about to look for — used only by the sanity backstop. */
const ANY_TAG =
  /<(button|a|Link|MenuLink|Button|input|select|textarea|Input|Textarea|SelectTrigger)\b/g

/**
 * A deliberately dumb second stripper, used ONLY to build the backstop's
 * denominator — it blanks a line only when the WHOLE line is a comment.
 *
 * It is not string-aware and does not need to be: the bug class the backstop
 * exists for (`accept="image/*"` opening a block comment that never closes)
 * lives in the middle of a line of markup, and no line of markup ever *starts*
 * with `//`, `/*` or `{/*`. So this one is immune to it by construction, which
 * is exactly what makes it usable as the reference the real stripper is
 * measured against.
 */
function stripWholeLineComments(src) {
  let inBlock = false
  return src
    .split('\n')
    .map((line) => {
      const t = line.trim()
      if (inBlock) {
        if (/\*\/\}?$/.test(t)) inBlock = false
        return ''
      }
      if (t.startsWith('//')) return ''
      if (t.startsWith('/*') || t.startsWith('{/*')) {
        if (!/\*\/\}?$/.test(t)) inBlock = true
        return ''
      }
      return line
    })
    .join('\n')
}

/**
 * Backstop for `stripComments`: a mis-detected comment start is silent, and
 * silence is the one failure mode this whole guard cannot tolerate — it
 * reports ✔ on a file it never read.
 *
 * Losing most of a file's CODE tags means the stripper ate live code, so fail
 * loudly and name the file rather than pass.
 *
 * 🚨 "Code tags", not "tags", and the distinction is what makes this usable.
 * The first version counted `raw`'s tags, so a file whose header comment
 * *explains* the markup it replaced — `deployment/expiring-files/
 * ChasePackButton.tsx` opens with three paragraphs on why the bulk pack stopped
 * being an `<a target="_blank">` and became a fetch handing a blob to a
 * synthetic `<a download>` — counted 4 tags, correctly stripped 3 of them as
 * the prose they are, and tripped a guard that had done its job perfectly. The
 * denominator has to be the tags the stripper is *supposed to keep*, which is
 * what `stripWholeLineComments` measures. A file can now mention as much markup
 * in prose as it likes; what it cannot do is lose the markup it renders.
 */
function assertStripSane(file, raw, stripped, report) {
  // The precise arm, checked first because it names the cause instead of the
  // symptom. See the `end === -1` branch in stripComments.
  if (report?.unterminated) {
    console.error(
      `✖ ${file}: a block comment is never closed — the stripper blanked from\n` +
        '  the unclosed `/*` to the end of the file. Valid TypeScript has no\n' +
        '  such comment, so something that is NOT a comment was read as one (a\n' +
        '  `/*` inside a string literal, e.g. `accept="image/*"`, is the classic\n' +
        '  one). Fix stripComments in scripts/lib/tap-target-matchers.mjs; do\n' +
        '  NOT silence this, the guard is blind to the rest of the file.',
    )
    process.exit(1)
  }
  const before = (stripWholeLineComments(raw).match(ANY_TAG) ?? []).length
  const after = (stripped.match(ANY_TAG) ?? []).length
  if (before >= 4 && after < before / 2) {
    console.error(
      `✖ ${file}: the comment stripper swallowed ${before - after} of ${before} JSX tags.\n` +
        '  That is not prose — something in this file is being mis-read as a\n' +
        "  comment start (a `/*` or `//` inside a string literal is the usual\n" +
        '  cause). Fix stripComments in scripts/check-shell-tap-targets.mjs;\n' +
        '  do NOT silence this, the guard is blind to the rest of the file.',
    )
    process.exit(1)
  }
}

/**
 * Return the full text of the opening tag that starts at `start`, tracking
 * quotes and brace depth so a `>` inside a string or a `{…}` expression does
 * not end it early.
 */
function readOpeningTag(src, start) {
  let depth = 0
  let quote = null
  for (let i = start; i < src.length; i++) {
    const c = src[i]
    if (quote) {
      if (c === '\\') { i++; continue }
      if (c === quote) quote = null
      continue
    }
    if (c === '"' || c === "'" || c === '`') { quote = c; continue }
    if (c === '{') depth++
    else if (c === '}') depth--
    else if (c === '>' && depth === 0) return src.slice(start, i + 1)
  }
  return src.slice(start)
}

// ---------------------------------------------------------------------------
// The second question: is the constant the RIGHT one for this element?
// ---------------------------------------------------------------------------
//
// Everything above answers "is a TAP_* present". That is deliberately all the
// tag passes ask, and it is not enough — every one of these has shipped, or
// nearly shipped, a fix that satisfied the guard and left the control BROKEN:
//
//   * `TAP_MD` on a native <select>. WebKit ignores `min-height` on a select
//     and discards its padding with it, so the "fixed" control measures ~23px
//     on an iPhone — SMALLER than the 36px it started at — while Chromium, a
//     desktop screenshot and getBoundingClientRect all report a clean 44px.
//   * `TAP_MD` on an <a>. A non-replaced INLINE box ignores min-height
//     outright; measured 18.84px. It needs `inline-flex items-center` (or any
//     other box) before the constant means anything.
//   * `TAP_MD` on a <th> / <td> that takes the tap itself — a sortable header.
//     A min-height does not reach a table-cell either: measured in WebKit at
//     390 against a real <table>, 29px before and 29px after, while `h-11`
//     takes the same cell to 45px. This one had SHIPPED — #1025 sized three
//     sortable headers in non-conforming-tags/ with TAP_MD and moved them by
//     zero pixels. `TAP_CELL_MD` is the constant that lands, and it is spelled
//     with `h-` for exactly the reason `TAP_ROW_MD` already spells its floor
//     `[&>td]:h-11`.
//   * a constant that does not exist (`TAP_ROW_SM`) or is used without being
//     imported. Both interpolate to `undefined`, emit no CSS at all, and still
//     satisfy `HAS_TAP` — because `HAS_TAP` reads the class STRING.
//
// A wrong constant is worse than a missing one: the missing one is red.

/** Any of the min-height families — the ones a <select> must NOT take.
 *
 *  🚨 Widened in lockstep with HAS_LITERAL_44, and that lockstep is the point.
 *  Teaching the "is it 44px" question to read `min-h-12` without teaching THIS
 *  question the same spelling would move a select/cell/inline-box from a false
 *  RED to a silent PASS — the fix carrying the same defect one level down,
 *  which is the recurring way this family of guards has broken. */
const MIN_HEIGHT_TAP = new RegExp(
  `\\bTAP(?:_ICON)?(?:_ALWAYS|_SM|_MD|_LG)?\\b|${MIN_H_44.source}`,
)
/** The select family — `height`, the only thing WebKit honours on a select. */
const SELECT_HEIGHT_TAP = new RegExp(
  `\\bTAP_SELECT_(?:ALWAYS|SM|MD|LG)\\b|${H_44.source}|${SIZE_44.source}`,
)
/**
 * The table-cell family — `height`, which the table layout algorithm treats as
 * a MINIMUM, unlike `min-height` which it ignores.
 *
 * 🚨 Spelled literally, with no `(?:SM|MD|LG)` alternation: `TAP_CELL_SM` does
 * not exist, and a regex that accepted it would pass `undefined` — no CSS at
 * all — which is the failure this whole pass is here to catch. Same discipline
 * as TAP_ROW_CONSTANT. `[&>td]:h-11` is here because a `<td>` whose parent
 * `<tr>` carries `TAP_ROW_MD` is already floored by it.
 */
const CELL_HEIGHT_TAP = new RegExp(
  `\\bTAP_CELL_MD\\b|${H_44.source}|${SIZE_44.source}|\\[&>td\\]:h-11`,
)
/**
 * The table-ROW family — the mirror of CELL_HEIGHT_TAP one level up, and the
 * arm the cell pass was missing. A `<tr>`'s height is decided by its cells, so
 * `min-height` on the row is advisory and does nothing at all: measured in
 * WebKit at 390 against a real `<table>`, `ManhoursDeviationView`'s SA subtotal
 * row is **37.5px bare, 37.5px with `TAP_MD`, 44px with `TAP_ROW_MD`**
 * (harness `e2e/tap-targets/reports-slice-probe.mjs`). That is the same
 * measurement that made `TAP_CELL_MD` exist, one element out — and without
 * this arm a `<tr onClick>` "fixed" with `TAP_MD` satisfies `HAS_TAP`, reads
 * green, and moves nothing, which is exactly the shape #1025 shipped three of.
 *
 * 🚨 Literal, no `(?:SM|MD|LG)` alternation, same discipline as
 * TAP_CELL_CONSTANT: `TAP_ROW_SM` does not exist and would interpolate to
 * `undefined` — no CSS — which is the failure this pass is here to catch.
 */
const ROW_HEIGHT_TAP = /\bTAP_ROW_MD\b|\[&>td\]:h-11/
/**
 * Every size spelling that a non-replaced INLINE box ignores — which is all of
 * them: `min-height`, `height` and `size` alike do nothing to an `<a>` that has
 * not been given a box. The inline-box pass used to test only the `TAP_*`
 * min-height names, so once HAS_LITERAL_44 learned to read `h-14` / `min-h-12`
 * a boxless `<a>` carrying one would have passed in SILENCE. Same lockstep rule
 * as MIN_HEIGHT_TAP above.
 */
const INLINE_INEFFECTIVE_SIZE = new RegExp(
  `\\bTAP(?:_ICON)?_(?:ALWAYS|SM|MD|LG)\\b|${MIN_H_44.source}|${H_44.source}|${SIZE_44.source}`,
)
/** Anything that takes an inline box out of the inline formatting context. */
const HAS_BOX =
  /\b(?:inline-flex|flex|grid|block|inline-block|inline-grid|absolute|fixed|table-cell)\b/
/** Every TAP identifier actually referenced (run over comment-STRIPPED source:
 *  a constant named in a docblock is prose, not a reference). */
// --- The phone-reachable queue-column pass ---------------------------------
//
// PR #1086 found five `tap-ok:` markers that were not exceptions at all: they
// were assertions of fact, and the fact was wrong. Each said some form of
// "never rendered below md — this is the desktop table", about a `<td>` on a
// QueuePageShell page. QueuePageShell's desktop table is NOT an unconditional
// `hidden md:block`: `StatusSection` hides it below `md` only while
// `mobileView === 'card'`, and a page that sets `mobileViewToggle` or
// `desktopCardView` renders a Cards/Table switch a phone can use to put the
// dense table on screen — persisted per device in localStorage, so it survives
// a reload. The shell's own comment calls that toggle "the single way a phone
// reaches the table view at all".
//
// A reviewer cannot catch this by reading the marker, because the marker reads
// as a perfectly ordinary density exception; catching it means opening the
// client file two directories away and checking two boolean flags. That is
// exactly the shape of thing a guard should own.
//
// So: in a file that supplies a `ColumnDef` / `mobileFields` render to a page
// setting either flag, a `tap-ok:` may NOT justify itself with a breakpoint
// reachability claim. The density trade-off ("this row must not grow") is
// still a legitimate reason and is deliberately not matched here — what is
// rejected is the claim that a phone cannot reach the element, because on
// these pages it can.

/** The two `QueuePageConfig` flags that put the dense table within a phone's
 *  reach. Either one is enough: `mobileViewToggle` shows the Cards/Table
 *  switch below `md`, `desktopCardView` shows it at every size. */
const QUEUE_VIEW_FLAG = /\b(?:mobileViewToggle|desktopCardView)\s*:\s*true\b/

/** A file that DECLARES queue-shell column or mobile-card content. Paired in
 *  the guard with "and it imports the queue-page types module", which is what
 *  separates these from the identically-named CSV `ColumnDef` in
 *  `lib/dashboard/csv-export`. */
const QUEUE_COLUMN_DECL = /\bColumnDef<|\bMobileFieldsConfig</

/** Every module specifier a file imports (or re-exports) from, including the
 *  dynamic form. Run it over the COMMENT-STRIPPED source: a commented-out
 *  import must not add an edge. */
const IMPORT_FROM = /\bfrom\s*['"]([^'"]+)['"]|\bimport\s*\(\s*['"]([^'"]+)['"]\s*\)/g

/**
 * A `tap-ok:` reason that excuses the control by claiming a phone never
 * reaches it.
 *
 * 🚨 The polarity here is the thing to keep straight, and it is the opposite
 * of every other matcher in this file. Everywhere else a matcher that goes
 * blind reports a control as UNFIXED — noisy, but safe. Here a matcher that
 * goes blind reports a false claim as ABSENT, which is the fail-open: the
 * marker keeps suppressing a real 36px control and the run stays green. The
 * unit test therefore runs each row three ways (the reason IS seen / a
 * density-only reason is NOT / a real claim after it is still caught), the
 * same table shape `view-invoker-matchers.test.ts` uses.
 *
 * Matched, in order:
 *   - "desktop-only" / "desktop only" / "desk-only";
 *   - "no phone layout" / "no mobile layout";
 *   - a negated render verb followed, within one clause, by "below <bp>",
 *     "on a phone/mobile", or a bare "there" (the #1086 spelling was
 *     "this render is never reached there");
 *   - a breakpoint-gated wrapper written out as a class — `hidden md:block`
 *     and friends — which is the mechanism the claim leans on;
 *   - "the md:block desktop table", the #1086 spelling of the same mechanism.
 *
 * Deliberately NOT matched: "dense <td> — the row must not grow", the density
 * trade-off. It is a real reason on these pages, and it is a DIFFERENT reason.
 */
const PHONE_REACHABILITY_CLAIM = new RegExp(
  [
    /desk(?:top)?[\s-]only/,
    /no (?:phone|mobile) layout/,
    /(?:never|not|isn't|aren't|is not|are not)\s+(?:rendered|reached|shown|displayed|visible|present)\b[^.;]{0,80}?(?:below (?:the )?(?:sm|md|lg|xl)\b|on (?:a )?(?:phone|mobile)|there\b)/,
    /\bhidden\s+(?:sm|md|lg|xl):(?:block|flex|grid|table|inline)/,
    /\b(?:sm|md|lg|xl):block desktop\b/,
  ]
    .map((r) => r.source)
    .join('|'),
  'i',
)

/** `data-tap-ok="<why>"` — the attribute spelling of the marker, which lives
 *  in a string literal and so is NOT a comment. `OPT_OUT` accepts both
 *  spellings; this pass has to read both too, or the attribute form is a hole
 *  in it. */
const DATA_TAP_OK =
  /data-tap-ok\s*=\s*(?:"([^"]*)"|'([^']*)'|\{\s*['"]([^'"]*)['"]\s*\})/g

/** Strip comment furniture — line-comment slashes, a leading star on a
 *  continuation line, a trailing block-comment terminator — off a reason that may
 *  run over several lines, and flatten it to one line. */
function cleanReason(text) {
  return text
    .replace(/\*+\/\s*\}?\s*$/, ' ')
    .split('\n')
    .map((l) => l.replace(/^\s*(?:\/\/+|\*+|\/\*+)\s?/, ''))
    .join(' ')
    .replace(/\s+/g, ' ')
    .trim()
}

/**
 * Every `tap-ok:` marker in a file, with its FULL reason text.
 *
 * 🚨 This is the mirror of `OPT_OUT`, and the two have to stay in lockstep: a
 * marker `OPT_OUT` honours but this cannot read is a suppression this pass
 * cannot judge — silently. So it does not re-implement "what is a comment".
 * It reads the spans `stripComments` recorded while blanking them, which means
 * every syntax the stripper handles — a line comment, a block comment, a
 * JSX-braced block comment, a marker
 * inside an opening tag) is handled here by construction, and the string-
 * awareness that keeps `accept="image/*"` from opening a comment is inherited
 * rather than duplicated.
 *
 * Consecutive `//` lines are ONE reason: the stripper emits a span per line,
 * and #1086's markers put the load-bearing sentence on the second and third
 * ("...the row must not grow. Never rendered below md: ..."). Spans are merged
 * across a gap that is whitespace with at most one newline in it — a blank
 * line ends the block, so an unrelated comment paragraph below is not annexed.
 * Within a merged block each `tap-ok:` owns the text up to the next one, so
 * two adjacent markers do not inherit each other's reasons.
 */
function tapOkMarkers(raw, src, spans) {
  const out = []
  const lineOf = (idx) => raw.slice(0, idx).split('\n').length

  const merged = []
  for (const [start, end] of [...(spans ?? [])].sort((a, b) => a[0] - b[0])) {
    const prev = merged[merged.length - 1]
    if (prev) {
      const gap = raw.slice(prev[1], start)
      if (/^\s*$/.test(gap) && (gap.match(/\n/g) ?? []).length <= 1) {
        prev[1] = end
        continue
      }
    }
    merged.push([start, end])
  }
  for (const [start, end] of merged) {
    const text = raw.slice(start, end)
    const at = [...text.matchAll(/tap-ok:/g)].map((m) => m.index)
    for (let i = 0; i < at.length; i++) {
      const stop = i + 1 < at.length ? at[i + 1] : text.length
      out.push({ line: lineOf(start + at[i]), reason: cleanReason(text.slice(at[i], stop)) })
    }
  }

  DATA_TAP_OK.lastIndex = 0
  for (const m of src.matchAll(DATA_TAP_OK)) {
    out.push({ line: lineOf(m.index), reason: 'tap-ok: ' + (m[1] ?? m[2] ?? m[3] ?? '') })
  }
  return out.sort((a, b) => a.line - b.line)
}

/** Repo-relative path arithmetic, so the import graph needs no `node:path`
 *  and stays unit-testable against a plain set of file names. */
function normalizeRelative(p) {
  const parts = []
  for (const seg of p.split('/')) {
    if (seg === '' || seg === '.') continue
    if (seg === '..') parts.pop()
    else parts.push(seg)
  }
  return parts.join('/')
}

/**
 * Resolve one module specifier to a repo file, or null.
 *
 * Only `@/` (the tsconfig alias for the repo root) and relative specifiers can
 * resolve — a bare `react` is not a file in this tree. `exists` is passed in
 * rather than hitting the filesystem so the unit test can drive it.
 */
function resolveImportSpec(spec, fromFile, exists) {
  let base
  if (spec.startsWith('@/')) base = spec.slice(2)
  else if (spec.startsWith('./') || spec.startsWith('../')) {
    base = normalizeRelative(fromFile.slice(0, fromFile.lastIndexOf('/')) + '/' + spec)
  } else return null
  for (const cand of [base + '.tsx', base + '.ts', base + '/index.tsx', base + '/index.ts']) {
    if (exists(cand)) return cand
  }
  return null
}

/**
 * The LINES of a file that carry a real, reasoned opt-out marker.
 *
 * 🚨 This exists because `OPT_OUT` alone answers the wrong question. It is a
 * regex run against a RAW source line, so it asks "does this LOOK like a
 * marker", not "would JS have parsed this as a comment at all" — and those two
 * differ wherever the language has a literal that spans lines. A
 * `// tap-ok: …` written inside a multi-line template literal is not a comment;
 * it is string content, and matching it there SUPPRESSES a real finding under a
 * green run. That is the fail-open direction, and it is the same bug that
 * shipped in `check-employee-column-reads.mjs` (#1084), where two markers
 * inside a `.select(\`…\`)` template silenced the guard AND broke the queries.
 *
 * There is no live instance in this tree today — the raw-vs-extracted
 * cross-check is the proof — but "no instance today" is not a fix, and this is
 * the marker syntax a sweep reaches for most often.
 *
 * The fix is the one the #1084 family generalises to: **do not re-decide what a
 * comment is — ask the stripper.** `tapOkMarkers` already reads the spans
 * `stripComments` recorded while blanking them, so a marker inside a template
 * is not among them, and every comment syntax the stripper handles is inherited
 * rather than duplicated. `OPT_OUT`'s remaining job is the one it is good at:
 * requiring a non-empty reason. Both spellings keep that requirement here —
 * a bare `{/* tap-ok: *␘/}` or a `data-tap-ok=""` is still not an opt-out.
 *
 * Returns a Set of 1-based line numbers so the caller can keep expressing
 * placement in lines (the lookback window, the extent of an opening tag).
 */
function reasonedMarkerLines(raw, src, spans) {
  const out = new Set()
  for (const mk of tapOkMarkers(raw, src, spans)) {
    // Every reason `tapOkMarkers` returns starts with the marker token itself;
    // what has to be non-empty is whatever follows it.
    if (mk.reason.replace(/^tap-ok:[^\S\n]*/, '').trim() === '') continue
    out.add(mk.line)
  }
  return out
}

const TAP_IDENT = /\bTAP_[A-Z][A-Z_]*[A-Z]\b|\bTAP\b(?!_)/g

export {
  MIN_H_44,
  H_44,
  SIZE_44,
  INLINE_INEFFECTIVE_SIZE,
  MIN_HEIGHT_TAP,
  SELECT_HEIGHT_TAP,
  CELL_HEIGHT_TAP,
  ROW_HEIGHT_TAP,
  HAS_BOX,
  TAP_IDENT,
}

export {
  INTERACTIVE,
  DOM_TAG,
  ALREADY_TAG_MATCHED,
  POINTER_HANDLER,
  INTERACTIVE_ROLE,
  INTERACTIVE_COMPONENT,
  RADIX_TRIGGER,
  RADIX_DISMISS,
  HAS_AS_CHILD,
  PRIMITIVE_CONTROL,
  isPropagationOnly,
  readAttrExpr,
  isTapTarget,
  TAP_CONSTANT,
  TAP_SLOP_CONSTANT,
  TAP_ROW_CONSTANT,
  TAP_CELL_CONSTANT,
  HAS_LITERAL_44,
  HAS_TAP,
  OPT_OUT,
  OPT_OUT_LOOKBACK,
  FIELD,
  HAS_HEIGHT_44,
  TAP_SELECT_CONSTANT,
  HAS_SELECT_TAP,
  HAS_TEXTAREA_TAP,
  IS_HIDDEN,
  IS_VISUALLY_HIDDEN,
  IS_DISPLAY_NONE,
  ANY_TAG,
  localClassConsts,
  matchingParen,
  expandTag,
  lopsidedTernary,
  opensString,
  stripComments,
  stripWholeLineComments,
  assertStripSane,
  readOpeningTag,
  QUEUE_VIEW_FLAG,
  QUEUE_COLUMN_DECL,
  IMPORT_FROM,
  PHONE_REACHABILITY_CLAIM,
  DATA_TAP_OK,
  cleanReason,
  tapOkMarkers,
  reasonedMarkerLines,
  normalizeRelative,
  resolveImportSpec,
}
