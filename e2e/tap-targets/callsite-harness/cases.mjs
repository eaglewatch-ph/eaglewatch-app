// e2e/tap-targets/callsite-harness/cases.mjs
//
// The structural shapes behind the 42 admin Checkbox/Switch call sites, as
// literal class strings, so a headless WebKit can measure what a thumb can
// actually reach BEFORE and AFTER the fix.
//
// 🚨 This file lives inside the repo on purpose. Tailwind only emits classes it
// finds in SOURCE, and the "before" strings have been edited out of the app
// tree — a harness in a scratch dir (or any dot-dir, which auto-detection
// skips) renders those elements unstyled, which reads exactly like "no
// change". #1012 lost a run to that. `verify-css.mjs` positive-controls it.
//
// The class strings below are copied from the real call sites. The AFTER
// strings are built with the app's own `cn()` (clsx + tailwind-merge) in
// build.mjs — raw concatenation leaves two competing `min-h-` classes on one
// element and invents regressions the app never ships.

// The three primitives' own class strings, lifted from components/ui/.
export const CHECKBOX_CLS =
  'peer size-4 shrink-0 rounded-[4px] border border-input shadow-xs transition-shadow outline-none'
export const SWITCH_CLS =
  'peer group/switch inline-flex shrink-0 items-center rounded-full border border-transparent shadow-xs transition-all outline-none h-[1.15rem] w-8 bg-input'
export const SWITCH_SM_CLS =
  'peer group/switch inline-flex shrink-0 items-center rounded-full border border-transparent shadow-xs transition-all outline-none h-3.5 w-6 bg-input'
export const LABEL_CLS =
  'flex items-center gap-2 text-sm leading-none font-medium select-none'

export const TAP_MD = 'min-h-[44px] md:min-h-0 touch-manipulation'
export const TAP_ICON_MD =
  'min-h-[44px] min-w-[44px] md:min-h-0 md:min-w-0 touch-manipulation'
// The width-fitting slop (`w-fit`), for a control whose own CSS does NOT fix
// its width — a native <input type=checkbox> in a table cell. Its sibling
// TAP_SLOP_FIXED_MD exists for the ones that do (a Switch's `w-8`).
export const TAP_SLOP_MD =
  "relative w-fit touch-manipulation before:absolute before:content-[''] before:left-1/2 before:top-1/2 before:h-11 before:w-11 before:-translate-x-1/2 before:-translate-y-1/2 md:before:hidden"
export const TAP_SLOP_FIXED_MD =
  "relative touch-manipulation before:absolute before:content-[''] before:left-1/2 before:top-1/2 before:h-11 before:w-11 before:-translate-x-1/2 before:-translate-y-1/2 md:before:hidden"

/**
 * Each case renders a stack/row of `n` controls. `wrapper` is the element that
 * forwards the tap (a <label>), `control` is the Radix root (`<button
 * role="checkbox">` / `role="switch"` — NOT an <input>, which is why the
 * ::before slop paints at all).
 *
 * `after.wrapper` / `after.control` are the classes ADDED by this PR; build.mjs
 * merges them onto the base through `cn`.
 */
// The three primitives that DO take a `size` prop but whose largest variant is
// still under 44px, so every call site is short by construction. These are
// plain <button>s with no forwarding label, so the shape is different: a group
// track plus its items, and the thing that can go wrong is the ITEM overflowing
// the TRACK — the coupling #1012 measured on TabsList/TabsTrigger.
const TOGGLE_ITEM_SM = // toggleVariants({ size: 'sm' }) + the group item extras
  'inline-flex items-center justify-center gap-2 rounded-md text-sm font-medium whitespace-nowrap border border-input h-8 min-w-8 px-1.5 w-auto min-w-0 shrink-0 px-3'
const TOGGLE_CHIP =
  'inline-flex items-center justify-center gap-2 whitespace-nowrap border border-transparent h-8 rounded-full bg-gray-100 px-2.5 text-xs font-semibold text-gray-500'
const SELECT_TRIGGER = // components/ui/select.tsx SelectTrigger, size=default
  'flex w-fit items-center justify-between gap-2 rounded-md border border-input bg-transparent px-3 py-2 text-sm whitespace-nowrap h-9'
