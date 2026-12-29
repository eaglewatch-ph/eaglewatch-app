import React from 'react'
import path from 'node:path'
import { Document, Page, View, Text, Image } from '@react-pdf/renderer'
import type { ReactNode } from 'react'
import { s, COL, FIXED_PCT } from './styles'
import { groupNoText } from './labels'
import type { DmcGuardRow } from '../types'
import { dmcShiftSections, type DmcSectionRow } from '../generate'

const LOGO_PATH = path.join(process.cwd(), 'public', 'logo.png')

export type DmcPdfProps = {
  title: string
  rev?: string
  branchName: string
  storeGroup: number | string
  cluster: string
  periodCode: string
  periodStartLabel: string
  periodEndLabel: string
  dates: string[]
  guards: DmcGuardRow[]
  dailyTotals: Record<string, number>
  preparedBy: string
  reviewedBy: string
  approvedBy: string
  approvedBySlot?: ReactNode   // overrides the Approved-by line (signed variant stamps an <Image>)
  watermark?: string
}

function dow(d: string) {
  return ['Su','Mo','Tu','We','Th','Fr','Sa'][new Date(d + 'T12:00:00Z').getUTCDay()]
}

const LABEL_PCT = COL.no + COL.dayoff + COL.code + COL.last + COL.first + COL.mi + COL.shift

function sumOf(guards: DmcGuardRow[], key: 'reg' | 'ot' | 'total'): string {
  return guards.reduce((acc, g) => acc + g[key], 0).toFixed(2)
}

function GuardLine({ row, no, dates, dateW }: { row: DmcSectionRow; no: number; dates: string[]; dateW: number }) {
  const g = row.guard
  return (
    <View style={s.row} wrap={false}>
      <Text style={[s.cell, { width: `${COL.no}%` }]}>{no}</Text>
      <Text style={[s.cell, { width: `${COL.dayoff}%` }]} />
      <Text style={[s.cell, { width: `${COL.code}%` }]}>{g.guardCode}</Text>
      <Text style={[s.cellName, { width: `${COL.last}%` }]}>{g.last}</Text>
      <Text style={[s.cellName, { width: `${COL.first}%` }]}>{g.first}</Text>
      <Text style={[s.cell, { width: `${COL.mi}%` }]}>{g.mi}</Text>
      <Text style={[s.cell, { width: `${COL.shift}%` }]}>{row.shift}</Text>
      {dates.map((d) => {
        const has = d in row.byDate
        const v = row.byDate[d]
        const isDayOff = has && v == null
        return (
          <Text key={d} style={[s.cell, { width: `${dateW}%` }, isDayOff ? s.dayoff : {}]}>
            {isDayOff ? 'D' : (v != null ? String(v) : '')}
          </Text>
        )
      })}
      <Text style={[s.cell, { width: `${COL.reg}%` }]}>{row.reg.toFixed(2)}</Text>
      <Text style={[s.cell, { width: `${COL.ot}%` }]}>{row.ot.toFixed(2)}</Text>
      <Text style={[s.cell, { width: `${COL.total}%` }]}>{row.total.toFixed(2)}</Text>
      <Text style={[s.cell, { width: `${COL.sig}%`, borderRightWidth: 0 }]} />
    </View>
  )
}

