import React from 'react'
import path from 'node:path'
import { Document, Page, View, Text, Image } from '@react-pdf/renderer'
import { s } from './styles'
import type { BeyondTwelveCase } from '../types'
import { monthDayLabel } from './labels'

const LOGO_PATH = path.join(process.cwd(), 'public', 'logo.png')

export function BeyondTwelvePdf(p: {
  title: string; branchName: string; periodCode: string
  periodStartLabel: string; periodEndLabel: string; cases: BeyondTwelveCase[]
}) {
  return (
    <Document>
      <Page size="LEGAL" orientation="landscape" style={s.page}>
        <View style={s.letterhead}>
          <View style={s.brandRow}>
            <Image src={LOGO_PATH} style={s.logo} />
            <View>
              <Text style={s.brandName}>EAGLEWATCH SECURITY SERVICES</Text>
              <Text style={s.brandTagline}>Manhour Department · Beyond-12-Hours Supplement</Text>
            </View>
          </View>
          <View style={s.titleRight}><Text style={s.title}>{p.title} — Beyond 12 Hours</Text></View>
        </View>
        <View style={s.meta}>
          <Text><Text style={s.metaLabel}>Period No. </Text>{p.periodCode}</Text>
          <Text><Text style={s.metaLabel}>Branch: </Text>{p.branchName}</Text>
          <Text><Text style={s.metaLabel}>Date: </Text>{p.periodStartLabel} to {p.periodEndLabel}</Text>
        </View>
        <View style={s.headRow} fixed>
          <Text style={[s.cell, s.headCell, { width: '10%' }]}>Code</Text>
          <Text style={[s.cellName, s.headCell, { width: '45%' }]}>Guard</Text>
          <Text style={[s.cell, s.headCell, { width: '20%' }]}>Date</Text>
          <Text style={[s.cell, s.headCell, { width: '12.5%' }]}>Rendered</Text>
          <Text style={[s.cell, s.headCell, { width: '12.5%', borderRightWidth: 0 }]}>Excess</Text>
        </View>
        {p.cases.map((c, i) => (
          <View key={`${c.guardId}-${c.workDate}-${i}`} style={s.row} wrap={false}>
            <Text style={[s.cell, { width: '10%' }]}>{c.guardCode}</Text>
            <Text style={[s.cellName, { width: '45%' }]}>{c.name}</Text>
            <Text style={[s.cell, { width: '20%' }]}>{monthDayLabel(c.workDate)}</Text>
            <Text style={[s.cell, { width: '12.5%' }]}>{c.rendered.toFixed(2)}</Text>
            <Text style={[s.cell, { width: '12.5%', borderRightWidth: 0 }]}>{c.excess.toFixed(2)}</Text>
          </View>
        ))}
      </Page>
    </Document>
  )
}
