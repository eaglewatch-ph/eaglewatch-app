// lib/doc201/doc-filter-views.ts
// The document-filter chips shared by the Overview's expired-document tables
// (monthly history today; the by-detachment table next), in display order. Pure
// data + a parser so a page (`?hist=` → initial view) and its client island
// cannot disagree on the set of views.
//
// ⚠️ "Clinic docs" = the two documents the clinic's medical officer owns (APE + Chest PA = DOC201_MEDICAL_KEYS), i.e. the SAME set as
// DueByMonthSection's "Medical only" chip. Neuro-Psych and Drug Test keep their own chips. It is deliberately NOT DOC201_CLINIC_KEYS
// (chase-routes: the four-document clinic VISIT route the chase sheets and the planner book) — that set is unchanged.
import { DOC201_GRID_SHORT_LABELS, DOC201_MEDICAL_KEYS, type Doc201GridKey } from './expiry'
import {
  DOC201_FULL_SELECTION, isFullDocSelection, parseDocSelection, presetDocSelection, sameDocSelection, serializeDocSelection,
  type Doc201DocSelection,
} from './doc-selection'

export type Doc201FilterView = 'all' | 'lesc' | 'training' | 'clearances' | 'clinic' | 'neuro' | 'drug'

export interface Doc201FilterViewOption {
  id: Doc201FilterView
  label: string
  /** Doc keys summed under this view; null = every document (not narrowed). */
  keys: readonly Doc201GridKey[] | null
  /** Tooltip naming the documents counted. */
  title: string
  /** CSV filename suffix; '' for the un-narrowed view. */
  csvSuffix: string
}

function namesOf(keys: readonly Doc201GridKey[]): string {
  return keys.map((k) => DOC201_GRID_SHORT_LABELS[k]).join(', ')
}

const CLEARANCE_KEYS: readonly Doc201GridKey[] = ['nbi_clearance', 'police_clearance', 'barangay_clearance']

export const DOC201_FILTER_VIEWS: readonly Doc201FilterViewOption[] = [
  { id: 'all', label: 'All docs', keys: null, title: 'Count every tracked document', csvSuffix: '' },
  {
    id: 'lesc', label: 'License (LESC)', keys: ['lesc'],
    title: `Count only the security license: ${namesOf(['lesc'])}`, csvSuffix: '-lesc',
  },
  {
    id: 'training', label: 'Training cert', keys: ['training_sbr'],
    title: `Count only the license training certificate: ${namesOf(['training_sbr'])}`, csvSuffix: '-training',
  },
  {
    id: 'clearances', label: 'NBI, Police, Barangay', keys: CLEARANCE_KEYS,
    title: `Count only the clearances: ${namesOf(CLEARANCE_KEYS)}`, csvSuffix: '-clearances',
  },
  {
    id: 'clinic', label: 'Clinic docs', keys: DOC201_MEDICAL_KEYS,
    title: `Count only the clinic medical documents: ${namesOf(DOC201_MEDICAL_KEYS)}`, csvSuffix: '-clinic',
  },
  {
    id: 'neuro', label: 'Neuro', keys: ['neuro_psych'],
    title: `Count only the neuro-psychiatric test: ${namesOf(['neuro_psych'])}`, csvSuffix: '-neuro',
  },
  {
    id: 'drug', label: 'Drug test', keys: ['drug_test'],
    title: `Count only the drug test: ${namesOf(['drug_test'])}`, csvSuffix: '-drug',
  },
]

export function doc201FilterViewOption(view: Doc201FilterView): Doc201FilterViewOption {
  return DOC201_FILTER_VIEWS.find((v) => v.id === view) ?? DOC201_FILTER_VIEWS[0]
}

/** `?hist=` value → view. Anything unknown (or absent) is 'all'. */
export function parseDoc201FilterView(raw: string | undefined): Doc201FilterView {
  return DOC201_FILTER_VIEWS.find((v) => v.id === raw)?.id ?? 'all'
}

/**
 * Owner's left-to-right / top-to-bottom order for the Overview's per-document
 * tables: LESC, the license training certificate, NBI, Police, Barangay, then the
 * clinic APE + Chest PA, Neuro, Drug test. Display order only — DOC201_GRID_KEYS (used app-wide) and the
 * KPI-sheet clipboard layout (it mirrors an external sheet) are unchanged.
 */
export const DOC201_OVERVIEW_DOC_ORDER: readonly Doc201GridKey[] = [
  'lesc', 'training_sbr', 'nbi_clearance', 'police_clearance', 'barangay_clearance',
  'medical_cert', 'chest_xray', 'neuro_psych', 'drug_test',
]

// ---- The by-detachment table's chips are PRESETS of the per-document selection (lib/doc201/doc-selection.ts) ----

/** A chip's selection: "All docs" = the full selection, every other chip = exactly its documents (no non-grid "Bring original" lines). */
export function filterViewSelection(view: Doc201FilterView): Doc201DocSelection {
  return presetDocSelection(doc201FilterViewOption(view).keys)
}

/** The chip a selection lights, or null for a hand-picked set (which lights none). The inverse of filterViewSelection. */
export function filterViewForSelection(sel: Doc201DocSelection): Doc201FilterView | null {
  if (isFullDocSelection(sel)) return 'all'
  if (sel.other) return null
  return DOC201_FILTER_VIEWS.find((v) => v.keys != null && sameDocSelection(presetDocSelection(v.keys), sel))?.id ?? null
}

/** A remembered table state -> selection. Two generations are understood: the view id this table stored before the document dropdown existed
 *  ('lesc', 'clearances', 'clinic', 'neuro', 'drug', 'all') and the `?types=` form of a hand-picked set. Anything else (the retired 'med',
 *  garbage) is the full selection, as before. */
export function selectionFromStoredView(raw: string | null | undefined): Doc201DocSelection {
  if (!raw) return DOC201_FULL_SELECTION
  const view = DOC201_FILTER_VIEWS.find((v) => v.id === raw)
  return view ? filterViewSelection(view.id) : parseDocSelection(raw)
}

/** What to remember for a selection: the view id when it is a chip (so a stored value stays readable by older builds), else the `?types=` form. */
export function storedViewForSelection(sel: Doc201DocSelection): string {
  return filterViewForSelection(sel) ?? serializeDocSelection(sel) ?? 'all'
}

/** localStorage key of the remembered document selection: the Overview's by-detachment table and the Missing tab share it, so the choice
 *  follows you between them. */
export const DOC201_TYPEVIEW_STORAGE_KEY = 'ef-ranked-type-view'
