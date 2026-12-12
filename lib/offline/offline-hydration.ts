// lib/offline/offline-hydration.ts
// Shared decision for offline-aware typeahead pickers: when OFFLINE, prefer the
// IndexedDB roster cache (refreshed on every online launch) over the baked-in
// server prop (which, on a cold-open, is whatever HTML the SW last cached and
// may be stale). Online with a fresh prop → trust the prop. Pure + reused by
// DetachmentPicker (PR1) and GuardPicker (PR2).
export function choosePickerPool<T>(prop: T[], cached: T[], online: boolean): T[] {
  const preferCache = !online || prop.length === 0
  return preferCache && cached.length > 0 ? cached : prop
}
