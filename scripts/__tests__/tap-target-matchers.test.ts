// Unit test for the tap-target guard's matchers
// (`scripts/lib/tap-target-matchers.mjs`, used by `npm run lint:tap`).
//
// **Why this file exists: every bug this guard has shipped has been silent.**
// A matcher that matches nothing, or a stripper that eats live code, produces
// exactly the same cheerful ✔ as a guard that inspected everything. Four so far:
//
//   1. An in-tag `tap-ok:` was tested against comment-STRIPPED source, so the
//      marker was blanked before it was ever read.
//   2. `<(button|a|Link|Button)` could not match a `<select>` or an `<input>`
//      at all — 226 form fields across 38 covered files went unchecked.
//   3. `/\bmin-h-(11|\[44px\])\b/` — a `\b` after `]` can never hold, so the
//      `min-h-[44px]` escape hatch was dead code while the docblock named it.
//   4. `accept="image/*"` opened a block comment that never closed, blanking
//      every line below it and silently un-checking whole files.
//
// So the assertions below are mostly NEGATIVE — the strings that must NOT
// satisfy each matcher. A happy-path test would have passed against all four.

import { describe, it, expect } from 'vitest'
import {
  INTERACTIVE,
  FIELD,
  HAS_TAP,
  HAS_LITERAL_44,
  HAS_SELECT_TAP,
  HAS_HEIGHT_44,
  HAS_TEXTAREA_TAP,
  IS_HIDDEN,
  IS_VISUALLY_HIDDEN,
  OPT_OUT,
  DOM_TAG,
  ALREADY_TAG_MATCHED,
  POINTER_HANDLER,
  INTERACTIVE_ROLE,
  INTERACTIVE_COMPONENT,
  RADIX_TRIGGER,
  RADIX_DISMISS,
  HAS_AS_CHILD,
  PRIMITIVE_CONTROL,
  MIN_HEIGHT_TAP,
  SELECT_HEIGHT_TAP,
  CELL_HEIGHT_TAP,
  ROW_HEIGHT_TAP,
  HAS_BOX,
  TAP_IDENT,
  isPropagationOnly,
  readAttrExpr,
  isTapTarget,
  stripComments,
  stripWholeLineComments,
  ANY_TAG,
  readOpeningTag,
  localClassConsts,
  expandTag,
  lopsidedTernary,
  QUEUE_VIEW_FLAG,
  QUEUE_COLUMN_DECL,
  IMPORT_FROM,
  PHONE_REACHABILITY_CLAIM,
  tapOkMarkers,
  reasonedMarkerLines,
  normalizeRelative,
  resolveImportSpec,
} from '../lib/tap-target-matchers.mjs'

/** `INTERACTIVE` / `FIELD` are /g; never share `lastIndex` between assertions. */
const tagOf = (re: RegExp) => (s: string) => {
  const m = new RegExp(re.source).exec(s)
  return m ? m[1] : null
}
const interactive = tagOf(INTERACTIVE)
const field = tagOf(FIELD)

describe('INTERACTIVE / FIELD', () => {
  it('matches the elements each pass owns', () => {
    for (const t of ['button', 'a', 'Link', 'Button']) expect(interactive(`<${t} x>`)).toBe(t)
    for (const t of ['input', 'select', 'textarea', 'Input', 'Textarea', 'SelectTrigger'])
      expect(field(`<${t} x>`)).toBe(t)
  })

  it('does not fire on a longer tag that merely starts the same', () => {
    // This is what the trailing `\b` is for — `<a` must not match `<abbr>`.
    expect(interactive('<abbr title="x">')).toBeNull()
    expect(interactive('<article>')).toBeNull()
    // Radix popover internals are not the trigger.
    expect(field('<SelectItem value="a">')).toBeNull()
    expect(field('<SelectValue />')).toBeNull()
    expect(field('<SelectContent>')).toBeNull()
  })
})

// --- The two blind spots #1004 proved the guard could not see ---------------
//
// Both are the same failure mode as the four above: the guard reported ✔ on
// controls it had no way to match. A happy-path test proves nothing here, so
// what these assert is the boundary — what must NOT be reported, because the
// cost of over-matching is a wall of `tap-ok:` markers that buries the real
// exceptions, and the cost of under-matching is the silence we started with.

describe('POINTER_HANDLER', () => {
  it('matches the handlers that make an element a tap target', () => {
    for (const h of ['onClick', 'onPointerDown', 'onMouseDown', 'onTouchStart'])
      expect(POINTER_HANDLER.test(`<div ${h}={go}>`)).toBe(true)
  })

  it('matches the capture-phase spelling', () => {
    // React's capture attribute is a DIFFERENT name. Without `(?:Capture)?` an
    // `onClickCapture`-only control is invisible — SwipeActionsRow's card uses
    // it and was caught only because it also carries onTouchStart.
    expect(POINTER_HANDLER.test('<div onClickCapture={go}>')).toBe(true)
  })

  it('does NOT fire on a keyboard-only or focus handler', () => {
    // A keyboard handler is not a tap target. The queue shell's help layer is a
    // `<div onKeyDown>` with nothing to size.
    expect(POINTER_HANDLER.test('<div onKeyDown={go}>')).toBe(false)
    expect(POINTER_HANDLER.test('<div onFocus={go}>')).toBe(false)
    expect(POINTER_HANDLER.test('<div onChange={go}>')).toBe(false)
  })

  it('does not fire on a prop that merely ends in a handler name', () => {
    expect(POINTER_HANDLER.test('<Foo onRowClick={go}>')).toBe(false)
    expect(POINTER_HANDLER.test('<Foo onToggleClick={go}>')).toBe(false)
  })
})

describe('INTERACTIVE_ROLE', () => {
  it('recognises a declared control role', () => {
    expect(INTERACTIVE_ROLE.test('<div role="button" tabIndex={0}>')).toBe(true)
    expect(INTERACTIVE_ROLE.test("<li role='menuitem'>")).toBe(true)
  })

  it('does NOT read a CSS selector string as an attribute', () => {
    // 🚨 The one that would have bitten. StatusSection's row-click guard holds
    // `closest('a, button, [role="button"]…')` INSIDE the <tr>'s own opening
    // tag, so a bare /role\s*=/ invents a control out of a string literal — and
    // it would do so on every row-click table in the tree.
    const tag = `<tr onClick={(e) => { if ((e.target as HTMLElement).closest('a, button, [role="button"], [role="menuitem"]')) return; go() }}>`
    expect(INTERACTIVE_ROLE.test(tag)).toBe(false)
  })

  it('ignores non-interactive roles', () => {
    for (const r of ['dialog', 'region', 'presentation', 'status', 'list'])
      expect(INTERACTIVE_ROLE.test(`<div role="${r}">`)).toBe(false)
  })
})

describe('isPropagationOnly / isTapTarget', () => {
  it('treats a pure stopPropagation handler as not-a-control', () => {
    // 16 of these in the covered files — the panel half of every backdrop/panel
    // pair. They are auto-skipped rather than marked, because a `tap-ok:` on
    // each would bury the genuine exceptions a reviewer greps for.
    for (const e of [
      '(e) => e.stopPropagation()',
      'e => e.stopPropagation()',
      '(e) => { e.stopPropagation() }',
      '(e) => { e.stopPropagation(); e.preventDefault() }',
    ]) expect(isPropagationOnly(e)).toBe(true)
  })

  it('does NOT let a handler that also DOES something hide behind it', () => {
    // The narrowness is the whole safety property: anything beyond propagation
    // calls means the element really is a control.
    for (const e of [
      '(e) => { e.stopPropagation(); doThing() }',
      '(e) => { doThing(); e.stopPropagation() }',
      '() => setOpen(true)',
      '(e) => { if (!busy) onCancel() }',
      '(e) => e.stopPropagation() || go()',
    ]) expect(isPropagationOnly(e)).toBe(false)
  })

  it('is not fooled by a lookalike method name', () => {
    expect(isPropagationOnly('(e) => e.stopPropagationLater()')).toBe(false)
    expect(isPropagationOnly('(e) => stopPropagation')).toBe(false)
  })

  it('isTapTarget combines the two, and defaults to reporting', () => {
    expect(isTapTarget('<div onClick={(e) => e.stopPropagation()}>')).toBe(false)
    expect(isTapTarget('<div onClick={() => setOpen(true)}>')).toBe(true)
    expect(isTapTarget('<div role="button" {...handlers}>')).toBe(true)
    expect(isTapTarget('<div className="x">')).toBe(false)
  })
})

describe('readAttrExpr', () => {
  it('reads a braced expression past nested braces and strings', () => {
    const tag = '<div onClick={(e) => { if (a["}"]) go({ x: 1 }) }} className="c">'
    expect(readAttrExpr(tag, 'onClick')).toBe('(e) => { if (a["}"]) go({ x: 1 }) }')
  })

  it('returns null for an attribute that is absent or not braced', () => {
    expect(readAttrExpr('<div className="c">', 'onClick')).toBeNull()
    expect(readAttrExpr('<div onClick="go()">', 'onClick')).toBeNull()
  })
})