const SELECT_TRIGGER_SM =
  'flex w-fit items-center justify-between gap-2 rounded-md border border-input bg-transparent px-3 py-2 text-sm whitespace-nowrap h-8'

// ---------------------------------------------------------------------------
// PR C — the other 145 controls in the same 20 admin files
// ---------------------------------------------------------------------------
//
// #1017 and #1020 sized the Checkbox/Switch and Toggle/SelectTrigger call sites
// in these files but deliberately left them OFF the `lint:tap` allowlist,
// because listing a file demands every control in it. These are the remaining
// shapes, as literal class strings lifted from `components/ui/button.tsx`,
// `input.tsx` and the call sites themselves.
//
// The two `CONTROL-` cases here are the load-bearing ones. Both are the
// *plausible wrong fix*, and both must keep FAILING at 390 — a harness that
// stops seeing them has gone blind, and every green above it means nothing.
const BUTTON_BASE =
  'inline-flex shrink-0 items-center justify-center gap-2 rounded-md text-sm font-medium whitespace-nowrap'
const BTN_DEFAULT = BUTTON_BASE + ' h-9 px-4 py-2' // size="default", and what AlertDialogAction/Cancel render through
const BTN_SM = BUTTON_BASE + ' h-8 gap-1.5 rounded-md px-3' // size="sm"
const BTN_ICON_H7 = BUTTON_BASE + ' size-9 h-7 w-7' // size="icon" + the call site's h-7 w-7
const INPUT_CLS = // components/ui/input.tsx
  'h-9 w-full min-w-0 rounded-md border border-input bg-transparent px-3 py-1 text-base md:text-sm'
const SELECT_H9 = 'h-9 rounded border px-2 text-base md:text-sm' // training/ModuleEditor.tsx:480
const TEXTAREA_CLS = 'w-full rounded border px-2 py-1 text-sm'
const INLINE_TXT_BTN = 'text-xs text-indigo-600' // training/ModuleEditor.tsx:209
const INLINE_ANCHOR = 'text-blue-600 hover:underline' // rbtd/DisciplineEndorsementTab.tsx:166

const TAP_SELECT_MD = 'h-11 md:h-9 touch-manipulation'
// The table-cell family, added in slice 2 of the admin sweep. `height`, not
// `min-height`, for the reason the two `table-cell-*` cases at the bottom of
// SIZED_CASES measure — and the reason `TAP_ROW_MD` already spells its own
// floor `[&>td]:h-11` rather than reaching for a min-height.
const TAP_CELL_MD = 'touch-manipulation h-11 md:h-auto'

