// Pure resolution of the Renewals tab's Document and SA-group filters from the URL (no server imports: the page, the loaders and the tests
// share it). The Document filter is the Overview's own selection (`?types=`, lib/doc201/doc-selection.ts), so a pick made on one tab applies
// on the other; the legacy `?rdoc=<document key>` link keeps filtering when `?types=` is absent.
import { DOC201_GRID_KEYS, DOC201_LESC_KEY, type Doc201GridKey } from '@/lib/doc201/expiry'
import {
  isFullDocSelection, makeDocSelection, parseDocSelection, serializeDocSelection, DOC201_FULL_SELECTION, type Doc201DocSelection,
} from '@/lib/doc201/doc-selection'
import { resolveSubmissionScope } from '@/lib/accessibility/submission-filters'
import type { SaGroupMap } from '@/lib/doc201/sa-grouping'

/** The licence's document_types key: the grid calls it `lesc`, `v_doc201_renewal_submissions.document_key` says `security_license`. Every other grid key IS its document_types key. */
export const LICENCE_DOCUMENT_KEY = 'security_license'

const documentKeyOf = (k: Doc201GridKey): string => (k === DOC201_LESC_KEY ? LICENCE_DOCUMENT_KEY : k)
const gridKeyOf = (documentKey: string): Doc201GridKey | null =>
  documentKey === LICENCE_DOCUMENT_KEY ? DOC201_LESC_KEY : DOC201_GRID_KEYS.find((k) => k === documentKey) ?? null

/** The rows to keep, as document_key lists: `include` = only these; `exclude` = everything but these (so a document outside the grid stays in). */
export type RenewalDocFilter = { include: string[] } | { exclude: string[] }

/**
 * `?types=` (the Overview's selection) wins; with no `?types=`, a legacy `?rdoc=<document key>` is a one-document selection. An unknown value of either
 * is no filter. `selection` is what the picker shows (a legacy key outside the grid cannot be drawn there: it still filters, and `legacyKey` names it so
 * the tab can say which document the lists are narrowed to instead of reading "All"). A repeated param (`?types=a&types=b`, an array at runtime) reads as its first value.
 */
export function resolveRenewalDocFilter(
  input: { types?: string | string[] | null; rdoc?: string | string[] | null; validKeys: readonly string[] },
): { selection: Doc201DocSelection; filter: RenewalDocFilter | null; legacyKey?: string } {
  const types = Array.isArray(input.types) ? input.types[0] : input.types
  const rdoc = Array.isArray(input.rdoc) ? input.rdoc[0] : input.rdoc
  if (types) {
    const selection = parseDocSelection(types)
    if (isFullDocSelection(selection)) return { selection, filter: null }
    if (selection.other) return { selection, filter: { exclude: DOC201_GRID_KEYS.filter((k) => !selection.keys.includes(k)).map(documentKeyOf) } }
    return { selection, filter: { include: selection.keys.map(documentKeyOf) } }
  }
  const legacy = rdoc && input.validKeys.includes(rdoc) ? rdoc : null
  if (!legacy) return { selection: DOC201_FULL_SELECTION, filter: null }
  const grid = gridKeyOf(legacy)
  if (!grid) return { selection: DOC201_FULL_SELECTION, filter: { include: [legacy] }, legacyKey: legacy }
  return { selection: makeDocSelection([grid], false), filter: { include: [legacy] } }
}

/** The picker's value as the `?types=` string ('' = the full selection, no param). */
export const docSelectionParam = (sel: Doc201DocSelection): string => serializeDocSelection(sel) ?? ''

/** An SA group of more stores than this is not filtered (its id list rides in one `.in()` URL; CLAUDE.md keeps those under 100). */
export const RENEWAL_SA_OVER_CAP_NOTICE = 'This SA group has too many stores to filter at once; showing every renewal.'

/**
 * `?rsagroup=` (a chain SA group key from loadChainSaGroups) narrows to that group's detachments. The tab's own `?rdet=` wins over it (as on the
 * Accessibility page); an unknown or stale key, or a failed SA read (`groups` empty), is no filter.
 */
export function resolveRenewalSaScope(
  input: { rdet: string | null; saGroup: string | null; groups: SaGroupMap },
): { detachmentIds: string[] | null; activeKey: string | null; overCap: boolean } {
  const scope = resolveSubmissionScope({ detachment: input.rdet, saGroup: input.saGroup, groups: input.groups })
  if (!scope.label) return { detachmentIds: null, activeKey: null, overCap: false }
  return { detachmentIds: scope.detachmentIds, activeKey: input.saGroup, overCap: scope.overCap }
}
