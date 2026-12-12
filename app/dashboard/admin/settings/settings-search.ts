// Pure keyword search over the in-page settings tabs. Each tab carries a small
// keyword list so a query like "sms" / "promotion" jumps to the right tab even
// though those words aren't in the visible label. Used by SettingsForm's search
// box. Kept pure (no React) so it's unit-testable.

import { SETTINGS_IN_PAGE_TABS, type TabId } from './tabs'

const TAB_KEYWORDS: Record<TabId, string[]> = {
  'notifications':    ['messaging', 'sms', 'semaphore', 'viber', 'critical incident email', 'notify', 'recipients'],
  'assignment-order': ['assignment order', 'approved by', 'duty detail order', 'ddo', 'signatories', 'signature', 'proposal', 'footer'],
  'documents':        ['documents', 'promotion order', 'signatories', 'allowance tiers', 'tier'],
  'arrival-soundoff': ['arrival', 'sound-off', 'soundoff', 'grace', 'reminder', 'escalation', 'chronic'],
  'discipline':       ['discipline', 'ias', 'nudge', 'auto-nudge', 'stalled', 'escalation', 'department manager'],
  'sa-payroll':       ['sa payroll', 'payroll', 'duty ledger', 'overtime', 'ot threshold', 'regular duty', 'idle', 'point event', 'credit', 'min gap', 'payroll period', 'auto close', 'grace days'],
  'link-sharing':     ['link sharing', 'public link', 'share', 'incident sharing', 'critical incident sharing', 'inspection sharing'],
  'access-control':   ['access control', 'admin classifications', 'permissions', 'matrix', 'roles', 'super admin'],
  'super-admin':      ['preview', 'impersonation', 'view as user', 'session swap'],
  'ai-grammar':       ['ai', 'grammar', 'claude', 'anthropic', 'taglish', 'translation', 'budget', 'spelling'],
}

/**
 * Returns the ordered list of tab ids whose label OR keyword list contains the
 * (trimmed, lower-cased) query. Empty/whitespace query → all ids, in order.
 */
export function filterSettingsTabs(query: string): TabId[] {
  const q = query.trim().toLowerCase()
  const ids = SETTINGS_IN_PAGE_TABS.map((t) => t.id)
  if (!q) return ids
  return SETTINGS_IN_PAGE_TABS.filter((t) => {
    if (t.label.toLowerCase().includes(q)) return true
    return (TAB_KEYWORDS[t.id] ?? []).some((kw) => kw.includes(q))
  }).map((t) => t.id)
}