export const SIZED_CASES = [
  {
    id: 'button-row-sm',
    site: 'reports-trash/TrashClient.tsx:314 · roster-builder/RosterBuilderClient.tsx:109 · document-types/DocumentTypesManager.tsx:234',
    note: 'Button size="sm" is h-8 — the most common shape in these 20 files',
    sized: true,
    group: 'flex items-center gap-2 w-[360px] p-3',
    item: BTN_SM,
    afterItem: TAP_MD,
    labels: ['Restore', 'Purge', 'Clear'],
  },
  {
    id: 'button-default-footer',
    site: 'rbtd/IasFormSheet.tsx:323 · admin-classifications/UserEditSheet.tsx:176 · the AlertDialogAction/Cancel pair',
    note: 'size="default" is h-9; AlertDialogAction/Cancel render through this same Button',
    sized: true,
    group: 'flex justify-end gap-2 w-[360px] p-3',
    item: BTN_DEFAULT,
    afterItem: TAP_MD,
    labels: ['Cancel', 'Save'],
  },
  {
    id: 'icon-button-row-h7',
    site: 'post-inspections/[detachmentId]/form/QuestionCard.tsx:72-75',
    note: 'four 28px icon buttons in one row — TAP_ICON_MD makes each 44x44, so this is also the scrollWidth test at 390',
    sized: true,
    group: 'flex items-center justify-end gap-1 w-[360px] p-3',
    item: BTN_ICON_H7,
    afterItem: TAP_ICON_MD,
    labels: ['↑', '↓', '⧉', '✕'],
  },
  {
    id: 'native-select-h9',
    site: 'training/ModuleEditor.tsx:480 · post-inspections/AssignmentsEditor.tsx:304 · rbtd/IasFormSheet.tsx:112',
    note: 'TAP_SELECT_MD is `h-11`, not a min-height — this is the case the constant exists for',
    sized: true,
    tag: 'select',
    group: 'flex flex-col gap-2 w-[300px] p-3',
    item: SELECT_H9,
    afterItem: TAP_SELECT_MD,
    labels: ['Weeks', 'All guards'],
  },
  {
    // POSITIVE CONTROL — the wrong fix, and the one that looks right everywhere
    // except on the device it matters on. WebKit ignores `min-height` on a
    // native <select> and throws the padding away with it, so TAP_MD leaves a
    // ~23px control — SMALLER than the 36px it started at. Chromium, a desktop
    // screenshot and getBoundingClientRect all report 44px. This case must keep
    // failing at 390, or the harness is certifying the bug it exists to catch.
    id: 'CONTROL-select-with-min-h',
    site: 'the plausible wrong fix: TAP_MD on a native <select> instead of TAP_SELECT_MD',
    note: 'must FAIL: WebKit ignores min-height on a select and discards its padding too',
    expectFail: true,
    sized: true,
    tag: 'select',
    group: 'flex flex-col gap-2 w-[300px] p-3',
    item: SELECT_H9,
    afterItem: TAP_MD,
    labels: ['Weeks', 'All guards'],
  },
  {
    id: 'native-select-h8-pinned',
    site: 'training/ModuleEditor.tsx:432,439 · post-inspections/AssignmentsEditor.tsx:304',
    note: 'a select that ALREADY had h-8 keeps it: TAP_SELECT_MD + md:h-8, so desktop does not move',
    sized: true,
    tag: 'select',
    group: 'flex flex-col gap-2 w-[300px] p-3',
    item: 'h-8 rounded border px-2 text-base md:text-sm',
    afterItem: TAP_SELECT_MD + ' md:h-8',
    labels: ['months', 'this module only'],
  },
  {
    id: 'native-select-no-height',
    site: 'rbtd/IasFormSheet.tsx:112,208 · rbtd/BasicInfoTab.tsx:103 (inputCls() has no height)',
    note: 'the one family whose desktop half is a pinned value — `md:h-auto` is the 23px WebKit row, so it cannot revert to nothing',
    desktopChangeOk:
      'TAP_SELECT_MD pins md:h-9; these selects had no height class at all, so desktop gains a few px. Same trade as PaginationFooter in #1004 — there is no md:h-auto that is safe on an iPad.',
    sized: true,
    tag: 'select',
    group: 'flex flex-col gap-2 w-[300px] p-3',
    item: 'w-full rounded border border-gray-300 px-2 py-1 text-base md:text-sm',
    afterItem: TAP_SELECT_MD,
    labels: ['Back to duty', 'Suspension'],
  },
  {
    id: 'input-h9-stack',
    site: 'document-types/DocumentTypesManager.tsx:254 · post-inspections/GeneralCard.tsx:122',
    note: 'min-height DOES work on an <input> and beats the primitive h-9 — the opposite of the select',
    sized: true,
    tag: 'input',
    group: 'flex flex-col gap-2 w-[300px] p-3',
    item: INPUT_CLS,
    afterItem: TAP_MD,
    labels: ['Document type', 'Renewal window'],
  },
  {
    id: 'textarea-unsized',
    site: 'rbtd/BasicInfoTab.tsx:135 · rbtd/IasFormSheet.tsx:171',
    sized: true,
    tag: 'textarea',
    group: 'flex flex-col gap-2 w-[300px] p-3',
    item: TEXTAREA_CLS,
    afterItem: TAP_MD,
    labels: ['Reason'],
  },
  {
    id: 'inline-text-button-row',
    site: 'training/ModuleEditor.tsx:209-216',
    note: 'a bare <button> computes to inline-block, so min-height lands without help',
    sized: true,
    group: 'flex items-center justify-end gap-2 w-[360px] p-3',
    item: INLINE_TXT_BTN,
    afterItem: TAP_MD,
    labels: ['▶ Preview', 'Replace', 'remove'],
  },
  {
    id: 'inline-button-flex',
    site: 'training/ModuleEditor.tsx:62,209-216,541 · notifications/settings/MasterPauseCard.tsx:85',
    note: 'a <button> is inline-block, so min-height lands — but without items-center the label sits at the TOP of the 44px box, and inline-flex is what centres it. Measures what that display change costs on desktop.',
    sized: true,
    group: 'w-[300px] p-3',
    item: INLINE_TXT_BTN,
    afterItem: TAP_MD + ' inline-flex items-center md:inline-block',
    labels: ['▶ Preview'],
  },
  {
    id: 'inline-anchor',
    site: 'rbtd/DisciplineEndorsementTab.tsx:166 · admin-classifications/PermissionsMatrix.tsx:167',
    note: 'an <a> is a non-replaced INLINE box — min-height only lands once inline-flex is added',
    sized: true,
    tag: 'a',
    // 🚨 NOT a flex container. A flex item is BLOCKIFIED, so min-height would
    // land on a bare <a> and the control below would pass for the wrong reason —
    // it did, on the first run. The real call sites (a <th>, a card <div>) put
    // the anchor in normal inline flow, which is where the trap actually bites.
    group: 'w-[300px] p-3',
    item: INLINE_ANCHOR,
    afterItem: TAP_MD + ' inline-flex items-center md:inline',
    labels: ['View the signed endorsement'],
  },
  {
    // POSITIVE CONTROL — the same anchor with the constant and WITHOUT
    // `inline-flex items-center`. `min-height` does not apply to a non-replaced
    // inline element, so the class compiles, `npm run lint:tap` goes green, and
    // the target stays a ~18px line box. Must keep failing at 390.
    id: 'CONTROL-inline-anchor-no-flex',
    site: 'the plausible wrong fix: TAP_MD on a bare inline <a>',
    note: 'must FAIL: min-height does not apply to a non-replaced inline box',
    expectFail: true,
    sized: true,
    tag: 'a',
    // 🚨 NOT a flex container. A flex item is BLOCKIFIED, so min-height would
    // land on a bare <a> and the control below would pass for the wrong reason —
    // it did, on the first run. The real call sites (a <th>, a card <div>) put
    // the anchor in normal inline flow, which is where the trap actually bites.
    group: 'w-[300px] p-3',
    item: INLINE_ANCHOR,
    afterItem: TAP_MD,
    labels: ['View the signed endorsement'],
  },
  {
    id: 'toggle-group-h8-track',
    site: 'supervisors-portal/manhour-audits/AuditsClient.tsx:683 · notifications/settings/EmailViewFilter.tsx:30',
    note: 'the item AND the group carry h-8 — a min-h on the item alone overflows the track',
    sized: true,
    group: 'group/toggle-group flex w-fit items-center rounded-md h-8',
    afterGroup: 'group/toggle-group flex w-fit items-center rounded-md h-auto md:h-8',
    item: TOGGLE_ITEM_SM + ' text-xs px-2.5 h-8',
    afterItem: TAP_MD,
    labels: ['All', 'DS', 'NS'],
  },
  {
    id: 'toggle-group-no-track',
    site: 'human-resources/fit/mismatches/MismatchesClient.tsx:121',
    note: 'group has no height of its own, so the item can simply grow',
    sized: true,
    group: 'group/toggle-group flex w-fit items-center rounded-md',
    item: TOGGLE_ITEM_SM,
    afterItem: TAP_MD,
    labels: ['All 12', 'Misfits 4', 'Over-qualified 8'],
  },
  {
    id: 'toggle-chips-wrap',
    site: 'human-resources/experience/awards/AwardsWorklistClient.tsx (the CHIP constant)',
    note: 'rounded-full chips that wrap — one file-local constant covers 7 call sites',
    sized: true,
    group: 'flex flex-wrap gap-1.5 w-[340px]',
    item: TOGGLE_CHIP,
    afterItem: TAP_MD,
    labels: ['All', '5 years', '10 years', '15 years', 'Overdue only'],
  },
  {
    id: 'select-trigger-h9',
    site: 'notifications/InboxFilters.tsx:88 · training/analytics/RecertAnalyticsClient.tsx:155',
    note: 'a Radix <button>, not a native <select> — min-height DOES land here',
    sized: true,
    group: 'flex flex-wrap items-center gap-2 w-[360px]',
    item: SELECT_TRIGGER + ' h-9 text-xs font-medium w-[140px]',
    afterItem: TAP_MD,
    labels: ['All sources', 'All severities', 'Unread'],
  },
  {
    id: 'select-trigger-h8',
    site: 'components/admin/manhour/CrosscheckTrendFilters.tsx:31',
    sized: true,
    group: 'flex flex-wrap items-center gap-2 w-[360px]',
    item: SELECT_TRIGGER_SM + ' w-[150px] text-xs',
    afterItem: TAP_MD,
    labels: ['Last 30 days', 'All detachments'],
  },
  // -------------------------------------------------------------------------
  // Slice 2 (deployment/) — the table-cell that takes the tap itself
  // -------------------------------------------------------------------------
  //
  // `demand/DemandTable.tsx` sorts by clicking the `<th>`, and its dense body
  // rows put the row link and two icon buttons in one `<td>`. Both were marked
  // `tap-ok:` on the grounds that the grid has no phone layout — but the reason
  // written into the file also claims min-height does not reach a table-cell at
  // all, and that claim needed measuring rather than asserting. `TAP_ROW_MD`
  // already spells its floor `[&>td]:h-11` for what looks like this reason, so
  // the guard's own constants imply an answer nobody has checked in WebKit.
  {
    // POSITIVE CONTROL — and the one that had already SHIPPED. #1025 sized three
    // sortable headers in `non-conforming-tags/NonConformingTagsTable.tsx` with
    // TAP_MD; measured here that moves them by zero pixels (29px before, 29px
    // after), while `h-11` takes the same cell to 45px. Must keep failing at 390.
    id: 'CONTROL-table-cell-min-h',
    site: 'the fix that shipped: TAP_MD on a sortable <th> (non-conforming-tags/NonConformingTagsTable.tsx:459,465,471)',
    note: 'must FAIL: a min-height does not reach a table-cell — the table layout algorithm honours only `height`',
    expectFail: true,
    sized: true,
    tag: 'th',
    group: 'w-[360px] text-[11px]',
    item: 'px-2 py-1.5 font-semibold whitespace-nowrap border-r bg-emerald-100',
    afterItem: TAP_MD,
    labels: ['REG DS', 'REG NS', 'AUG DS'],
  },
  {
    id: 'table-cell-tap-cell-md',
    site: 'demand/DemandTable.tsx sortable <th>s · non-conforming-tags/NonConformingTagsTable.tsx:459,465,471',
    note: 'TAP_CELL_MD — `height` on a table-cell IS a minimum by the table layout algorithm, which is why TAP_ROW_MD already spells its floor `[&>td]:h-11`',
    sized: true,
    tag: 'th',
    group: 'w-[360px] text-[11px]',
    item: 'px-2 py-1.5 font-semibold whitespace-nowrap border-r bg-emerald-100',
    afterItem: TAP_CELL_MD,
    labels: ['REG DS', 'REG NS', 'AUG DS'],
  },
  {
    id: 'select-trigger-size-sm',
    site: 'manhour/manpower-deviation/FilterBar.tsx:252',
    note: 'size="sm" — the smaller of the two variants, and still the same fix',
    sized: true,
    group: 'flex flex-col gap-2 w-[300px]',
    item: SELECT_TRIGGER_SM + ' w-full',
    afterItem: TAP_MD,
    labels: ['All clients', 'All detachments'],
  },
]

