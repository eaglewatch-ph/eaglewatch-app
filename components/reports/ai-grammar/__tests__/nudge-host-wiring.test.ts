// Host wiring for the send-email nudge (3a, Codex plan review finding 8): the
// StatusActions/useCiPendingCount unit tests prove the parts; this proves both
// hosts actually connect them. Source-level on purpose (see the plan, Task 8).
import { describe, it, expect } from 'vitest'
import { readFileSync } from 'node:fs'
import path from 'node:path'

const read = (rel: string) => readFileSync(path.join(process.cwd(), rel), 'utf8')
/** Every <StatusActions …/> element in a file, attributes included. */
const statusActionsElements = (src: string) => [...src.matchAll(/<StatusActions\b[\s\S]*?\/>/g)].map((m) => m[0])

const DETAIL = 'app/dashboard/reports/securityassistant/critical-incident/[id]/CriticalIncidentDetail.tsx'

describe('send-email nudge — host wiring', () => {
  it('the CI detail passes the page pending count and a review action to its StatusActions', () => {
    const els = statusActionsElements(read(DETAIL))
    expect(els).toHaveLength(1)
    expect(els[0]).toMatch(/aiPendingCount=\{aiNudgeCount\}/)
    // C2: the count is gated by the server hint (and reset) in one place, never read raw from the provider
    expect(read(DETAIL)).toMatch(/const aiNudgeCount = useAiNudgeCount\(aiReviewHint\)/)
    expect(els[0]).not.toMatch(/reportText\?\.pendingCount/)
    expect(els[0]).toMatch(/onReviewAi=\{/)
  })
  it('the nudge lives in VIEW mode only (Edit mode renders the form, so "Review suggestions" always has the panel to scroll to)', () => {
    const src = read(DETAIL)
    const view = src.indexOf('VIEW MODE')
    expect(view).toBeGreaterThan(src.indexOf('EDIT MODE'))
    expect(src.indexOf('<StatusActions')).toBeGreaterThan(view)
    expect(src.indexOf('id="ai-grammar-panel"')).toBeGreaterThan(view)
  })
  it('the CI detail mounts the panel with the CI status as its eligibility key', () => {
    expect(read(DETAIL)).toMatch(/<AiGrammarPanel kind="ci" reportId=\{incident\.id\} eligibilityKey=\{incident\.status\} \/>/)
  })
})

describe('AI panel mount — server hint gating', () => {
  const PAGE = 'app/dashboard/reports/securityassistant/critical-incident/[id]/page.tsx'
  it('the page computes the hint via the shared helper (row rule AND switch AND edit axis), and feeds it to the detail and the history provider', () => {
    const src = read(PAGE)
    expect(src).toMatch(/import \{ reviewHint \} from '@\/lib\/ai-grammar\/review-hint'/)
    expect(src).toMatch(/const aiReviewHint = canReviewAi && \(await reviewHint\('ci_review'\)\)/)
    expect(src).toMatch(/enabled=\{aiReviewHint\}/)
    expect(src).toMatch(/aiReviewHint=\{aiReviewHint\}/)
  })
  it('the helper ANDs the switch with the reports-sa edit axis that assertCanEditCi applies, fail-closed, no redirect', () => {
    const src = read('lib/ai-grammar/review-hint.ts')
    expect(src).toMatch(/requireSectionEdit\('reports-sa'\)/)
    expect(src).toMatch(/return editGate\.ok && \(await modeAllowsUser\(modes\[modeKey\], access\)\)/)
    expect(src).toMatch(/catch \{\s*return false/)
    expect(src).not.toMatch(/\bredirect\(/)
  })
  it('the detail mounts the panel only when the hint is true', () => {
    expect(read(DETAIL)).toMatch(/\{aiReviewHint && \(\s*<div id="ai-grammar-panel"[^>]*>\s*<AiGrammarPanel kind="ci"/)
  })
})

const SHEET = 'components/reports/IncidentViewSheet.tsx'
describe('send-email nudge — queue sheet wiring', () => {
  it('the sheet feeds its StatusActions from the read-only count and links to the detail', () => {
    const src = read(SHEET)
    expect(src).toMatch(/useCiPendingCount\(row\.id, aiNudgeHint && isAdmin && row\.status === 'resolved'\)/)
    const withCount = statusActionsElements(src).filter((el) => /aiPendingCount=\{aiPending\}/.test(el))
    expect(withCount).toHaveLength(1)
    expect(withCount[0]).toMatch(/onReviewAi=\{/)
    expect(withCount[0]).toMatch(/action=\{wrappedStatusAction\}/)
  })
  it('the queue page computes the nudge hint with the shared helper (admins only) and hands it down page -> dashboard -> sheet -> body', () => {
    const page = read('app/dashboard/reports/securityassistant/critical-incident/CriticalIncidentList.tsx')
    expect(page).toMatch(/import \{ reviewHint \} from '@\/lib\/ai-grammar\/review-hint'/)
    expect(page).toMatch(/const aiNudgeHint = isAdmin && \(await reviewHint\('ci_review'\)\)/)
    expect(page).toMatch(/aiNudgeHint=\{aiNudgeHint\}/)
    const dash = read('components/reports/IncidentDashboard.tsx')
    expect(dash).toMatch(/aiNudgeHint = false/)
    expect(dash).toMatch(/<IncidentViewSheet[\s\S]*?aiNudgeHint=\{aiNudgeHint\}[\s\S]*?\/>/)
    const sheet = read(SHEET)
    expect(sheet).toMatch(/aiNudgeHint=\{aiNudgeHint\}/)
    expect(sheet).toMatch(/aiNudgeHint\?: boolean/)
  })
  it('the sheet never mounts the panel (it would make a paid model call per opened row)', () => {
    expect(read(SHEET)).not.toMatch(/AiGrammarPanel/)
  })
})

// 3a Codex C1: Next runs every Server Action through ONE client queue, so a slow
// (paid) review or a count lookup as an action holds up Send / Save / Resolve on
// the same page. The slow reads go through route handlers fetched with `fetch`.
describe('slow AI reads stay out of the Server Action queue', () => {
  const stripComments = (src: string) => src.replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '')
  it('neither the panel nor the count hooks calls (or imports) the review / counts actions', () => {
    for (const rel of [
      'components/reports/ai-grammar/AiGrammarPanel.tsx',
      'components/reports/ai-grammar/useCiPendingCount.ts',
      'components/reports/ai-grammar/useUirPendingCounts.ts',
      'components/reports/ai-grammar/uir-pending-tally.ts',
    ]) {
      const src = stripComments(read(rel))
      expect(src, rel).not.toMatch(/\bgetGrammarReview\b/)
      expect(src, rel).not.toMatch(/\bgetGrammarPendingCounts\b/)
    }
    expect(read('components/reports/ai-grammar/AiGrammarPanel.tsx')).toMatch(/from '\.\/grammar-fetch'/)
    expect(read('components/reports/ai-grammar/useCiPendingCount.ts')).toMatch(/from '\.\/grammar-fetch'/)
    expect(read('components/reports/ai-grammar/useUirPendingCounts.ts')).toMatch(/from '\.\/grammar-fetch'/)
    expect(read('components/reports/ai-grammar/uir-pending-tally.ts')).toMatch(/from '\.\/grammar-fetch'/)
  })
  it('the fetch helpers import the actions module for TYPES only and post to the three routes', () => {
    const src = read('components/reports/ai-grammar/grammar-fetch.ts')
    const imports = [...src.matchAll(/^import .*$/gm)].map((m) => m[0])
    expect(imports.every((l) => l.startsWith('import type'))).toBe(true)
    expect(src).toMatch(/'\/api\/ai-grammar\/review'/)
    expect(src).toMatch(/'\/api\/ai-grammar\/pending-counts'/)
    expect(src).toMatch(/'\/api\/ai-grammar\/uir-rates'/)
  })
  it('every route runs the CSRF guard first and the review route keeps the page ceiling', () => {
    for (const name of ['review', 'pending-counts', 'uir-rates']) {
      const src = read(`app/api/ai-grammar/${name}/route.ts`)
      expect(src).toMatch(/export const dynamic = 'force-dynamic'/)
      expect(src.indexOf('rejectUnsafeRequest(request)')).toBeGreaterThan(-1)
      expect(src.indexOf('rejectUnsafeRequest(request)')).toBeLessThan(src.indexOf('await readJsonObject'))
    }
    expect(read('app/api/ai-grammar/review/route.ts')).toMatch(/export const maxDuration = 60/)
    expect(read('app/dashboard/layout.tsx')).toMatch(/export const maxDuration = 60/)
  })
})
