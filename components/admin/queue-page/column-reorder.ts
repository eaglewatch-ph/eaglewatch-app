/** Sort `columns` so their order matches the `order` id-array.
 *  Columns not in `order` fall to the end in their original relative order.
 *  Does not mutate the input array. */
export function applyColumnOrder<T extends { id: string }>(columns: T[], order: string[]): T[] {
  if (order.length === 0) return columns
  return [...columns].sort((a, b) => {
    const ai = order.indexOf(a.id)
    const bi = order.indexOf(b.id)
    if (ai === -1 && bi === -1) return 0
    if (ai === -1) return 1
    if (bi === -1) return -1
    return ai - bi
  })
}

/** Move the item at `fromIndex` to `toIndex` in a copy of `arr`. */
export function reorderArray(arr: string[], fromIndex: number, toIndex: number): string[] {
  if (fromIndex === toIndex) return arr
  const next = [...arr]
  const [moved] = next.splice(fromIndex, 1)
  next.splice(toIndex, 0, moved)
  return next
}