/** Inner <Page> content — shared by DmcPdf, SignedDmcPdf, DmcBundlePdf. */
export function DmcPageBody(p: DmcPdfProps) {
  const dateW = (100 - FIXED_PCT) / Math.max(1, p.dates.length)
  const sections = dmcShiftSections(p.guards, p.dates)
  // A chart saved before shiftByDate keeps its old last row (words only), so a reprint matches what was signed.
  const grandSums = p.guards.length > 0 && p.guards.every((g) => g.shiftByDate)
  return (
    <>
      {p.watermark ? <Text style={s.preview} fixed>{p.watermark}</Text> : null}
      <View style={s.letterhead}>
        <View style={s.brandRow}>
          <Image src={LOGO_PATH} style={s.logo} />
          <View>
            <Text style={s.brandName}>EAGLEWATCH SECURITY SERVICES</Text>
            <Text style={s.brandTagline}>Manhour Department · Detachment Manhour Chart</Text>
          </View>
        </View>
        <View style={s.titleRight}>
          <Text style={s.title}>{p.title}</Text>
          {p.rev ? <Text style={s.rev}>{p.rev}</Text> : null}
        </View>
      </View>
      <View style={s.meta}>
        <Text><Text style={s.metaLabel}>Period No. </Text>{p.periodCode}</Text>
        <Text><Text style={s.metaLabel}>Date: </Text>{p.periodStartLabel} to {p.periodEndLabel}</Text>
        <Text><Text style={s.metaLabel}>Branch: </Text>{p.branchName}</Text>
        <Text><Text style={s.metaLabel}>Group No. </Text>{groupNoText(p.storeGroup)}</Text>
        <Text><Text style={s.metaLabel}>Cluster No. </Text>{p.cluster}</Text>
      </View>

      <View style={s.headRow} fixed>
        <Text style={[s.cell, s.headCell, { width: `${COL.no}%` }]}>No.</Text>
        <Text style={[s.cell, s.headCell, { width: `${COL.dayoff}%` }]}>Day-off</Text>
        <Text style={[s.cell, s.headCell, { width: `${COL.code}%` }]}>Code</Text>
        <Text style={[s.cellName, s.headCell, { width: `${COL.last}%` }]}>Last</Text>
        <Text style={[s.cellName, s.headCell, { width: `${COL.first}%` }]}>First</Text>
        <Text style={[s.cell, s.headCell, { width: `${COL.mi}%` }]}>M.I.</Text>
        <Text style={[s.cell, s.headCell, { width: `${COL.shift}%` }]}>Shift</Text>
        {p.dates.map((d) => (
          <Text key={d} style={[s.cell, s.headCell, { width: `${dateW}%` }]}>
            {parseInt(d.slice(-2), 10)}{'\n'}{dow(d)}
          </Text>
        ))}
        <Text style={[s.cell, s.headCell, { width: `${COL.reg}%` }]}>REG</Text>
        <Text style={[s.cell, s.headCell, { width: `${COL.ot}%` }]}>OT</Text>
        <Text style={[s.cell, s.headCell, { width: `${COL.total}%` }]}>TOTAL</Text>
        <Text style={[s.cell, s.headCell, { width: `${COL.sig}%`, borderRightWidth: 0 }]}>SIGNATURE</Text>
      </View>

      {sections.map((section, i) => {
        const before = sections.slice(0, i).reduce((n, x) => n + x.rows.length, 0)
        const rows = section.rows.map((row, j) => (
          <GuardLine key={`${row.guard.guardId}-${row.shift}`} row={row} no={before + j + 1} dates={p.dates} dateW={dateW} />
        ))
        if (section.shift === null) return <React.Fragment key="all">{rows}</React.Fragment>
        const name = section.shift === 'DS' ? 'Day' : 'Night'
        return (
          <React.Fragment key={section.shift}>
            {/* Header and first row move to the next page together, so a header is never left at the foot of one. */}
            <View wrap={false}>
              <Text style={s.sectionHead}>{name.toUpperCase()} SHIFT</Text>
              {rows[0]}
            </View>
            {rows.slice(1)}
            <View style={s.subtotal} wrap={false}>
              <Text style={[s.cell, { width: `${LABEL_PCT}%`, textAlign: 'right' }]}>{name} total</Text>
              {p.dates.map((d) => (
                <Text key={d} style={[s.cell, { width: `${dateW}%` }]}>{section.dailyTotals[d] || ''}</Text>
              ))}
              <Text style={[s.cell, { width: `${COL.reg}%` }]}>{section.reg.toFixed(2)}</Text>
              <Text style={[s.cell, { width: `${COL.ot}%` }]}>{section.ot.toFixed(2)}</Text>
              <Text style={[s.cell, { width: `${COL.total}%` }]}>{section.total.toFixed(2)}</Text>
              <Text style={[s.cell, { width: `${COL.sig}%`, borderRightWidth: 0 }]} />
            </View>
          </React.Fragment>
        )
      })}

      <View style={s.totals}>
        <Text style={[s.cell, { width: `${LABEL_PCT}%`, textAlign: 'right' }]}>
          Total Rendered Manhour per day:
        </Text>
        {p.dates.map((d) => (
          <Text key={d} style={[s.cell, { width: `${dateW}%` }]}>{p.dailyTotals[d] || ''}</Text>
        ))}
        {grandSums ? (
          <>
            <Text style={[s.cell, { width: `${COL.reg}%` }]}>{sumOf(p.guards, 'reg')}</Text>
            <Text style={[s.cell, { width: `${COL.ot}%` }]}>{sumOf(p.guards, 'ot')}</Text>
            <Text style={[s.cell, { width: `${COL.total}%` }]}>{sumOf(p.guards, 'total')}</Text>
            <Text style={[s.cell, { width: `${COL.sig}%`, borderRightWidth: 0 }]}>Grand Total</Text>
          </>
        ) : (
          <Text style={[s.cell, { width: `${COL.reg + COL.ot + COL.total + COL.sig}%`, borderRightWidth: 0 }]}>Grand Total</Text>
        )}
      </View>

      {/* The signature block moves to the next page whole, never split (old saved charts keep their pagination). */}
      <View style={s.sigFooter} wrap={!grandSums}>
        <View style={s.sigCell}>
          <Text style={s.sigRole}>Prepared by:</Text>
          <View style={s.sigLine}><Text>{p.preparedBy}</Text></View>
          <Text style={s.sigCaption}>Guard Name / Date</Text>
        </View>
        <View style={s.sigCell}>
          <Text style={s.sigRole}>Reviewed by:</Text>
          <View style={s.sigLine}><Text>{p.reviewedBy}</Text></View>
          <Text style={s.sigCaption}>Security Assistant / Date</Text>
        </View>
        <View style={[s.sigCell, { borderRightWidth: 0 }]}>
          <Text style={s.sigRole}>Approved by:</Text>
          {p.approvedBySlot ?? <View style={s.sigLine}><Text>{p.approvedBy}</Text></View>}
          <Text style={s.sigCaption}>Client Representative / Date</Text>
        </View>
      </View>
    </>
  )
}

export function DmcPdf(p: DmcPdfProps) {
  return (
    <Document>
      <Page size="LEGAL" orientation="landscape" style={s.page}>
        <DmcPageBody {...p} />
      </Page>
    </Document>
  )
}