describe('DOM_TAG / ALREADY_TAG_MATCHED', () => {
  const dom = (s: string) => {
    const m = new RegExp(DOM_TAG.source).exec(s)
    return m ? m[1] : null
  }

  it('matches lowercase tags only — a component is not a DOM tag', () => {
    expect(dom('<td onClick={go}>')).toBe('td')
    expect(dom('<Button onClick={go}>')).toBeNull()
    expect(dom('<DropdownMenuItem onSelect={go}>')).toBeNull()
  })

  it('does not match a closing tag or a fragment', () => {
    expect(dom('</div>')).toBeNull()
    expect(dom('<>')).toBeNull()
  })

  it('hands the already-owned tags back to the passes that own them', () => {
    // Otherwise `<button onClick>` reports twice and one fix looks like two.
    for (const t of ['button', 'a', 'input', 'select', 'textarea'])
      expect(ALREADY_TAG_MATCHED.has(t)).toBe(true)
    for (const t of ['td', 'tr', 'div', 'span', 'li', 'label'])
      expect(ALREADY_TAG_MATCHED.has(t)).toBe(false)
  })
})

describe('INTERACTIVE_COMPONENT / PRIMITIVE_CONTROL', () => {
  const comp = (re: RegExp) => (s: string) => {
    const m = new RegExp(re.source).exec(s)
    return m ? m[1] : null
  }
  const named = comp(INTERACTIVE_COMPONENT)
  const primitive = comp(PRIMITIVE_CONTROL)

  it('matches the component controls whose SIZE IS A CALL-SITE CHOICE', () => {
    // Both forward `size` straight through to Button, and every option is
    // under 44px — so the default is never right on a phone.
    expect(named('<AlertDialogAction onClick={go}>')).toBe('AlertDialogAction')
    expect(named('<AlertDialogCancel>')).toBe('AlertDialogCancel')
    // Same test, same answer: both read `size` off `toggleVariants`, and every
    // value of it (sm 32 / default 36 / lg 40) is under 44 — so the call site
    // really does choose the height, it just cannot choose a legal one.
    expect(named('<Toggle size="sm" pressed={on}>')).toBe('Toggle')
    expect(named('<ToggleGroupItem value="a">')).toBe('ToggleGroupItem')
    // 🚨 Checkbox and Switch are here for the THIRD reason: no size axis, so
    // the #1007 test says "fix the primitive" — and the primitive fix was
    // implemented, measured and reverted, because whether a 44px hit slop is
    // safe depends on how far the PAGE keeps the neighbours (28px, measured).
    // A primitive cannot see that, so the call site owns it after all.
    expect(named('<Checkbox checked={c} onCheckedChange={t}>')).toBe('Checkbox')
    expect(named('<Switch checked={e} onCheckedChange={t}>')).toBe('Switch')
  })

  it('does NOT demand a size from the ToggleGroup CONTAINER', () => {
    // 🚨 `Toggle` comes first in the alternation, so this is the assertion that
    // stops `<ToggleGroup>` being read as a `<Toggle>` with a suffix. The
    // container has no height of its own to size, and reporting it would send
    // the reader to fix the wrapper instead of the items inside it.
    expect(named('<ToggleGroup type="single" variant="outline">')).toBeNull()
    expect(named('<ToggleGroupContext.Provider value={v}>')).toBeNull()
    // Same boundary, the Checkbox/Switch flavour.
    expect(named('<CheckboxGroup>')).toBeNull()
    expect(named('<SwitchCard>')).toBeNull()
  })

  it('matches the overlay pair’s ✕, the dotted name no tag pass can see', () => {
    // The reason `dialog.tsx` / `sheet.tsx` could sit outside every allowlist
    // for as long as they did: the ✕ every dialog and sheet in the app renders
    // is a member expression, so `INTERACTIVE` (`<button|a|Link|Button`) never
    // had a tag to find. Listing the FILES without these two names would have
    // scanned both and reported ✔ over a ~16px target — the exact false green
    // this suite exists to stop.
    expect(primitive('<DialogPrimitive.Close data-slot="dialog-close"')).toBe(
      'DialogPrimitive.Close',
    )
    expect(primitive('<SheetPrimitive.Close className="absolute top-4">')).toBe(
      'SheetPrimitive.Close',
    )
  })

  it('does NOT demand a size from the other dotted names in those two files', () => {
    // 🚨 The mirror half, and the reason this list is explicit names rather
    // than `/<[A-Z]\w*Primitive\./`. Both files are MOSTLY non-controls spelled
    // exactly the same way: `.Root` and `.Portal` render no element at all,
    // `.Overlay` is the full-screen backdrop (whose panel is the real target),
    // `.Content` is the panel, and `.Title` / `.Description` are text. A
    // shape-based matcher would report six wrappers per file and drown the ✕.
    for (const n of [
      'Root', 'Portal', 'Overlay', 'Content', 'Title', 'Description',
    ]) expect(primitive(`<DialogPrimitive.${n} className="p-6">`)).toBeNull()
    // `.Trigger` is absent for a different reason than the rest: it IS a
    // control, but a pass-through one whose call sites RADIX_TRIGGER owns.
    // Matching it here as well would ask for the same fix in two places.
    expect(primitive('<DialogPrimitive.Trigger data-slot="dialog-trigger"')).toBeNull()
    expect(primitive('<SheetPrimitive.Trigger>')).toBeNull()
  })

  it('does not fire on a dotted name that merely starts the same', () => {
    // `\b` after `Close` is what stops this; `e` → `B` is not a boundary.
    expect(primitive('<DialogPrimitive.CloseButton>')).toBeNull()
    expect(primitive('<SheetPrimitive.Closer>')).toBeNull()
  })

  it('does NOT match a component whose size is fixed in its own file', () => {
    // 🚨 The asymmetry that makes this list usable. DropdownMenuItem has no
    // size axis (its `variant` prop is a COLOUR), so all 103 call sites are
    // identical and it is fixed once in the primitive — matching it here would
    // demand a TAP_* prop at every one of them to re-state that decision.
    expect(named('<DropdownMenuItem onSelect={go}>')).toBeNull()
    expect(named('<SelectItem value="a">')).toBeNull()
    expect(named('<Button>')).toBeNull()
  })

  it('matches the dotted Radix controls inside the primitives', () => {
    expect(primitive('<DropdownMenuPrimitive.Item')).toBe('DropdownMenuPrimitive.Item')
    expect(primitive('<DropdownMenuPrimitive.CheckboxItem')).toBe('DropdownMenuPrimitive.CheckboxItem')
    expect(primitive('<SelectPrimitive.Item')).toBe('SelectPrimitive.Item')
    expect(primitive('<TabsPrimitive.Trigger')).toBe('TabsPrimitive.Trigger')
    expect(primitive('<CommandPrimitive.Item')).toBe('CommandPrimitive.Item')
  })

  it('does NOT read `.Root` as a control, in EITHER direction', () => {
    // 🚨 Why no `\w+Primitive\.Root` shape-matcher. Four of these are
    // containers (SelectPrimitive.Root renders no element at all), so it would
    // demand a height from the wrong element and leave the items inside short
    // while the guard goes green.
    for (const t of [
      '<TabsPrimitive.Root>', '<ToggleGroupPrimitive.Root>',
      '<SelectPrimitive.Root>', '<DropdownMenuPrimitive.Root>',
      '<TogglePrimitive.Root>',
    ]) expect(primitive(t)).toBeNull()
    // And the two that genuinely ARE controls are absent on purpose: their fix
    // cannot live in the primitive (a slop's safety is a fact about the
    // surrounding layout), so they are matched at their call sites instead.
    // Listing them here as well would demand a TAP_* inside checkbox.tsx and
    // contradict that.
    expect(primitive('<CheckboxPrimitive.Root>')).toBeNull()
    expect(primitive('<SwitchPrimitive.Root>')).toBeNull()
  })

  it('does NOT match the non-control members of the new primitive files', () => {
    // Each of these sits in a file that is now scanned, so a sloppy matcher
    // would report one per render.
    for (const t of [
      '<TabsPrimitive.List>', '<TabsPrimitive.Content>',
      '<CommandPrimitive.Input>', '<CommandPrimitive.List>',
      '<CommandPrimitive.Empty>', '<CommandPrimitive.Group>',
      '<CommandPrimitive.Separator>',
    ]) expect(primitive(t)).toBeNull()
  })

  it('does NOT match the non-control wrappers spelled the same way', () => {
    // A `<[A-Z]\w*\.` shape-matcher would report a dozen of these per file and
    // the real items would drown.
    for (const t of [
      '<DropdownMenuPrimitive.Portal>', '<DropdownMenuPrimitive.Content>',
      '<DropdownMenuPrimitive.Group>', '<DropdownMenuPrimitive.Label>',
      '<DropdownMenuPrimitive.Separator>', '<DropdownMenuPrimitive.ItemIndicator>',
      '<SelectPrimitive.Viewport>', '<SelectPrimitive.Icon>', '<SelectPrimitive.Trigger>',
    ]) expect(primitive(t)).toBeNull()
  })

  it('does not fire on a longer name that merely starts the same', () => {
    expect(primitive('<DropdownMenuPrimitive.ItemIndicator>')).toBeNull()
    expect(named('<AlertDialogActionBar>')).toBeNull()
  })
})

