// lib/experience/unit-filter.ts
// One unit-filter resolution shared by the Experience page and its CSV/PDF
// export routes (was triplicated — divergence risk). Rules:
//   * client wins over detachment when both are present (stale URL).
//   * in client GROUPING mode the detachment select is hidden, so a stale
//     ?group=client&detachment=X (bookmarkable pre-drill URLs) would scope the
//     page by an invisible, unclearable filter — detachment is IGNORED there.
//   * "No client" dets never match a client filter.
export type UnitFilterParams = {
  client?: string | null
  detachment?: string | null
  group?: string | null
}

/**
 * The filter IDS alone — the half of the resolution that needs nothing but
 * the URL params. Split out so a caller that only has to pass the ids on
 * (the stock-series RPC takes them directly) can do it BEFORE the data load
 * that produces `detToClient`, keeping that read parallel instead of
 * waterfalled behind it.
 */
export function resolveUnitIds(
  params: UnitFilterParams,
): { clientFilter: string | null; detFilter: string | null } {
  const clientFilter = params.client && params.client !== '__all__' ? params.client : null
  const detFilter =
    !clientFilter && params.group !== 'client' && params.detachment && params.detachment !== '__all__'
      ? params.detachment
      : null
  return { clientFilter, detFilter }
}

export function resolveUnitFilter(
  params: UnitFilterParams,
  detToClient: Map<string, { id: string; name: string }>,
): { clientFilter: string | null; detFilter: string | null; inUnit: (detId: string | null) => boolean } {
  const { clientFilter, detFilter } = resolveUnitIds(params)
  const inUnit = (detId: string | null): boolean => {
    if (clientFilter) return detId != null && detToClient.get(detId)?.id === clientFilter
    if (detFilter) return detId === detFilter
    return true
  }
  return { clientFilter, detFilter, inUnit }
}
