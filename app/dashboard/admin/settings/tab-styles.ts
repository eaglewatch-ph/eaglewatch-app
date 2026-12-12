// Single source of truth for the App Settings tab-item styling, shared by the
// routed nav (SettingsSectionTabs) and the in-page strip (SettingsForm) so the
// two tab rows stay one visual system. Routes remain separate pages — this is
// the "light" unification only (see spec Part C, enh 6).

export const TAB_STRIP = 'flex border-b border-gray-200 overflow-x-auto'

const TAB_ITEM_BASE = 'px-4 py-2.5 text-sm font-medium border-b-2 whitespace-nowrap transition-colors'
const TAB_ITEM_ACTIVE = 'border-blue-600 text-blue-600'
const TAB_ITEM_INACTIVE = 'border-transparent text-gray-500 hover:text-gray-700 hover:border-gray-300'

/** className for a single tab item; pass whether it's the active tab. */
export function tabItemClass(active: boolean): string {
  return `${TAB_ITEM_BASE} ${active ? TAB_ITEM_ACTIVE : TAB_ITEM_INACTIVE}`
}