describe('RADIX_TRIGGER / HAS_AS_CHILD', () => {
  const trigger = (s: string) => {
    const m = new RegExp(RADIX_TRIGGER.source).exec(s)
    return m ? m[1] : null
  }

  it('matches the six Radix triggers whose `asChild` decides who is sized', () => {
    for (const t of [
      'DropdownMenuTrigger', 'PopoverTrigger', 'AlertDialogTrigger',
      'DialogTrigger', 'SheetTrigger', 'TooltipTrigger',
    ]) expect(trigger(`<${t} className="px-2">`)).toBe(t)
  })

  it('does NOT match an app component that merely ends in Trigger', () => {
    // 🚨 The reason this is an explicit list and not `/<[A-Z]\w*Trigger\b/`.
    // None of these is Radix, none has an `asChild` prop, and a shape-based
    // matcher would demand one from all three.
    for (const t of [
      '<MobileNavTrigger>', '<CmdKMobileTrigger>', '<WorkforceSitePanelTrigger>',
    ]) expect(trigger(t)).toBeNull()
  })

  it('does NOT match the triggers that ARE the control', () => {
    // Both are 100% bare across the tree — they never take `asChild`, because
    // they render the control themselves rather than adopting a child.
    // `SelectTrigger` is already owned by `FIELD`; `TabsTrigger` is a
    // primitive-sizing question, not a call-site one.
    expect(trigger('<SelectTrigger className="w-40">')).toBeNull()
    expect(trigger('<TabsTrigger value="a">')).toBeNull()
  })

  it('does not fire on a longer name that merely starts the same', () => {
    expect(trigger('<PopoverTriggerRow>')).toBeNull()
  })

  it('reads `asChild` only as its own prop', () => {
    expect(HAS_AS_CHILD.test('<DropdownMenuTrigger asChild>')).toBe(true)
    expect(HAS_AS_CHILD.test('<DropdownMenuTrigger asChild={true}>')).toBe(true)
    expect(HAS_AS_CHILD.test('<DropdownMenuTrigger className="px-1.5">')).toBe(false)
    // A prop that merely starts the same must not exempt the trigger — that
    // would put a ~20px button back on a card and report it as sized.
    expect(HAS_AS_CHILD.test('<DropdownMenuTrigger asChildren={n}>')).toBe(false)
  })
})

describe('RADIX_DISMISS', () => {
  const dismiss = (s: string) => {
    const m = new RegExp(RADIX_DISMISS.source).exec(s)
    return m ? m[1] : null
  }

  it('matches the two Radix dismissers, where the bare form is the COMMON one', () => {
    // The asymmetry that earns this its own list. A trigger is `asChild` in 61
    // of 62 call sites, so RADIX_TRIGGER is nearly inert; a close is written
    // inline in 3 of 9, because a ✕ in a panel corner is the shortest thing in
    // the file to type. All three measured under 44px.
    expect(dismiss('<DialogClose className="rounded p-2 -m-0.5">✕')).toBe('DialogClose')
    expect(dismiss('<SheetClose className="p-1">')).toBe('SheetClose')
  })

  it('leaves the `asChild` form to the child, exactly as triggers do', () => {
    // The matcher still MATCHES here — it is the guard's `trigger` branch that
    // drops it on HAS_AS_CHILD, one shared rule rather than two. Pinning both
    // halves so a future "simplification" cannot quietly make the bare form
    // exempt as well.
    expect(dismiss('<DialogClose asChild>')).toBe('DialogClose')
    expect(HAS_AS_CHILD.test('<DialogClose asChild>')).toBe(true)
    expect(HAS_AS_CHILD.test('<DialogClose className="rounded p-2">')).toBe(false)
  })

  it('does NOT match the third dismisser, which fails a DIFFERENT test', () => {
    // 🚨 `AlertDialogCancel` is a dismisser by behaviour and belongs in
    // INTERACTIVE_COMPONENT, because it forwards a real `size` prop to Button:
    // its call site chooses a height through a PROP, not through the absence
    // of `asChild`. Matching it here as well would report one control twice
    // and print two different fixes for it.
    expect(dismiss('<AlertDialogCancel onClick={x}>')).toBeNull()
  })

  it('does not fire on a longer name that merely starts the same', () => {
    expect(dismiss('<DialogCloseButton>')).toBeNull()
    expect(dismiss('<SheetCloser>')).toBeNull()
    expect(dismiss('<DialogContent>')).toBeNull()
  })
})

describe('HAS_TAP accepts the table-row family', () => {
  it('counts a row sized through its cells as sized', () => {
    // `min-height` on a <tr> is advisory, so TAP_ROW_MD reaches the cells with
    // `[&>td]:h-11`. Without this the handler pass reports every clickable row
    // in ResponsiveTable as unfixed.
    expect(HAS_TAP.test('className={cn(TAP_ROW_MD)}')).toBe(true)
  })

  it('rejects the variants that do not exist', () => {
    // 🚨 `TAP_ROW_LG` interpolates to `undefined` and emits no CSS. A matcher
    // spelled `TAP_ROW_(SM|MD|LG)` would pass it and the row would stay 36px.
    for (const c of ['TAP_ROW_SM', 'TAP_ROW_LG', 'TAP_ROW_ALWAYS', 'TAP_ROW', 'TAP_ROWS_MD'])
      expect(HAS_TAP.test(`className={${c}}`)).toBe(false)
  })

  it('does not leak into the <select> rule', () => {
    expect(HAS_SELECT_TAP.test('TAP_ROW_MD')).toBe(false)
  })
})

describe('HAS_TAP accepts the table-CELL family', () => {
  it('counts a sortable <th> sized with TAP_CELL_MD as sized', () => {
    // 🚨 Its own branch, for the mechanical reason TAP_SLOP_FIXED_MD needs one:
    // TAP_CONSTANT's trailing `\b` cannot hold between `TAP` and the `_` of
    // `_CELL`. Without this branch a correctly-sized header reports UNFIXED,
    // and the obvious "fix" is a `TAP_MD` — which is the wrong constant the
    // pass at the bottom of the matcher module exists to reject. A guard that
    // pushes you toward the broken spelling is worse than no guard.
    expect(HAS_TAP.test('className={cn(TAP_CELL_MD, headerCls)}')).toBe(true)
  })

  it('rejects the variants that do not exist', () => {
    for (const c of ['TAP_CELL_SM', 'TAP_CELL_LG', 'TAP_CELL_ALWAYS', 'TAP_CELL', 'TAP_CELLS_MD'])
      expect(HAS_TAP.test(`className={${c}}`)).toBe(false)
  })

  it('does not leak into the <select> rule', () => {
    // Both are spelled with `h-`, but they are different heights for different
    // reasons — a select needs `h-11 md:h-9`, a cell `h-11 md:h-auto`.
    expect(HAS_SELECT_TAP.test('TAP_CELL_MD')).toBe(false)
  })
})

describe('HAS_TAP accepts the hit-slop family', () => {
  it('counts a slopped element as sized', () => {
    // The handler pass newly matches the <td>/<label>/<span> in a dense row —
    // the single most likely thing to be sized with a slop, because that is
    // what the idiom is FOR. Without this a correctly-slopped cell reports
    // unfixed and the "fix" is to make the row taller.
    for (const c of ['TAP_SLOP_SM', 'TAP_SLOP_MD', 'TAP_SLOP_LG'])
      expect(HAS_TAP.test(`className={${c}}`)).toBe(true)
  })

  it('counts the fixed-size variant the primitives use', () => {
    // 🚨 This needs its OWN branch, not a widened one: `TAP_SLOP_(SM|MD|LG)\b`
    // cannot match inside `TAP_SLOP_FIXED_MD` (no boundary before `_FIXED`), so
    // without naming it the newly-slopped Checkbox and Switch would report
    // unfixed and the "fix" would be to give a 16px glyph a 44px height.
    expect(HAS_TAP.test('cn("… size-4 …", TAP_SLOP_FIXED_MD, className)')).toBe(true)
  })

  it('still rejects a lookalike', () => {
    expect(HAS_TAP.test('className={TAP_SLOP}')).toBe(false)
    expect(HAS_TAP.test('className={TAP_SLOPPY_MD}')).toBe(false)
    // Only `_FIXED_MD` is written in lib/ui/tap-target.ts. A
    // `TAP_SLOP_FIXED_(SM|MD|LG)` pattern would accept these, and each
    // interpolates to `undefined` and emits no CSS at all — the TAP_ROW_MD
    // lesson, in the one family where the control is invisible by design.
    for (const c of ['TAP_SLOP_FIXED_SM', 'TAP_SLOP_FIXED_LG', 'TAP_SLOP_FIXED', 'TAP_SLOP_FIXED_MDX'])
      expect(HAS_TAP.test(`className={${c}}`)).toBe(false)
  })

  it('does not leak into the <select> rule', () => {
    // A slop paints a pseudo-element over the control; it does nothing about
    // WebKit discarding a select's own height.
    expect(HAS_SELECT_TAP.test('TAP_SLOP_MD')).toBe(false)
  })
})

describe('HAS_LITERAL_44', () => {
  // Regression #3: the bound used to be a trailing `\b`, and a word boundary
  // after `]` can never hold — so every one of these was false.
  it('accepts a literal min-h-[44px] anywhere in a class string', () => {
    expect(HAS_LITERAL_44.test('min-h-[44px] rounded-lg')).toBe(true)
    expect(HAS_LITERAL_44.test('min-h-[44px]')).toBe(true)
    expect(HAS_LITERAL_44.test('class="min-h-[44px]"')).toBe(true)
  })

  it('reads the numeric scale, not two literal spellings', () => {
    // 🚨 h-110 / min-h-112 are VALID Tailwind v4 classes — the spacing scale is
    // dynamic, so 110 x 0.25rem = 440px. Verified by compiling them with this
    // repo's own @tailwindcss/cli: .h-110 and .min-h-112 are both emitted. They
    // are therefore correctly >= 44px under the numeric rule. The
    // prefix-collision property these assertions used to pin still matters and
    // is pinned below, on the values that are genuinely too small.
    expect(HAS_LITERAL_44.test('min-h-11 rounded')).toBe(true)
    expect(HAS_LITERAL_44.test('min-h-112')).toBe(true)
    // ...and everything BELOW the 44px floor is still rejected.
    expect(HAS_LITERAL_44.test('min-h-10')).toBe(false)
    expect(HAS_LITERAL_44.test('min-h-1')).toBe(false)
    expect(HAS_LITERAL_44.test('min-h-[43px]')).toBe(false)
    expect(HAS_LITERAL_44.test('min-h-[2.7rem]')).toBe(false)
  })

  it('rejects a height that is not 44px', () => {
    expect(HAS_LITERAL_44.test('min-h-[40px]')).toBe(false)
    expect(HAS_LITERAL_44.test('min-h-9')).toBe(false)
  })
})