export const CASES = [
  {
    id: 'native-checkbox-row',
    site: 'admin/settings/SettingsForm.tsx:63 (a hand-rolled <input type=checkbox>)',
    note: 'the one shape that could NEVER take a slop — a replaced element has no ::before',
    container: 'space-y-4 w-[360px] p-4',
    n: 3,
    role: 'checkbox',
    nativeInput: true,
    control: 'h-4 w-4 rounded border-gray-300',
    beforeWrapperTag: 'div',
    wrapper: 'flex items-center gap-2',
    text: 'Enable SMS notifications',
    after: { wrapper: TAP_MD, control: '' },
  },
  {
    id: 'popover-stack',
    site: 'guard-movement/calendar/TypesFilterPopover.tsx:69',
    note: 'space-y-0.5 (2px) — the spacing that broke the primitive slop in #1012',
    container: 'space-y-0.5 w-72 p-3',
    n: 3,
    role: 'checkbox',
    control: CHECKBOX_CLS,
    wrapper: 'flex items-center gap-2 rounded px-1 py-1 cursor-pointer',
    text: 'Back to duty',
    after: { wrapper: TAP_MD, control: TAP_SLOP_FIXED_MD },
  },
  {
    // POSITIVE CONTROL — this is the approach #1012 implemented and reverted:
    // the slop on the primitive with nothing done to the row. It MUST fail, and
    // `expectFail` inverts the verdict so a harness that has stopped being able
    // to see the defect fails the run instead of quietly passing everything.
    id: 'CONTROL-slop-without-a-row',
    site: 'the reverted components/ui/checkbox.tsx change, at space-y-0.5',
    note: 'must FAIL: two 44px slops 26px apart — the upper glyph loses its own centre',
    expectFail: true,
    container: 'space-y-0.5 w-72 p-3',
    n: 3,
    role: 'checkbox',
    control: CHECKBOX_CLS,
    wrapper: 'flex items-center gap-2 rounded px-1 py-1',
    text: 'Back to duty',
    after: { wrapper: '', control: TAP_SLOP_FIXED_MD },
  },
  {
    id: 'label-stack-2',
    site: 'guard-movement/forms/rbtd/BasicInfoTab.tsx:113',
    container: 'space-y-2 w-[360px] p-3',
    n: 2,
    role: 'checkbox',
    control: CHECKBOX_CLS,
    wrapper: 'flex items-center gap-2 text-sm',
    text: 'Complete uniform & PPE',
    after: { wrapper: TAP_MD, control: TAP_SLOP_FIXED_MD },
  },
  {
    id: 'flexcol-gap2',
    site: 'expiring-files/document-types/DocumentTypesManager.tsx:327',
    container: 'flex flex-col justify-end gap-2 pb-1 w-[180px] p-3',
    n: 2,
    role: 'checkbox',
    control: CHECKBOX_CLS,
    wrapper: 'flex items-center gap-2 text-sm',
    text: 'Requires expiry date',
    after: { wrapper: TAP_MD, control: TAP_SLOP_FIXED_MD },
  },
  {
    id: 'wrap-row-gap3',
    site: 'post-inspections/[detachmentId]/AssignmentsEditor.tsx:240',
    note: 'horizontal chips that wrap — checks BOTH axes',
    container: 'flex flex-wrap items-center gap-3 text-xs w-[340px] p-3',
    n: 4,
    role: 'checkbox',
    control: CHECKBOX_CLS,
    wrapper: 'flex items-center gap-1.5',
    text: 'North quadrant',
    after: { wrapper: TAP_MD, control: TAP_SLOP_FIXED_MD },
  },
  {
    id: 'switch-in-label',
    site: 'post-inspections/[detachmentId]/AssignmentsEditor.tsx:218',
    container: 'flex items-center gap-2 p-3',
    n: 1,
    role: 'switch',
    control: SWITCH_CLS,
    wrapper: 'flex items-center gap-1.5 text-xs',
    text: 'Active',
    textFirst: true,
    after: { wrapper: TAP_MD, control: TAP_SLOP_FIXED_MD },
  },
  {
    id: 'switch-rows-between',
    site: 'settings/admin-classifications/UserEditSheet.tsx:125',
    note: 'justify-between: the Label is the 44px box, the Switch is 300px away',
    container: 'space-y-3 w-[360px] p-4',
    n: 3,
    role: 'switch',
    control: SWITCH_CLS,
    row: 'flex items-center justify-between gap-3',
    wrapper: 'font-normal',
    wrapperBase: LABEL_CLS,
    text: 'Department Manager',
    split: true,
    after: { wrapper: TAP_MD, control: TAP_SLOP_FIXED_MD },
  },
  {
    id: 'checkbox-rows-sep-label',
    site: 'settings/admin-classifications/UserEditSheet.tsx:155',
    container: 'space-y-3 w-[360px] p-4',
    n: 3,
    role: 'checkbox',
    control: CHECKBOX_CLS,
    row: 'flex items-center gap-2',
    wrapper: '',
    wrapperBase: LABEL_CLS,
    text: 'Operations',
    split: true,
    controlFirst: true,
    after: { wrapper: TAP_MD, control: TAP_SLOP_FIXED_MD },
  },
  {
    id: 'checkbox-rows-gap2',
    site: 'deployment/roster-builder/RosterBuilderClient.tsx:453',
    container: 'flex flex-col gap-2 w-[300px] p-3',
    n: 2,
    role: 'checkbox',
    control: CHECKBOX_CLS,
    row: 'flex items-center gap-2',
    wrapper: 'cursor-pointer text-sm font-normal',
    wrapperBase: LABEL_CLS,
    text: 'Hide discipline issues',
    split: true,
    controlFirst: true,
    after: { wrapper: TAP_MD, control: TAP_SLOP_FIXED_MD },
  },
  {
    id: 'screening-switch-rows',
    site: 'guard-movement/forms/shared/ScreeningCriteria.tsx:258',
    note: 'a bare <label htmlFor> with no className — needs inline-flex or min-h is inert',
    container: 'space-y-2 w-[360px] p-3',
    n: 2,
    role: 'switch',
    control: SWITCH_CLS,
    row: 'flex items-center gap-2 text-sm',
    wrapper: '',
    wrapperBase: '',
    wrapperAfterExtra: 'inline-flex items-center',
    text: 'Yes, supervisor was texted',
    split: true,
    controlFirst: true,
    after: { wrapper: TAP_MD, control: TAP_SLOP_FIXED_MD },
  },
  {
    id: 'email-switch-stack',
    site: 'notifications/settings/EmailSwitch.tsx:81',
    note: 'size="sm" switch (14x24), two list rows stacked',
    container: 'space-y-1 w-[260px] p-3 flex flex-col items-end',
    n: 3,
    role: 'switch',
    control: SWITCH_SM_CLS,
    beforeWrapperTag: 'div',
    wrapper: 'flex items-center gap-2',
    text: 'Email',
    textFirst: true,
    after: { wrapper: TAP_MD, control: TAP_SLOP_FIXED_MD },
  },
  {
    id: 'matrix-cells',
    site: 'settings/admin-classifications/PermissionsMatrix.tsx:193',
    note: 'R and W cells ~16px apart horizontally — the icon-box case, no slop',
    table: true,
    cell: 'px-2 py-2 text-center',
    n: 6,
    role: 'checkbox',
    control: CHECKBOX_CLS,
    wrapper: 'inline-flex items-center justify-center',
    after: { wrapper: TAP_ICON_MD, control: '' },
  },
  {
    id: 'card-avatar',
    site: 'deployment/roster-builder/CandidateCard.tsx:69',
    note: 'glyph pinned to the card TOP — a slop here overhangs the card above',
    container: 'space-y-2 w-[366px] p-3',
    n: 3,
    role: 'checkbox',
    control: CHECKBOX_CLS,
    card: 'flex gap-3 rounded-xl border p-3',
    // The real BEFORE is a bare <div> — there was no forwarding element at all,
    // so the reachable area was the 16px glyph. Modelling it as an unclassed
    // <label> would overstate the before by ~20px.
    beforeWrapperTag: 'div',
    forAttr: true,
    wrapper: 'flex shrink-0 items-start justify-center pt-0.5',
    text: 'Dela Cruz, Juan',
    cardBody: true,
    after: { wrapper: TAP_ICON_MD, control: '' },
  },
  {
    id: 'module-editor-inline',
    site: 'training/ModuleEditor.tsx:408',
    note: 'the checkbox row sits between two h-8 <Input> rows in space-y-2 — a slop must not steal from them',
    container: 'space-y-2 w-[360px] p-3',
    neighbours: 'h-8 w-full rounded border border-input px-2 text-sm',
    n: 1,
    role: 'checkbox',
    control: CHECKBOX_CLS,
    row: 'flex items-center gap-2',
    wrapper: 'text-sm font-normal',
    wrapperBase: LABEL_CLS,
    text: 'Required module',
    split: true,
    controlFirst: true,
    after: { wrapper: TAP_MD, control: TAP_SLOP_FIXED_MD },
  },
  {
    id: 'tall-row-switch',
    site: 'post-inspections/[detachmentId]/GeneralCard.tsx:68',
    note: 'row is already ~52px (title + 2-line description) — slop only, label untouched',
    container: 'space-y-4 w-[360px] p-4',
    n: 2,
    role: 'switch',
    control: SWITCH_CLS,
    row: 'flex items-center justify-between gap-3',
    wrapper: '',
    wrapperBase: LABEL_CLS,
    text: 'Inspections enabled',
    description:
      'Supervisors can only file when enabled. Make sure the DAR Post Pool has the guard posts first.',
    split: true,
    after: { wrapper: '', control: TAP_SLOP_FIXED_MD },
  },
  {
    id: 'table-select-col',
    site: 'manhour/dar/DarDashboardTable.tsx:102',
    note: 'the w-8 select column — icon box, no slop',
    table: true,
    selectCol: true,
    cell: 'px-3 py-2',
    n: 4,
    role: 'checkbox',
    control: CHECKBOX_CLS,
    wrapper: 'inline-flex items-center justify-center',
    after: { wrapper: TAP_ICON_MD, control: '' },
  },
  // -------------------------------------------------------------------------
  // The admin-section sweep — POSITIVE CONTROL: a slop in a row that was never
  // made 44px first
  // -------------------------------------------------------------------------
  //
  // `anomalies/misfiled-guards/MisfiledReassignList.tsx` first took TAP_SLOP_MD
  // on the wrapping <label> of its `w-10` select column, to reach 44px without
  // widening the column — the answer #1004 measured safe on StatusSection's
  // `w-8`. It is NOT safe here, and measuring it is what showed why:
  //
  //   row 0: 17 -> 32px    row 1: 17 -> 37px    row 2: 17 -> 37px
  //   row 3: 17 -> 45px  <- the only one that passes
  //
  // Every row paints its own 44px square, so the contested pixels between two
  // adjacent rows go to whichever centre is nearer and each control keeps only
  // its half. Only the LAST row, which has no neighbour below, gets the full
  // 44 — trap 5 of the #1017 run, in the wild: a control on a stack must be
  // asserted as "at least one fails", never "the last one passes".
  //
  // This does NOT contradict the rule from #1017, it is that rule's contrapositive:
  //
  //   > a 44px square centred on a control that is vertically centred in a 44px
  //   > row exactly FILLS that row and cannot reach past it, whatever the gap.
  //
  // StatusSection's rows were 78-86px. These are 26-33px, because their padding
  // comes from `densityPadY`, which collapses to `py-1` under the global
  // compact table-density PREFERENCE — not a breakpoint, so nothing about the
  // viewport tells you which one an admin is looking at. The row was never made
  // 44px first, so there was nothing for the slop to fill.
  //
  // Shipped answer: a real 44x44 box (TAP_ICON_MD), exactly as
  // `table-select-col` above already does for DarDashboardTable's `w-8`. The
  // cell grows 40px -> 44px on a phone and reverts at `md`.
  //
  // This case must keep FAILING at 390. If it ever passes, either the harness
  // has stopped measuring neighbours or someone has widened these rows — and in
  // both cases the reasoning above needs re-checking, not the assertion.
  {
    id: 'CONTROL-slop-in-a-short-row',
    // The <label> here wraps a 16px checkbox with no text beside it, so its box
    // is the control's box and the 44px area is a ::before that no rect
    // reports. There is no "inside the label, outside the control" pixel for
    // the double-fire test to click — which is itself part of why a slop was
    // the wrong answer for this column.
    noLabelRegion: true,
    site: 'the reverted fix: TAP_SLOP_MD on a w-10 select column whose rows are 26-33px',
    note: 'must FAIL: a slop only fills a row that was already made 44px — these rows never were',
    expectFail: true,
    table: true,
    selectCol: true,
    cell: 'px-4 py-1 w-10',
    n: 4,
    control: CHECKBOX_CLS,
    wrapper: 'flex cursor-pointer items-center justify-center',
    after: { wrapper: TAP_SLOP_MD, control: '' },
  },
]
