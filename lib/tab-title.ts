// Section-layout fallback titles MUST re-declare the "%s · Eaglewatch"
// template: a plain-string title in an intermediate layout silently breaks
// the root template chain, so every page below it would lose the suffix.
export function sectionTitle(name: string) {
  return { default: name, template: '%s · Eaglewatch' }
}