describe('HAS_SELECT_TAP — the WebKit <select> rule', () => {
  // iOS WebKit ignores min-height AND padding on a native <select>; only
  // `height` lands, and a bare `min-h-[44px]` leaves a ~23px control. The whole
  // point of a separate matcher is that min-height must NOT satisfy it.
  it('rejects every min-height spelling', () => {
    expect(HAS_SELECT_TAP.test('min-h-[44px]')).toBe(false)
    expect(HAS_SELECT_TAP.test('min-h-[44px] touch-manipulation')).toBe(false)
    expect(HAS_SELECT_TAP.test('min-h-11')).toBe(false)
    expect(HAS_SELECT_TAP.test('h-9 min-h-[44px]')).toBe(false)
    expect(HAS_SELECT_TAP.test('TAP_ALWAYS')).toBe(false)
  })

  it('accepts the TAP_SELECT_* family and a literal h-11 / h-[44px]', () => {
    for (const c of ['TAP_SELECT_ALWAYS', 'TAP_SELECT_SM', 'TAP_SELECT_MD', 'TAP_SELECT_LG'])
      expect(HAS_SELECT_TAP.test(`className={${c}}`)).toBe(true)
    expect(HAS_SELECT_TAP.test('h-11 border')).toBe(true)
    expect(HAS_SELECT_TAP.test('h-[44px] border')).toBe(true)
  })

  it('does not let h-11 inside min-h-11 satisfy it', () => {
    // The leading `(?<![\w-])` is load-bearing: a plain `\bh-11` matches the
    // tail of `min-h-11`, so a select "fixed" with min-height would sail
    // through the one check that exists to catch it.
    expect(HAS_HEIGHT_44.test('min-h-11')).toBe(false)
    expect(HAS_HEIGHT_44.test('min-h-[44px]')).toBe(false)
    expect(HAS_HEIGHT_44.test('max-h-11')).toBe(false)
    expect(HAS_HEIGHT_44.test('h-110')).toBe(true)
    expect(HAS_HEIGHT_44.test('h-10')).toBe(false)
    expect(HAS_HEIGHT_44.test('h-1')).toBe(false)
    expect(HAS_HEIGHT_44.test('h-11')).toBe(true)
  })
})

describe('HAS_TEXTAREA_TAP', () => {
  it("accepts the primitive's own min-h-16 floor and anything taller", () => {
    expect(HAS_TEXTAREA_TAP.test('min-h-16')).toBe(true)
    expect(HAS_TEXTAREA_TAP.test('min-h-24 w-full')).toBe(true)
    expect(HAS_TEXTAREA_TAP.test('min-h-[120px]')).toBe(true)
    expect(HAS_TEXTAREA_TAP.test('field-sizing-content')).toBe(true)
  })

  it('rejects a textarea shorter than 44px', () => {
    expect(HAS_TEXTAREA_TAP.test('min-h-9')).toBe(false)
    expect(HAS_TEXTAREA_TAP.test('min-h-[40px]')).toBe(false)
  })
})

describe('HAS_TAP', () => {
  it('accepts each member of the constant family', () => {
    for (const c of ['TAP', 'TAP_ICON', 'TAP_ALWAYS', 'TAP_SM', 'TAP_MD', 'TAP_LG', 'TAP_ICON_ALWAYS'])
      expect(HAS_TAP.test(`className={${c}}`)).toBe(true)
  })

  it('does not fire on an unrelated identifier that merely contains TAP', () => {
    expect(HAS_TAP.test('className={BOOTSTRAP}')).toBe(false)
    expect(HAS_TAP.test('className={tapped}')).toBe(false)
  })
})

describe('IS_HIDDEN / IS_VISUALLY_HIDDEN', () => {
  it('recognises controls with no target to size', () => {
    expect(IS_HIDDEN.test('<input type="hidden" name="id" />')).toBe(true)
    expect(IS_VISUALLY_HIDDEN.test('<input type="checkbox" className="sr-only" />')).toBe(true)
  })

  it('does not swallow a normal field', () => {
    expect(IS_HIDDEN.test('<input type="date" />')).toBe(false)
    expect(IS_VISUALLY_HIDDEN.test('<select className="border">')).toBe(false)
  })
})

describe('OPT_OUT', () => {
  it('accepts a marker with a real reason, in either spelling', () => {
    expect(OPT_OUT.test('{/* tap-ok: dense ledger cell */}')).toBe(true)
    expect(OPT_OUT.test('data-tap-ok="desktop-only wrapper"')).toBe(true)
    // A reason may open with punctuation — one in the tree starts with a backtick.
    expect(OPT_OUT.test('// tap-ok: `px-4 py-3` row, must not grow')).toBe(true)
  })

  it('is NOT satisfied by an empty reason', () => {
    // Regression: `\s*\S` matched the `*` of the comment terminator, so a
    // reasonless marker silently counted as a documented exception.
    expect(OPT_OUT.test('{/* tap-ok: */}')).toBe(false)
    expect(OPT_OUT.test('{/* tap-ok:*/}')).toBe(false)
    expect(OPT_OUT.test('data-tap-ok=""')).toBe(false)
  })

  it('is not satisfied by the marker alone, or by code on a later line', () => {
    expect(OPT_OUT.test('{/* tap-ok */}')).toBe(false)
    expect(OPT_OUT.test('// tap-ok:\n<input type="date" />')).toBe(false)
  })
})

describe('stripComments', () => {
  it('preserves every byte offset, so raw slices still line up', () => {
    // This is what makes an IN-TAG `tap-ok:` readable: the guard finds the tag
    // in stripped source, then slices the RAW source at the same offsets.
    const src = 'KEEP1 /* hidden */ KEEP2\n// gone\nKEEP3'
    const out = stripComments(src)
    expect(out).toHaveLength(src.length)
    expect(out.split('\n')).toHaveLength(src.split('\n').length)
    expect(out).not.toContain('hidden')
    expect(out).not.toContain('gone')
    for (const t of ['KEEP1', 'KEEP2', 'KEEP3']) expect(out.indexOf(t)).toBe(src.indexOf(t))
  })

  it('does not treat a /* or // inside a string literal as a comment', () => {
    // Regression #4: `accept='image/*'` opened a block comment that never
    // closed, blanking the rest of the file — the guard then passed it.
    const src = `<input accept="image/*" className="a" />\n<input type="date" className="b" />`
    const out = stripComments(src)
    expect(out).toContain('type="date"')
    expect(out).toContain('className="b"')
    expect((out.match(/<input\b/g) ?? []).length).toBe(2)
  })

  it('still blanks a tag mentioned in prose', () => {
    expect(stripComments('// a <button> in a comment\n')).not.toContain('<button')
  })
})

describe('stripWholeLineComments — the backstop denominator', () => {
  /** Count the tags `assertStripSane` would compare, before and after. */
  const codeTags = (s: string) => (stripWholeLineComments(s).match(ANY_TAG) ?? []).length
  const liveTags = (s: string) => (stripComments(s).match(ANY_TAG) ?? []).length

  it('does not count tags a file only MENTIONS in prose', () => {
    // The shape that tripped the first version of the backstop: three tags in
    // the header comment explaining what the component replaced, one real
    // control. `stripComments` correctly blanks three of four — which read as
    // "the stripper ate this file" while the denominator was raw's tag count.
    const src = [
      '// It used to be a plain `<a target="_blank">`, which meant a blank tab.',
      '// It now hands the blob to a synthetic `<a download>` when it lands.',
      '/** Described by the pack-scope <select> next to it. */',
      'export const X = () => <button className="p-1">go</button>',
    ].join('\n')
    expect((src.match(ANY_TAG) ?? []).length).toBe(4) // what raw counts
    expect(codeTags(src)).toBe(1) // what the file actually renders
    expect(liveTags(src)).toBe(1) // …and the stripper kept all of it
    // before < 4 ⇒ below the floor, so the backstop stays quiet. Correctly.
    expect(codeTags(src) >= 4).toBe(false)
  })

  it('STILL counts the markup a runaway comment eats — the PhotoInput bug', () => {
    // The reason the backstop exists. A `/*` inside a string literal opening a
    // block comment that never closes blanks every line below it. The dumb
    // line-based stripper is immune (no line of markup starts with `/*`), so
    // the denominator stays honest and the loss is visible.
    const src = [
      '<input accept="image/*" className="a" />',
      '<input type="date" className="b" />',
      '<input type="text" className="c" />',
      '<button className="d">go</button>',
    ].join('\n')
    expect(codeTags(src)).toBe(4)
    // Sanity: today's string-aware stripper keeps all four…
    expect(liveTags(src)).toBe(4)
    // …and if it regressed to the naive scan, the backstop would fire.
    const naive = src.replace(/\/\*[\s\S]*/, '')
    expect((naive.match(ANY_TAG) ?? []).length).toBe(1)
    expect(1 < codeTags(src) / 2).toBe(true)
  })

  it('reports an UNTERMINATED block comment, which is the signal with teeth', () => {
    // The tag-count heuristic above is a heuristic, and measurement showed it
    // has little bite against the real corpus: every runaway comment in the
    // tree today happens to find a later `*/` and eats only one or two tags,
    // well under its half-the-file threshold. An unterminated `/*` is the
    // precise signal — valid TypeScript never contains one, so reaching it
    // means something that is NOT a comment was read as one. Measured over all
    // 1,861 `.tsx`/`.ts` files: 0 with the string-aware stripper, 17 with a
    // string-blind one.
    const report: { unterminated?: number } = {}
    stripComments('<input accept="image/*" />\n<button>go</button>', report)
    expect(report.unterminated).toBeUndefined()

    const blind: { unterminated?: number } = {}
    stripComments('const x = 1 /* never closed\n<button>go</button>', blind)
    expect(blind.unterminated).toBe(1)
  })

  it('is not fooled by a `/*` in the middle of a line of markup', () => {
    // The whole reason this stripper can be string-blind: it only ever blanks
    // a line that STARTS with a comment marker.
    expect(stripWholeLineComments('<input accept="image/*" />')).toContain('<input')
    expect(stripWholeLineComments('  {/* tap-ok: dense cell */}')).not.toContain('tap-ok')
    expect(stripWholeLineComments('/**\n * a <select> in JSDoc\n */\n<button/>')).toBe(
      '\n\n\n<button/>',
    )
  })
})

