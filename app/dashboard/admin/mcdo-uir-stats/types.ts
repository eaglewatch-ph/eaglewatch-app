// Shapes shared by the McDo UIR Stats admin actions and page (plain types: safe for client components).
import type { McdoProgressView } from '@/lib/mcdo-form/progress'
import type { HoldReason, McdoColour } from '@/lib/mcdo-form/types'
import type { PaceInput } from './validate'
import type { DefinitionChange } from './definition-diff'
import type { ImportSummary } from '@/lib/mcdo-form/import/chunks'
import type { LoosePreviewView } from '@/lib/mcdo-form/import/loose-view'

export type McdoResult<T> = { ok: true; data: T } | { error: string }

export type TestSendStatus =
  | 'sent'
  | 'rejected'
  | 'form_closed'
  | 'throttled'
  | 'network'
  | 'uncertain'
  | 'held'
  | 'skipped_repeat'
  | 'skipped_franchise'
  | 'not_eligible'
  | 'not_found'
  | 'refused'
  | 'not_run'

export type TestSendRow = {
  uirId: string
  status: TestSendStatus
  holds?: HoldReason[]
  /** Every answer that was (or would have been) posted, in form order. */
  payload?: Array<{ question: string; answer: string }>
  /** The test form's response id (never McDo's). */
  receiptId?: string
}

export type TestSendData = {
  results: TestSendRow[]
  /** Fixed reminder shown with every result. */
  note: string
  /** What the classifier / AI pre-send did before the test, in words (empty when nothing ran). */
  prepNotes: string[]
}

export type FormRefreshData = {
  hash: string
  checkedAt: string
  approved: boolean
  /** An approval exists and the fresh definition no longer matches it. */
  changed: boolean
  changes: DefinitionChange[]
  /** Questions the sender needs that the form no longer has. */
  missingQuestions: number
}

export const TEST_SEND_NOTE =
  "Test send - not in McDo's form. The test form received these answers; delete the test responses from the test form after checking. " +
  'If the AI tidied a report first, the fix is applied to the real UIR text.'

// ---- page data (plain, projected on the server: nothing here is a form address, a form id or UIR narrative) --------------------

export type SettingsView = {
  newEnabled: boolean
  newEnabledAt: string | null
  backlogEnabled: boolean
  backlogPaused: boolean
  backlogStartedOn: string | null
  continueAt: string | null
  aiPausedAt: string | null
  aiPausedReasonText: string | null
  sendPausedAt: string | null
  sendPausedReasonText: string | null
  backoffUntil: string | null
  importConfirmedAt: string | null
  mappingVersion: number
  pace: PaceInput
}

export type TargetView = {
  target: 'test' | 'mcdo'
  /** The test form has a saved address (the McDo address lives only in the live app's environment). */
  hasAddress: boolean
  /** First 12 characters of the stored definition's hash; the action compares the full hash it was shown. */
  hash: string | null
  fullHash: string | null
  approved: boolean
  /** An approval exists and the stored definition no longer matches it. */
  changed: boolean
  checkedAt: string | null
  questionCount: number | null
  /** Every question the sender needs is present. */
  resolves: boolean | null
}

export type MappingView = { id: number; ourColour: McdoColour; ourType: string; mcdoType: string | null; ongoing: boolean; caseClosed: boolean; active: boolean }

export type TypeChoice = { value: string; colour: McdoColour }

export type ListRow = {
  uirId: string
  /** The report's reference (`guard_uirs.uir_ref`); null when it has none. */
  uirRef: string | null
  storeName: string | null
  incidentDay: string
  filedAt: string
  colour: string | null
  ourType: string | null
  /** `last_error_code` (an enum-like code such as "rejected:400"), failed list only. */
  code: string | null
  /** Uncertain list only: when the latest real (McDo) attempt started, and McDo's answer to it in plain words. */
  sentAt: string | null
  reply: string | null
  /** Uncertain list only: the id of that latest real attempt (the bulk "send again" checks it is still the latest). */
  attemptId: string | null
}

