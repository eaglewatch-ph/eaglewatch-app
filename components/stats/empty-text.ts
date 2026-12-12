// Shared default for the generic `components/stats/*` cards. `ChartCard`'s own
// `emptyText` default is hardcoded UIR copy ("No UIRs match…") — every generic
// card here takes a `unit` prop precisely so it can derive its own default
// instead of printing another feature's noun. Callers may still pass an
// explicit `emptyText` to override.
export function defaultEmptyText(unit: string): string {
  return `No ${unit} match these filters. Try a wider period or clear a filter.`
}