describe('readOpeningTag', () => {
  it('does not end the tag on a > inside a string or a {…} expression', () => {
    const src = '<input value={a > b ? "x>y" : "z"} className="c" />rest'
    const tag = readOpeningTag(src, 0)
    expect(tag.endsWith('/>')).toBe(true)
    expect(tag).toContain('className="c"')
    expect(tag).not.toContain('rest')
  })
})

describe('localClassConsts / expandTag', () => {
  // The dominant idiom in the portal forms: one `inputCls` spread across every
  // field. A guard reading only the literal tag text reports them all unfixed.
  it('reads a plain string const and its + continuations', () => {
    const src = "const inputCls = 'w-full px-3' + ' ' + TAP_ALWAYS"
    const consts = localClassConsts(src)
    expect(expandTag('<input className={inputCls} />', consts)).toMatch(/TAP_ALWAYS/)
  })

  it('reads a cn()/clsx() call, including a constant passed as an argument', () => {
    const src = "const btnCls = cn('rounded', TAP_MD, cond ? 'a' : 'b')"
    const consts = localClassConsts(src)
    expect(HAS_TAP.test(expandTag('<button className={btnCls}>', consts))).toBe(true)
  })

  it('does not invent a constant that is not referenced', () => {
    const src = "const other = 'min-h-[44px]'"
    const consts = localClassConsts(src)
    expect(HAS_TAP.test(expandTag('<input className={inputCls} />', consts))).toBe(false)
  })

  // 🚨 The shape that made a file report red WHETHER OR NOT the constant was
  // present (found on PR #1038's `SACriticalIncidentForm` trigger). It fails
  // closed, so it hid no defect — but the guard's output was identical in both
  // directions, which makes the delete-and-restore positive control on such a
  // file prove nothing. That is the bug: an unfalsifiable red.
  it('reads a ternary whose branches are cn() calls', () => {
    const src = "const triggerCls = variant === 'compact' ? cn('px-2', TAP_ALWAYS) : cn('px-3', TAP_ALWAYS)"
    const consts = localClassConsts(src)
    expect(HAS_TAP.test(expandTag('<button className={triggerCls}>', consts))).toBe(true)
  })

  // …and the same shape wrapped the way Prettier writes it once it is long.
  it('reads a ternary that wraps across lines', () => {
    const src = [
      'const triggerCls =',
      "  variant === 'compact'",
      "    ? cn('px-2 py-1', TAP_ALWAYS)",
      "    : cn('px-3 py-2', TAP_ALWAYS)",
      '',
    ].join('\n')
    const consts = localClassConsts(src)
    expect(HAS_TAP.test(expandTag('<button className={triggerCls}>', consts))).toBe(true)
  })

  it('reads a ternary of plain string literals, and one returning a bare TAP constant', () => {
    const strs = localClassConsts("const cls = compact ? 'p-2' : 'min-h-[44px] p-3'")
    expect(HAS_TAP.test(expandTag('<button className={cls}>', strs))).toBe(true)
    const ident = localClassConsts("const cls = compact ? TAP_MD : ''")
    expect(HAS_TAP.test(expandTag('<button className={cls}>', ident))).toBe(true)
  })

  // 🚨 The same "unfalsifiable red" family as the ternary-of-cn() case above,
  // one level of INDIRECTION further along, and it cost a real restructure of
  // components/training/CertificateLink.tsx before it was diagnosed. A branch
  // that is a bare identifier resolves to that identifier NAME, so a ternary
  // choosing between two other file-local class consts bound the variable to
  // the text "PROMINENT COMPACT" — no TAP_* to match, and a correctly-sized
  // <a> reported UNFIXED whether or not the constant was there.
  it('resolves a ternary of two bare consts to those consts own text', () => {
    const src = [
      "const COMPACT = `p-2 ${TAP_ALWAYS}`",
      "const PROMINENT = `p-3 ${TAP_ALWAYS}`",
      "const base = v === 'p' ? PROMINENT : COMPACT",
    ].join('\n')
    const consts = localClassConsts(src)
    expect(HAS_TAP.test(expandTag('<a className={base}>', consts))).toBe(true)
  })

  // ——— its negative arm: neither const carries one, so it STAYS reported. ———
  it('a ternary of two bare consts with no tap constant stays reported', () => {
    const src = [
      "const COMPACT = 'p-2'",
      "const PROMINENT = 'p-3'",
      "const base = v === 'p' ? PROMINENT : COMPACT",
    ].join('\n')
    const consts = localClassConsts(src)
    expect(HAS_TAP.test(expandTag('<a className={base}>', consts))).toBe(false)
  })

  // The substitution is bounded, so a cycle must terminate rather than spin.
  it('terminates on cyclic class consts', () => {
    const consts = localClassConsts('const a = v ? b : b\nconst b = v ? a : a')
    expect(HAS_TAP.test(expandTag('<a className={a}>', consts))).toBe(false)
  })

  it('reads a nested ternary, and one behind an arrow function', () => {
    const nested = localClassConsts("const cls = a ? cn('p-1') : b ? cn('p-2', TAP_LG) : cn('p-3')")
    expect(HAS_TAP.test(expandTag('<button className={cls}>', nested))).toBe(true)
    const arrow = localClassConsts("const clsFor = (v) => v ? cn('p-1', TAP_ALWAYS) : cn('p-2', TAP_ALWAYS)")
    expect(HAS_TAP.test(expandTag('<button className={clsFor(x)}>', arrow))).toBe(true)
  })

  // `?.` and `??` are not conditionals, and both are everywhere in a class test.
  it('is not fooled by optional chaining or nullish coalescing in the test', () => {
    const chain = localClassConsts("const cls = row?.kind === 'a' ? cn('p-1', TAP_MD) : cn('p-2', TAP_MD)")
    expect(HAS_TAP.test(expandTag('<button className={cls}>', chain))).toBe(true)
    const nullish = localClassConsts("const cls = (v ?? d) === 'a' ? cn('p-1', TAP_MD) : cn('p-2', TAP_MD)")
    expect(HAS_TAP.test(expandTag('<button className={cls}>', nullish))).toBe(true)
  })

  // ——— the negative arm. A ternary with no TAP_* must STILL be reported. ———
  it('a ternary with no tap constant in either branch stays reported', () => {
    const calls = localClassConsts("const cls = compact ? cn('px-2') : cn('px-3')")
    expect(HAS_TAP.test(expandTag('<button className={cls}>', calls))).toBe(false)
    const strs = localClassConsts("const cls = compact ? 'px-2' : 'px-3'")
    expect(HAS_TAP.test(expandTag('<button className={cls}>', strs))).toBe(false)
  })

  // 🚨 The fail-OPEN this could have introduced: an unbounded forward scan for
  // the `?` would bind THIS constant to a LATER statement's branches, and the
  // tag would then read as fixed on a class string it never had.
  it('does not bind a constant to an unrelated later ternary', () => {
    const src = [
      'const cls = someHelper(a)',
      "const label = n === 1 ? cn('x', TAP_MD) : cn('y', TAP_MD)",
      '',
    ].join('\n')
    const consts = localClassConsts(src)
    expect(HAS_TAP.test(expandTag('<button className={cls}>', consts))).toBe(false)
    // …the ternary itself is still read, for the const that actually owns it.
    expect(HAS_TAP.test(expandTag('<button className={label}>', consts))).toBe(true)
  })

  it('stops the scan at a statement terminator on the same line', () => {
    const src = "const cls = base; const other = a ? cn('x', TAP_MD) : cn('y', TAP_MD)"
    const consts = localClassConsts(src)
    expect(HAS_TAP.test(expandTag('<button className={cls}>', consts))).toBe(false)
  })

  // Both branches must parse, or nothing is recorded — the old fail-CLOSED
  // behaviour is kept for every shape this still cannot read.
  it('records nothing when a branch is a call it cannot read', () => {
    const consts = localClassConsts("const cls = a ? styleFor('x', TAP_MD) : cn('y', TAP_MD)")
    expect(consts.has('cls')).toBe(false)
    expect(HAS_TAP.test(expandTag('<button className={cls}>', consts))).toBe(false)
  })

  // `expandTag`'s optional third argument — the guard needs to attribute a
  // one-sided ternary to the TAG that resolves through it, not to the const.
  it('expandTag reports which constants a tag resolved through', () => {
    const consts = localClassConsts("const aCls = cn(TAP_MD)\nconst bCls = cn(TAP_LG)")
    const used = new Set<string>()
    expandTag('<button className={aCls}>', consts, used)
    expect([...used]).toEqual(['aCls'])
  })
})

