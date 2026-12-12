// app/dashboard/reports/securityassistant/uir/__tests__/uir-queue-ai-wiring.test.ts
// Source-level host wiring (the 3a pattern): the unit tests prove the parts, this proves the queue connects them.
import { describe, it, expect } from 'vitest'
import { readFileSync } from 'node:fs'
import path from 'node:path'
const read = (rel: string) => readFileSync(path.join(process.cwd(), rel), 'utf8')
const Q = 'app/dashboard/reports/securityassistant/uir'

describe('UIR queue AI wiring', () => {
  it('the queue section computes the hint with the shared helper and hands it to the client', () => {
    const src = read(`${Q}/_section/QueueSection.tsx`)
    expect(src).toMatch(/import \{ reviewHint \} from '@\/lib\/ai-grammar\/review-hint'/)
    expect(src).toMatch(/const \[adminAccess, aiReviewHint\] = await Promise\.all\(\[getAdminAccess\(\), reviewHint\('uir_review'\)\]\)/)
    expect(src).toMatch(/aiReviewHint=\{aiReviewHint\}/)
  })
  it('counts only the first PENDING_COUNT_MAX_IDS RAW pending rows (stable under optimistic flips) and only when hinted', () => {
    const src = read(`${Q}/UirApprovalClient.tsx`)
    expect(src).toMatch(/useUirPendingCounts\(\s*pending\.slice\(0, PENDING_COUNT_MAX_IDS\)\.map\(\(r\) => r\.id\),\s*aiReviewHint/)
  })
  it('each row sheet sits inside its OWN ReportTextProvider, only when hinted AND the row is pending (3d-1 Task 8)', () => {
    const src = read(`${Q}/UirApprovalClient.tsx`)
    expect(src).toMatch(/aiReviewHint && row\.review_status === 'pending' \? \(\s*<ReportTextProvider initialValues=\{NO_TEXT\} initialRev=\{-1\}>/)
    expect(src).toMatch(/aiReviewHint=\{aiReviewHint\}/)
  })
  it("each row's count bridge sits beside the sheet (inside the row provider, outside the Radix content) and feeds the hook's publish", () => {
    const src = read(`${Q}/UirApprovalClient.tsx`)
    expect(src).toMatch(/<UirRowCountBridge id=\{row\.id\} publish=\{onAiCount\} \/>/)
    expect(src).toMatch(/onAiCount=\{onAiRowCount\}/)
    expect(src).toMatch(/publishChipCount\(id, n\)[^\n]*\n\s*pushMembership\(id, n, settled, source\)/)   // the chip count still follows every push, the filter membership too
    expect(src).not.toMatch(/onSheetClosed|ai\.refresh/)
  })
  it('neither queue file imports the paid review action or the counts action as a value', () => {
    for (const rel of [`${Q}/UirApprovalClient.tsx`, `${Q}/UirViewSheet.tsx`]) {
      const src = read(rel).replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '')
      expect(src, rel).not.toMatch(/\bgetGrammarReview\b/)
      expect(src, rel).not.toMatch(/\bgetGrammarPendingCounts\b/)
    }
  })
  it('the sheet mounts the panel in compact form, gated on hint + canEdit + pending', () => {
    const src = read(`${Q}/UirViewSheet.tsx`)
    expect(src).toMatch(/\{aiReviewHint && canEdit && row\.review_status === 'pending' && \(\s*<UirSheetAiPanel/)
    expect(src).toMatch(/<AiGrammarPanel kind="uir" reportId=\{id\} eligibilityKey=\{status\} compact \/>/)
  })
})
