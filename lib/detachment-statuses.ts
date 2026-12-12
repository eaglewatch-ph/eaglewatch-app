// Named detachment status sets. Lives in its own file (not
// `lib/detachment-search.ts`) because that file is `'use server'`
// and only async functions can be exported from there. Plain runtime
// constants — safe to import from server AND client components.

// Active deployment statuses — both `operational` and `single_post`
// are deployable. `terminated` is the only inactive value, excluded
// by the picker default per CLAUDE.md #9.
export const DETACHMENT_ACTIVE_STATUSES = ['operational', 'single_post'] as const

// All possible status values, in case a master-list page needs to
// render a status filter dropdown.
export const DETACHMENT_ALL_STATUSES = [
  'operational', 'single_post', 'terminated',
] as const