// The union rule in `localClassConsts` is a deliberate, documented fail-open: a
// ternary with a constant in only ONE branch reads as fixed. `lopsidedTernary`
// is what stops it being a SILENT fail-open — the guard prints a warning naming
// the tag. It is not an error on purpose; a branch may legitimately carry no
// size (an `sr-only` half whose <label> is the real target).
describe('lopsidedTernary — the union rule, said out loud', () => {
  const branchesOf = (src: string, name = 'cls') => {
    const notes: { ternary?: Map<string, string[]> } = {}
    localClassConsts(src, notes)
    return notes.ternary?.get(name)
  }

  it('records both branch texts separately from the union', () => {
    expect(branchesOf("const cls = a ? cn('p', TAP_MD) : cn('q')")).toEqual([
      "'p', TAP_MD",
      "'q'",
    ])
    // …flattened, so a nested ternary reports THREE branches rather than one
    // branch and "the union of the other two" — a bare middle branch has to be
    // visible on its own.
    expect(branchesOf("const cls = a ? cn('p', TAP_MD) : b ? cn('q') : cn('r', TAP_MD)")).toEqual(
      ["'p', TAP_MD", "'q'", "'r', TAP_MD"],
    )
  })

  it('fires when only some branches carry a tap constant', () => {
    expect(lopsidedTernary(branchesOf("const cls = a ? cn('p', TAP_MD) : cn('q')"))).toBe(true)
    expect(lopsidedTernary(branchesOf("const cls = a ? 'min-h-[44px] p' : 'q'"))).toBe(true)
    expect(
      lopsidedTernary(branchesOf("const cls = a ? cn('p', TAP_MD) : b ? cn('q') : cn('r', TAP_MD)")),
    ).toBe(true)
  })

  // The negative arm, and the load-bearing one: a warning that fires on correct
  // code gets ignored, and an ignored warning is worse than none.
  it('stays silent when every branch is sized, when none is, and when there is no ternary', () => {
    expect(lopsidedTernary(branchesOf("const cls = a ? cn('p', TAP_MD) : cn('q', TAP_ALWAYS)"))).toBe(false)
    // none sized — that is an ordinary offender, reported by the normal pass
    expect(lopsidedTernary(branchesOf("const cls = a ? cn('p') : cn('q')"))).toBe(false)
    // a nested ternary with every branch sized
    expect(
      lopsidedTernary(branchesOf("const cls = a ? cn('p', TAP_MD) : b ? cn('q', TAP_MD) : cn('r', TAP_MD)")),
    ).toBe(false)
    // not a ternary at all — no branches recorded
    expect(branchesOf("const cls = cn('p', TAP_MD)")).toBeUndefined()
    expect(lopsidedTernary(undefined)).toBe(false)
    expect(lopsidedTernary(["'p', TAP_MD"])).toBe(false)
  })

  // A parenthesised conditional reaches the map through the DIRECT path, not
  // the ternary one — a warning that skipped it would be silent on exactly the
  // shape someone writes when they wrap a long expression.
  it('records the branches of a parenthesised ternary too', () => {
    expect(branchesOf("const cls = (a ? cn('p', TAP_MD) : cn('q'))")).toEqual([
      "'p', TAP_MD",
      "'q'",
    ])
    expect(lopsidedTernary(branchesOf("const cls = (a ? cn('p', TAP_MD) : cn('q'))"))).toBe(true)
  })

  // A `+` continuation belongs to the whole expression, not to one branch, so
  // the recorded per-branch texts would be incomplete. Drop them rather than
  // report a per-branch verdict on a partial string.
  //
  // 🚨 The control arm on the FIRST version of this test found it was vacuous:
  // it passed with the drop removed, because a parenthesised ternary was not
  // recording branches at all. The assertion that makes it real is the one
  // directly above — same fixture, minus the continuation, MUST be recorded.
  it('drops the branch record when a + continuation makes it incomplete', () => {
    expect(branchesOf("const cls = (a ? cn('p', TAP_MD) : cn('q')) + ' extra'")).toBeUndefined()
  })
})

// The matchers behind the WRONG-constant pass. `HAS_TAP` and friends above only
// ever ask "is a TAP_* present"; these ask "is it the right one for this tag",
// which is the question that separates a fix from a fix-shaped no-op.
//
// The negative cases are the load-bearing ones AGAIN, and for a new reason: the
// first run of this pass over already-merged code reported five defects, and
// all five were CORRECT code. Four were `<Button asChild>` wrapping a <Link>
// (Radix Slot merges the Button's own `inline-flex` onto the child at render,
// so the child's class string is not where the box lives), and one was a
// file-local `const TAP = TAP_LG` alias. A guard that fails on the idiom the
// codebase documents in a comment gets deleted, so those exemptions are as
// load-bearing as the checks.
describe('MIN_HEIGHT_TAP / SELECT_HEIGHT_TAP / CELL_HEIGHT_TAP — the wrong-constant pass', () => {
  it('MIN_HEIGHT_TAP catches every family a <select> must NOT take', () => {
    expect(MIN_HEIGHT_TAP.test('TAP_MD')).toBe(true)
    expect(MIN_HEIGHT_TAP.test('TAP_ALWAYS')).toBe(true)
    expect(MIN_HEIGHT_TAP.test('TAP_ICON_LG')).toBe(true)
    expect(MIN_HEIGHT_TAP.test('TAP')).toBe(true)
    // the raw class, for a hand-written fix that skips the constant
    expect(MIN_HEIGHT_TAP.test('min-h-[44px] md:min-h-0')).toBe(true)
  })

  it('MIN_HEIGHT_TAP does NOT fire on the select family, which is a height', () => {
    // If it did, every correctly-fixed select would report as wrongly fixed.
    expect(SELECT_HEIGHT_TAP.test('TAP_SELECT_MD')).toBe(true)
    expect(SELECT_HEIGHT_TAP.test('h-11 md:h-9')).toBe(true)
    expect(SELECT_HEIGHT_TAP.test('TAP_MD')).toBe(false)
    expect(SELECT_HEIGHT_TAP.test('min-h-[44px]')).toBe(false)
    // `h-11` must not match a longer arbitrary value that merely starts the same
    expect(SELECT_HEIGHT_TAP.test('h-110')).toBe(true)
    expect(SELECT_HEIGHT_TAP.test('h-1')).toBe(false)
    expect(SELECT_HEIGHT_TAP.test('h-10')).toBe(false)
  })

  it('CELL_HEIGHT_TAP accepts only the spellings that reach a table-cell', () => {
    // A table-cell's height is decided by the table layout algorithm, which
    // honours `height` as a MINIMUM and ignores `min-height` outright. Measured
    // in WebKit at 390 against a real <table>, on demand/DemandTable.tsx's own
    // `<th>` classes: 29px bare, 29px with TAP_MD, 45px with h-11. #1025 shipped
    // three sortable headers "fixed" the first way, which moved nothing.
    expect(CELL_HEIGHT_TAP.test('TAP_CELL_MD')).toBe(true)
    expect(CELL_HEIGHT_TAP.test('h-11 md:h-auto')).toBe(true)
    // A <td> whose parent <tr> carries TAP_ROW_MD is already floored by it.
    expect(CELL_HEIGHT_TAP.test('touch-manipulation [&>td]:h-11 md:[&>td]:h-auto')).toBe(true)
    // …and the min-height families, which are exactly what must NOT pass.
    expect(CELL_HEIGHT_TAP.test('TAP_MD')).toBe(false)
    expect(CELL_HEIGHT_TAP.test('TAP_ICON_MD')).toBe(false)
    expect(CELL_HEIGHT_TAP.test('min-h-[44px] md:min-h-0')).toBe(false)
    // 🚨 No `(?:SM|MD|LG)` alternation, for the same reason TAP_ROW_MD has none:
    // a variant that does not exist is `undefined` at runtime and emits no CSS,
    // so a regex that accepted its NAME would certify a control that has no
    // floor at all. `lib/ui/tap-target.ts` exports exactly one of these.
    expect(CELL_HEIGHT_TAP.test('TAP_CELL_SM')).toBe(false)
    expect(CELL_HEIGHT_TAP.test('TAP_CELL_ALWAYS')).toBe(false)
    // `h-11` must not match a longer arbitrary value that merely starts the same
    expect(CELL_HEIGHT_TAP.test('h-110')).toBe(true)
    expect(CELL_HEIGHT_TAP.test('h-10')).toBe(false)
  })

  it('ROW_HEIGHT_TAP accepts only the spellings that reach a table-ROW', () => {
    // The mirror of CELL_HEIGHT_TAP one element out. A row's height is decided
    // by its cells, so a min-height on the <tr> is advisory and moves nothing:
    // measured in WebKit at 390 against a real <table>, on
    // ManhoursDeviationView's SA subtotal row — 37.5px bare, 37.5px with
    // TAP_MD, 44px with TAP_ROW_MD (e2e/tap-targets/reports-slice-probe.mjs).
    expect(ROW_HEIGHT_TAP.test('TAP_ROW_MD')).toBe(true)
    expect(ROW_HEIGHT_TAP.test('touch-manipulation [&>td]:h-11 md:[&>td]:h-auto')).toBe(true)
    // …and every min-height family, which is exactly what must NOT pass.
    expect(ROW_HEIGHT_TAP.test('TAP_MD')).toBe(false)
    expect(ROW_HEIGHT_TAP.test('TAP_ICON_MD')).toBe(false)
    expect(ROW_HEIGHT_TAP.test('min-h-[44px] md:min-h-0')).toBe(false)
    // 🚨 No alternation, same reason as TAP_CELL_MD: TAP_ROW_SM does not exist,
    // interpolates to `undefined`, and emits no CSS — so a regex that accepted
    // the NAME would certify a row with no floor at all.
    expect(ROW_HEIGHT_TAP.test('TAP_ROW_SM')).toBe(false)
    expect(ROW_HEIGHT_TAP.test('TAP_ROW_LG')).toBe(false)
    expect(ROW_HEIGHT_TAP.test('TAP_ROW_ALWAYS')).toBe(false)
    // A plain `h-11` on the <tr> itself is NOT a floor — `height` on a
    // table-row is as advisory as `min-height` is; only the cells carry one.
    expect(ROW_HEIGHT_TAP.test('h-11')).toBe(false)
  })

  it('MIN_HEIGHT_TAP does not match TAP_ROW_MD or TAP_CELL_MD', () => {
    // The two passes have to disagree about these names or the arms are dead:
    // a <tr> correctly sized with TAP_ROW_MD must not read as "carries a
    // min-height family", or the row arm would report every correct row.
    expect(MIN_HEIGHT_TAP.test('TAP_ROW_MD')).toBe(false)
    expect(MIN_HEIGHT_TAP.test('TAP_CELL_MD')).toBe(false)
    // …while the spelling the arms exist to catch does match.
    expect(MIN_HEIGHT_TAP.test('TAP_MD')).toBe(true)
  })

  it('HAS_BOX recognises every display that takes an <a> out of the inline flow', () => {
    for (const c of ['inline-flex', 'flex', 'grid', 'block', 'inline-block', 'absolute', 'fixed']) {
      expect(HAS_BOX.test(`text-blue-600 ${c} items-center`)).toBe(true)
    }
    // …and nothing that only LOOKS like one. `inline` alone is the default and
    // is exactly the state that makes min-height inert; a class merely
    // containing the substring is not a display.
    expect(HAS_BOX.test('text-blue-600 hover:underline')).toBe(false)
    expect(HAS_BOX.test('md:inline')).toBe(false)
    expect(HAS_BOX.test('blocked-out')).toBe(false)
    expect(HAS_BOX.test('flexible')).toBe(false)
  })

  it('TAP_IDENT reads identifiers, not prose', () => {
    const idents = (s: string) => [...s.matchAll(TAP_IDENT)].map((m) => m[0])
    expect(idents('className={TAP_MD}')).toEqual(['TAP_MD'])
    expect(idents('cn(TAP_SELECT_MD, TAP_ICON_MD)')).toEqual(['TAP_SELECT_MD', 'TAP_ICON_MD'])
    // The trailing-underscore form appears in docblocks (`TAP_SLOP_*`) and is
    // not an identifier — matching it made the guard demand an import for a
    // constant that does not exist.
    expect(idents('the TAP_SLOP_ family')).toEqual([])
    // A word merely starting with TAP is not one either.
    expect(idents('TAPESTRY')).toEqual([])
    expect(idents('const TAP = TAP_LG')).toEqual(['TAP', 'TAP_LG'])
  })
})