/** Rows per page on the attention table (`?size=`); anything else is the default. */
export const LIST_PAGE_SIZES = [25, 50, 100] as const
export const DEFAULT_LIST_PAGE_SIZE = 25

export function parseListPageSize(raw: unknown): number {
  const n = typeof raw === 'number' ? raw : typeof raw === 'string' && /^\d+$/.test(raw) ? Number(raw) : NaN
  return (LIST_PAGE_SIZES as readonly number[]).includes(n) ? n : DEFAULT_LIST_PAGE_SIZE
}

/** The five "needs attention" lists, in the order the switcher shows them (the URL carries `?list=<key>`). */
export const LIST_KEYS = ['failed', 'uncertain', 'duplicates', 'ai-failed', 'repeats'] as const
export type ListKey = (typeof LIST_KEYS)[number]

export const LIST_META: Record<ListKey, { label: string; hint: string; empty: string }> = {
  failed: { label: 'Failed', hint: 'The form refused these. Retry puts a report back in the queue.', empty: 'Nothing has failed.' },
  uncertain: { label: 'Uncertain', hint: 'McDo gave no clear answer. Nothing sends these again until you check the form.', empty: 'Nothing is waiting for a check.' },
  duplicates: { label: 'Duplicates', hint: "Already in McDo's form from a hand-filed report. Clear one if it is not really a duplicate.", empty: 'No duplicates were found.' },
  'ai-failed': { label: 'AI tidy-up failed', hint: 'The AI could not tidy these twice. Send as written only if the text is fine.', empty: 'No report is stuck on the AI tidy-up.' },
  repeats: { label: 'Repeats skipped', hint: 'Later reports of the same ongoing problem; the first one and a weekly update are sent.', empty: 'No repeat reports were skipped.' },
}

/** One page of the selected list plus every list's exact count (for the switcher). */
export type AttentionView = {
  counts: Record<ListKey, number>
  selected: ListKey
  /** The page shown (1-based, clamped to the last page). */
  page: number
  pageSize: number
  /** Exact count of the selected list. */
  total: number
  rows: ListRow[]
}

export type AlertRow = { id: string; kind: string; title: string; createdAt: string }

export type AlertsData = { alerts: AlertRow[]; page: number; pageSize: number; total: number }

export type BlockReason = { lane: 'all' | 'backlog' | 'new'; text: string }

/** The newest import that finished matching (waiting for the admin's check, or already confirmed). */
export type ImportView = {
  id: string
  filename: string
  confirmed: boolean
  finishedAt: string | null
  summary: ImportSummary
  /** The looser-duplicate preview stored for this import (#2387); null until the admin runs the check. */
  loose?: LoosePreviewView | null
}

/** What the Overview tab needs: the lane switches (read-only chips), the progress figures and the attention lists. */
export type OverviewData = {
  progress: McdoProgressView
  newEnabled: boolean
  backlogEnabled: boolean
  backlogPaused: boolean
  attention: AttentionView
  canEdit: boolean
}

/** An older import that still has likely-duplicate links the admin can undo in bulk (#2398). */
export type EarlierLooseImport = { id: string; filename: string; finishedAt: string | null; looseLinks: number }

/** What the Settings tab needs: switches, pace, the form definitions, the type mapping, the test send and the import. */
export type McdoSettingsData = {
  progress: McdoProgressView
  settings: SettingsView
  mcdo: TargetView
  test: TargetView
  mappings: MappingView[]
  typeChoices: TypeChoice[]
  latestImport: ImportView | null
  /** Earlier imports (newest first) that still have likely-duplicate links; the latest import is not repeated here. */
  earlierLooseImports: EarlierLooseImport[]
  blocks: BlockReason[]
  canEdit: boolean
}
