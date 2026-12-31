// A store group (or an SA's Ungrouped bucket) shows ONE reliever: place 5 of its first store. Every store has its own
// place 5 in the data, so a guard put there at any other store is on no reliever cell or header.

/**
 * What a store's place 5 means on the three store pages. `branches` is the displayed bucket the store is drawn in.
 * - `canMoveToReliever`: only the bucket's first store may move a guard into place 5.
 * - `savedHere`: a guard another store already holds in place 5, to be shown under that store's name.
 */
export function relieverPlace<S>(storeId: string, branches: readonly { id: string }[], place5: S | null | undefined) {
  const carriesReliever = branches[0]?.id === storeId
  return { canMoveToReliever: carriesReliever, savedHere: carriesReliever ? null : (place5 ?? null) }
}