// ---------------------------------------------------------------------------
// The phone-reachable queue-column pass (PR #1086's five false markers).
//
// 🚨 This pass fails OPEN, which is the reverse of everything above it. A
// missing `TAP_*` that the guard cannot see is reported as a violation — noisy
// and safe. A false `tap-ok:` reason that the guard cannot see is reported as
// nothing at all, and the marker goes on suppressing a real 36px control under
// a green run. So both halves are table-driven and every row is run three
// ways, the shape `view-invoker-matchers.test.ts` uses:
//
//   CONTROL   the ordinary spelling IS matched — without it a row of `false`
//             results proves only that the regex is dead;
//   ROW       the row itself lands on the side it belongs on;
//   TRAILING  a real claim appended to the row is still caught, so a long
//             innocent preamble cannot blind the matcher.
// ---------------------------------------------------------------------------

/** Reasons that assert a phone cannot reach the control. All must MATCH. */
const CLAIM_FAMILY: Array<[string, string]> = [
  [
    'the #1086 augmentation-queue spelling, claim on the second line',
    'tap-ok: dense <td> in the md:block desktop table (QueuePageShell) — the ' +
      "row must not grow. Never rendered below md: the phone card's `primary` " +
      'shows detachment_name as plain text (no equivalent link there).',
  ],
  [
    'the #1086 accessibility-columns spelling',
    'tap-ok: desktop-only table column — addressFixMobileFields.primary below ' +
      'renders the guard name as a plain span on the phone card; this render ' +
      'is never reached there.',
  ],
  ['hyphenless "desktop only"', 'tap-ok: desktop only reconciliation grid'],
  ['the "desk-only" contraction', 'tap-ok: no phone layout — a desk-only paste-and-reconcile tool'],
  ['a wrapper class quoted as the mechanism', 'tap-ok: sits inside a hidden md:block wrapper'],
  ['a non-md breakpoint', 'tap-ok: never shown below lg — the lg table is the only renderer'],
  ['"not rendered on a phone"', 'tap-ok: not rendered on a phone; the card list replaces it'],
  ['"is not visible on mobile"', 'tap-ok: this column is not visible on mobile at all'],
]

/** Reasons that are real exceptions, not reachability claims. None may match —
 *  a density trade-off stays a legitimate thing to write on these pages, and
 *  turning it red would push authors to restructure working code. */
const DENSITY_FAMILY: Array<[string, string]> = [
  [
    'the density trade-off, which is the reason that SHOULD survive',
    'tap-ok: dense <td> in the approved-UIR table — growing it inflates every ' +
      'row; the card-view copy of this link is the grown one',
  ],
  [
    'an asChild pair (the four live markers in DetachmentsClient)',
    'tap-ok: asChild pair — the wrapping DropdownMenuItem primitive already ' +
      'carries TAP_MD + flex, merged onto this Link via Radix Slot',
  ],
  ['a stretched overlay', 'tap-ok: stretched absolute inset-0 overlay — the card is the real target'],
  ['a full-screen backdrop', 'tap-ok: full-screen backdrop, not a control a thumb aims at'],
  ['an inline prose link', 'tap-ok: inline prose link mid-sentence — sizing it breaks the line box'],
  [
    'a fixed-size switch',
    'tap-ok: iOS-style toggle switch — the fixed w-10 h-6 pill IS the metaphor',
  ],
  [
    'a word that merely contains "desktop"',
    'tap-ok: rendered by the desktop shell and the phone card alike; sized by its parent',
  ],
]

/** The control: the plainest possible claim. If this stops matching, every
 *  `false` below is meaningless. */
const CLAIM_CONTROL = 'tap-ok: desktop-only column'
/** Appended to a row to prove a long innocent preamble does not blind it. */
const CLAIM_TAIL = ' Never rendered below md.'

describe('PHONE_REACHABILITY_CLAIM', () => {
  it('CONTROL — the ordinary spelling of a claim is matched', () => {
    expect(PHONE_REACHABILITY_CLAIM.test(CLAIM_CONTROL)).toBe(true)
  })

  for (const [label, reason] of CLAIM_FAMILY) {
    it(`matches a reachability claim: ${label}`, () => {
      expect(PHONE_REACHABILITY_CLAIM.test(CLAIM_CONTROL)).toBe(true)
      expect(PHONE_REACHABILITY_CLAIM.test(reason)).toBe(true)
      expect(PHONE_REACHABILITY_CLAIM.test(reason + CLAIM_TAIL)).toBe(true)
    })
  }

  for (const [label, reason] of DENSITY_FAMILY) {
    it(`leaves a real exception alone: ${label}`, () => {
      expect(PHONE_REACHABILITY_CLAIM.test(CLAIM_CONTROL)).toBe(true)
      expect(PHONE_REACHABILITY_CLAIM.test(reason)).toBe(false)
      // …and the matcher is not blinded by the innocent text in front of it.
      expect(PHONE_REACHABILITY_CLAIM.test(reason + CLAIM_TAIL)).toBe(true)
    })
  }

  it('does not read "there" as a claim without a negated render verb', () => {
    expect(PHONE_REACHABILITY_CLAIM.test('tap-ok: the label is over there')).toBe(false)
  })
})

/** `tapOkMarkers` reads the spans `stripComments` recorded, so drive it the
 *  same way the guard does rather than hand-building spans. */
const markersOf = (raw: string) => {
  const report: { spans?: [number, number][] } = {}
  const src = stripComments(raw, report)
  return tapOkMarkers(raw, src, report.spans ?? [])
}

