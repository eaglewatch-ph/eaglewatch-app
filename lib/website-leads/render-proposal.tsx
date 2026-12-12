// lib/website-leads/render-proposal.tsx
// Shared server-only helper that renders the proposal PDF to a Buffer.
// Used by both the proposal-pdf route handler (Task 3) and the emailProposal
// action (Task 4) so both share a single code path.
//
// SERVER-ONLY — imports @react-pdf/renderer. Never import from client components.

import 'server-only'

import { renderToBuffer } from '@react-pdf/renderer'
import { InquiryProposalPdf, type ProposalInquiry } from '@/lib/website-leads/proposal-pdf'
import type { ProposalPricing } from '@/lib/website-leads/proposal'
import type { ProposalSignatory } from '@/lib/website-leads/proposal-signatory'

export async function renderProposalPdfBuffer(args: {
  inquiry: ProposalInquiry
  pricing: ProposalPricing | null
  generatedAt: string
  signatory: ProposalSignatory
}): Promise<Buffer> {
  return renderToBuffer(
    <InquiryProposalPdf
      inquiry={args.inquiry}
      pricing={args.pricing}
      generatedAt={args.generatedAt}
      signatory={args.signatory}
    />,
  )
}
