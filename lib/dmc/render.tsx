import 'server-only'
import React from 'react'
import { renderToBuffer } from '@react-pdf/renderer'
import { aggregateDmc } from './generate'
import { dmcGroupNo } from './group-label'
import { datesInRange } from './period'
import { DmcPdf, type DmcPdfProps } from './pdf/DmcPdf'
import { longDateLabel } from './pdf/labels'
import { BeyondTwelvePdf } from './pdf/BeyondTwelvePdf'
import { SignedDmcPdf } from './pdf/SignedDmcPdf'
import { DmcBundlePdf } from './pdf/DmcBundlePdf'
import type { DmcEntry, BeyondTwelveCase } from './types'
import { DmcSourceReadError } from './source-read-error'

const fmt = longDateLabel

export { DmcSourceReadError }

/**
 * The chart's props, aggregated from ONE read: `dmc_render_rows` returns the DTR rows (the shape `aggregateDmc` takes) and their
 * fingerprint from a single statement, so the sheet, the line items and the fingerprint a save is checked against describe the same rows.
 * One jsonb value, so no paging and no 1,000-row cap. A failed or malformed read THROWS DmcSourceReadError (never a clean zero-hours
 * chart); an empty rows array is a valid empty chart.
 */
export async function buildDmcProps(
  supabase: any,
  args: { detachmentId: string; clientName: string; periodCode: string; periodStart: string; periodEnd: string; periodType: 'payroll' | 'billing'; preparedBy: string; reviewedBy: string; approvedBy: string; watermark?: string },
): Promise<{ props: DmcPdfProps; aggregate: ReturnType<typeof aggregateDmc>; det: any; fingerprint: string | null; rowCount: number }> {
  const { data: det, error: detErr } = await supabase.from('detachments')
    .select('id, name, store_group, city').eq('id', args.detachmentId).maybeSingle()
  if (detErr || !det) {
    console.error('[dmc] detachment read failed', { detachment_id: args.detachmentId })
    throw new DmcSourceReadError()
  }
  const { data: snap, error: rowsErr } = await supabase.rpc('dmc_render_rows', {
    p_detachment_id: args.detachmentId, p_period_start: args.periodStart, p_period_end: args.periodEnd,
  })
  if (rowsErr || !snap || !Array.isArray((snap as { rows?: unknown }).rows)) {
    console.error('[dmc] DTR read failed', { detachment_id: args.detachmentId, period_code: args.periodCode })
    throw new DmcSourceReadError()
  }
  const rows = (snap as { rows: DmcEntry[] }).rows
  const store = (snap as { store?: { name: string | null; store_group: number | null; city: string | null } | null }).store ?? det
  // Number + name in ONE statement (spec clarification 12); falls back to the number above.
  const groupNo = await dmcGroupNo(supabase, args.detachmentId, store?.store_group ?? null)
  const dates = datesInRange(args.periodStart, args.periodEnd)
  const aggregate = aggregateDmc(rows, dates)
  const props: DmcPdfProps = {
    title: `${args.clientName} Detachment Manhour Chart (${args.periodType === 'billing' ? 'BILLING' : 'PAYROLL'})`,
    rev: 'REV 00-03-20',
    branchName: store?.name ?? '',
    storeGroup: groupNo,
    cluster: store?.city ?? '',
    periodCode: args.periodCode,
    periodStartLabel: fmt(args.periodStart),
    periodEndLabel: fmt(args.periodEnd),
    dates,
    guards: aggregate.guards,
    dailyTotals: aggregate.dailyTotals,
    preparedBy: args.preparedBy,
    reviewedBy: args.reviewedBy,
    approvedBy: args.approvedBy,
    watermark: args.watermark,
  }
  const rowCount = typeof (snap as { row_count?: unknown }).row_count === 'number' ? (snap as { row_count: number }).row_count : rows.length
  const fingerprint = typeof (snap as { fingerprint?: unknown }).fingerprint === 'string' ? (snap as { fingerprint: string }).fingerprint : null
  return { props, aggregate, det, fingerprint, rowCount }
}

export async function renderDmcBuffer(props: DmcPdfProps): Promise<Buffer> {
  return renderToBuffer(<DmcPdf {...props} />)
}

export async function renderBundleBuffer(sheets: DmcPdfProps[]): Promise<Buffer> {
  return renderToBuffer(<DmcBundlePdf sheets={sheets} />)
}

export async function renderBeyondTwelveBuffer(
  title: string, branchName: string, periodCode: string, startLabel: string, endLabel: string, cases: BeyondTwelveCase[],
): Promise<Buffer> {
  return renderToBuffer(<BeyondTwelvePdf title={title} branchName={branchName} periodCode={periodCode} periodStartLabel={startLabel} periodEndLabel={endLabel} cases={cases} />)
}

/** Render a signed DMC PDF with an embedded signature image and signatory name. */
export async function renderSignedDmcBuffer(
  props: DmcPdfProps,
  signatureDataUrl: string,
  signatoryName: string,
): Promise<Buffer> {
  return renderToBuffer(<SignedDmcPdf {...props} signatureDataUrl={signatureDataUrl} signatoryName={signatoryName} />)
}