describe('tapOkMarkers', () => {
  it('CONTROL — a plain line-comment marker is read, with its line', () => {
    const got = markersOf(['const a = 1', '// tap-ok: a plain reason', '<Link />'].join('\n'))
    expect(got).toEqual([{ line: 2, reason: 'tap-ok: a plain reason' }])
  })

  it('joins the continuation lines a multi-line reason runs onto', () => {
    // The #1086 shape exactly: the load-bearing sentence is NOT on the marker's
    // own line. A reader that stops at the first line sees a density exception.
    const got = markersOf(
      [
        '    // tap-ok: dense <td> in the desktop table — the',
        '    // row must not grow. Never rendered below md.',
        '    render: (r) => <Link />',
      ].join('\n'),
    )
    expect(got).toHaveLength(1)
    expect(got[0].reason).toBe(
      'tap-ok: dense <td> in the desktop table — the row must not grow. Never rendered below md.',
    )
    expect(PHONE_REACHABILITY_CLAIM.test(got[0].reason)).toBe(true)
  })

  it('reads a JSX-braced block comment, including a multi-line one', () => {
    const got = markersOf(
      ['{/* tap-ok: desktop-only table', '    column — the card shows it plain */}', '<Link />'].join('\n'),
    )
    expect(got).toEqual([
      { line: 1, reason: 'tap-ok: desktop-only table column — the card shows it plain' },
    ])
  })

  it('reads a marker written INSIDE the opening tag', () => {
    const got = markersOf('<Link /* tap-ok: inline prose link */ href="/x">n</Link>')
    expect(got).toEqual([{ line: 1, reason: 'tap-ok: inline prose link' }])
  })

  it('reads the data-tap-ok attribute spelling, which is not a comment at all', () => {
    // OPT_OUT honours both spellings; a pass that read only comments would let
    // the attribute form through in silence.
    const got = markersOf('<a data-tap-ok="desktop-only column" href="/x">n</a>')
    expect(got).toEqual([{ line: 1, reason: 'tap-ok: desktop-only column' }])
    expect(OPT_OUT.test('data-tap-ok="desktop-only column"')).toBe(true)
  })

  it('does NOT annex the paragraph after a blank line', () => {
    const got = markersOf(
      ['// tap-ok: dense row', '', '// Never rendered below md — about something else', '<Link />'].join('\n'),
    )
    expect(got).toEqual([{ line: 1, reason: 'tap-ok: dense row' }])
    expect(PHONE_REACHABILITY_CLAIM.test(got[0].reason)).toBe(false)
  })

  it('gives each of two adjacent markers only its own reason', () => {
    const got = markersOf(
      ['// tap-ok: first, a dense row', '// tap-ok: second, desktop-only', '<Link />'].join('\n'),
    )
    expect(got).toEqual([
      { line: 1, reason: 'tap-ok: first, a dense row' },
      { line: 2, reason: 'tap-ok: second, desktop-only' },
    ])
    expect(PHONE_REACHABILITY_CLAIM.test(got[0].reason)).toBe(false)
    expect(PHONE_REACHABILITY_CLAIM.test(got[1].reason)).toBe(true)
  })

  it('does NOT read marker-shaped text inside a string literal as a marker', () => {
    // The #1084 family, one guard over: a `//` inside a template literal is
    // rendered TEXT, not a comment. Inheriting the stripper's string-awareness
    // is what makes this right for free.
    const got = markersOf('const q = `select id // tap-ok: not a comment`\n<Link />')
    expect(got).toEqual([])
  })

  it('TRAILING — a real marker after any of the above is still found', () => {
    const got = markersOf(
      [
        'const q = `// tap-ok: not a comment`',
        '{/* tap-ok: first */}',
        '',
        '// tap-ok: desktop-only, and this one counts',
        '<Link />',
      ].join('\n'),
    )
    expect(got.map((g) => g.line)).toEqual([2, 4])
    expect(PHONE_REACHABILITY_CLAIM.test(got[1].reason)).toBe(true)
  })
})

/** Same driving as `markersOf` — the guard computes this per file from the
 *  spans `stripComments` recorded. */
const optOutLinesOf = (raw: string) => {
  const report: { spans?: [number, number][] } = {}
  const src = stripComments(raw, report)
  return [...reasonedMarkerLines(raw, src, report.spans ?? [])].sort((a, b) => a - b)
}

describe('reasonedMarkerLines', () => {
  // Each row is run THREE ways, the shape `check-view-invoker`'s table uses:
  // CONTROL (the ordinary spelling IS honoured — without it a zero result
  // proves nothing), HIDDEN (this text must NOT suppress), and the assertion
  // that `OPT_OUT` — the raw-line test this replaced — disagrees, which is what
  // makes each HIDDEN row a real fix rather than a restatement.
  const CONTROL: Array<[string, string]> = [
    ['a line comment', '// tap-ok: dense row, must not grow'],
    ['a JSX-braced block comment', '{/* tap-ok: dense row, must not grow */}'],
    ['a block comment', '/* tap-ok: dense row, must not grow */'],
    ['an in-tag line comment', '<td // tap-ok: dense row, must not grow'],
  ]
  for (const [label, text] of CONTROL) {
    it(`CONTROL — ${label} is honoured`, () => {
      expect(optOutLinesOf(text)).toEqual([1])
    })
  }

  it('CONTROL — the data attribute spelling is honoured (it is code, not a comment)', () => {
    expect(optOutLinesOf('<td data-tap-ok="dense row" />')).toEqual([1])
  })

  const HIDDEN: Array<[string, string]> = [
    [
      'a marker inside a multi-line template literal',
      ['const q = `', '  id, name // tap-ok: dense row, must not grow', '`'].join('\n'),
    ],
    [
      'a marker inside a single-quoted string',
      "const label = 'see // tap-ok: dense row, must not grow'",
    ],
  ]
  for (const [label, text] of HIDDEN) {
    it(`HIDDEN — ${label} does NOT suppress`, () => {
      expect(optOutLinesOf(text)).toEqual([])
      // …and the raw-line test this replaced DID accept it. Without this the
      // row would pass even if the hole had never existed.
      expect(text.split('\n').some((l) => OPT_OUT.test(l))).toBe(true)
    })
  }

  it('rejects a reasonless marker in either spelling, exactly as OPT_OUT did', () => {
    expect(optOutLinesOf('{/* tap-ok: */}')).toEqual([])
    expect(optOutLinesOf('{/* tap-ok:*/}')).toEqual([])
    expect(optOutLinesOf('<td data-tap-ok="" />')).toEqual([])
    expect(optOutLinesOf('{/* tap-ok */}')).toEqual([])
  })

  it('TRAILING — a real marker after a hidden one is still honoured, on its own line', () => {
    const raw = [
      'const q = `// tap-ok: not a comment`',
      '// tap-ok: dense row, must not grow',
      '<td />',
    ].join('\n')
    expect(optOutLinesOf(raw)).toEqual([2])
  })
})

describe('resolveImportSpec / normalizeRelative', () => {
  const tree = new Set([
    'app/dashboard/admin/clients/idof/augmentation/augmentation-queue-config.tsx',
    'components/admin/queue-page/types.ts',
    'lib/accessibility/config.ts',
    'components/cards/index.tsx',
  ])
  const exists = (f: string) => tree.has(f)

  it('resolves the @/ alias, a relative sibling, a parent hop and an index file', () => {
    expect(
      resolveImportSpec('@/components/admin/queue-page/types', 'app/x/Client.tsx', exists),
    ).toBe('components/admin/queue-page/types.ts')
    expect(
      resolveImportSpec(
        './augmentation-queue-config',
        'app/dashboard/admin/clients/idof/augmentation/AugmentationQueueClient.tsx',
        exists,
      ),
    ).toBe('app/dashboard/admin/clients/idof/augmentation/augmentation-queue-config.tsx')
    expect(
      resolveImportSpec('../../../../../lib/accessibility/config', 'app/a/b/c/d/X.tsx', exists),
    ).toBe('lib/accessibility/config.ts')
    expect(resolveImportSpec('@/components/cards', 'app/x/Client.tsx', exists)).toBe(
      'components/cards/index.tsx',
    )
  })

  it('returns null for a package, and for a path that is not in the tree', () => {
    // A bare specifier is node_modules — following it would walk out of the repo.
    expect(resolveImportSpec('react', 'app/x/Client.tsx', exists)).toBe(null)
    expect(resolveImportSpec('@radix-ui/react-dialog', 'app/x/Client.tsx', exists)).toBe(null)
    expect(resolveImportSpec('./nope', 'app/x/Client.tsx', exists)).toBe(null)
  })

  it('normalizeRelative collapses . and .. without touching the repo root', () => {
    expect(normalizeRelative('app/a/../b/./c')).toBe('app/b/c')
    expect(normalizeRelative('app/a/b/../../c')).toBe('app/c')
  })
})

describe('QUEUE_VIEW_FLAG / QUEUE_COLUMN_DECL / IMPORT_FROM', () => {
  it('QUEUE_VIEW_FLAG reads either flag, set to true, in a config literal', () => {
    expect(QUEUE_VIEW_FLAG.test('    mobileViewToggle: true,')).toBe(true)
    expect(QUEUE_VIEW_FLAG.test('    desktopCardView: true,')).toBe(true)
    // An explicit `false` is a page that does NOT expose the table to a phone,
    // and a prop merely NAMED in a type or a prose line is not a setting.
    expect(QUEUE_VIEW_FLAG.test('    desktopCardView: false,')).toBe(false)
    expect(QUEUE_VIEW_FLAG.test('  desktopCardView?: boolean')).toBe(false)
    expect(QUEUE_VIEW_FLAG.test('a page setting desktopCardView shows the switch')).toBe(false)
  })

  it('QUEUE_COLUMN_DECL matches a queue column or mobile-field declaration', () => {
    expect(QUEUE_COLUMN_DECL.test('export const cols: ColumnDef<Row>[] = [')).toBe(true)
    expect(QUEUE_COLUMN_DECL.test('const f: MobileFieldsConfig<Row> = {')).toBe(true)
    expect(QUEUE_COLUMN_DECL.test('import type { ColumnDef } from "@/lib/dashboard/csv-export"')).toBe(
      false,
    )
  })

  it('IMPORT_FROM reads static, re-exported and dynamic specifiers', () => {
    const specs = (s: string) => {
      IMPORT_FROM.lastIndex = 0
      return [...s.matchAll(IMPORT_FROM)].map((m) => m[1] ?? m[2])
    }
    expect(
      specs(
        [
          "import X from './a'",
          "import type { Y } from '@/b'",
          "export { Z } from '../c'",
          "const M = await import('@/d')",
        ].join('\n'),
      ),
    ).toEqual(['./a', '@/b', '../c', '@/d'])
  })
})
