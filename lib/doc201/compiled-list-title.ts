// lib/doc201/compiled-list-title.ts
//
// The title line of the compiled one-list PDFs (CompiledChase201Pdf / HardCopiesList201Pdf), derived from WHICH stores were chosen, never from
// URL text. Pure and client-safe; the server loader that feeds it is compiled-list-title-server.ts.
//
//   (a) every chosen store sits in the SAME SA group (same SaGroupInfo.key as the Overview's grouping)  -> that group's label
//   (b) exactly one store, not in a group                                                               -> that detachment's name
//   (c) anything else (several groups, grouped + flat, several flat stores, a name we could not read)    -> "N detachments"

import { cleanPackLabel } from './chase-downloads'
import type { SaGroupMap } from './sa-grouping'

/** The generic title: also what the route prints when the title reads fail. */
export const detachmentCountTitle = (n: number): string => `${n} detachment${n === 1 ? '' : 's'}`

export function compiledListTitle(
  ids: readonly string[],
  groups: SaGroupMap | null | undefined,
  namesById: ReadonlyMap<string, string> | null | undefined,
): string {
  const fallback = detachmentCountTitle(ids.length)
  if (ids.length === 0) return fallback
  const infos = ids.map((id) => groups?.[id])
  const first = infos[0]
  if (first && infos.every((i) => i?.key === first.key)) return cleanPackLabel(first.label) ?? fallback
  if (ids.length === 1 && !first) return cleanPackLabel(namesById?.get(ids[0])) ?? fallback
  return fallback
}
